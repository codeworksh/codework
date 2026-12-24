import { Door } from "@codeworksh/schema/door";
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { Clock, Context, DateTime, Effect, Layer, Result, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";
import { SqlClient } from "effect/sql";
import { uuidv7 } from "uuidv7";
import { Accounts } from "./accounts.ts";
import { bool, fromNow, now, retryTransient, uuid } from "./sqlite.ts";

const encodeJson = (value: unknown) =>
	Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value).pipe(Effect.orDie);

/** How far a signed request's `iat` may be from the relay's clock. */
const freshness = 60_000;
/** How long a registration code stays valid, and how often the machine may poll it. */
const pairingSeconds = 600;
const pollSeconds = 5;
/** How long a desktop-started registration challenge stays valid before expiring. */
const challengeSeconds = 120;
/** A pending connect stays approvable while its machine polled this recently. */
const waitingSeconds = 20;
/** After approval, how long the machine has to poll and activate the registration. */
const claimSeconds = 120;
/** Shared fixed-window rate-limit parameters for registration creation and code inspection/approval. */
const rateWindowSeconds = 600;
const registerIpLimit = 20;
const registerKeyLimit = 10;
const challengeAccountLimit = 20;
const codeAccountLimit = 30;
const codeIpLimit = 60;
const codeFailureAccountLimit = 10;
/** A machine is online while its last heartbeat is younger than this. */
const leaseSeconds = 90;
/** How long a desktop device key binding or endpoint vouch stays valid before refresh. */
const deviceKeySeconds = 86_400;
const vouchSeconds = 86_400;
/** Maximum live vouched endpoints per account to bound managed iroh-relay admission. */
const maxVouchesPerAccount = 64;
/** Maximum live desktop device keys per account, for the same reason. */
const maxDeviceKeysPerAccount = 16;
/** Unambiguous letters for codes a person reads and types. */
const alphabet = "BCDFGHJKLMNPQRSTVWXZ";

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const isEndpointId = Schema.is(Jws.EndpointId);
const decodePollHint = Schema.decodeUnknownEffect(Schema.Struct({ userCode: Schema.String }));
// JSON columns are text; what the relay wrote it reads back, so a value that fails to decode is a defect.
const decodeKey = Schema.decodeUnknownSync(Schema.fromJsonString(Jws.PublicKey));
const decodeMachineInfo = Schema.decodeUnknownSync(Schema.fromJsonString(Relay.MachineInfo));
const decodeConnected = Schema.decodeUnknownSync(Schema.NullOr(Schema.fromJsonString(Relay.Connected)));

interface MachineRecord {
	readonly id: string;
	readonly source: Relay.MachineInfo["source"];
	readonly localHostName: string;
	readonly givenName: string | null;
	readonly os: string;
	readonly arch: string;
	readonly version: string;
	readonly irohRelayUrl: string | null;
	readonly accountId: string;
	readonly key: string;
	readonly keyId: string;
	readonly endpointId: string;
	readonly online: number;
	readonly lastSeenAt: string | null;
	readonly revokedAt: string | null;
}

interface MachineRow extends Omit<MachineRecord, "key" | "online"> {
	readonly key: Jws.PublicKey;
	readonly online: boolean;
}

const machineRow = (record: MachineRecord): MachineRow => ({
	...record,
	key: decodeKey(record.key),
	online: bool(record.online),
});

interface PairingRecord {
	readonly id: string;
	readonly userCode: string;
	readonly machine: string;
	readonly key: string;
	readonly keyId: string;
	readonly endpointId: string;
	readonly status: "pending" | "approved" | "active" | "superseded";
	readonly approvedBy: string | null;
	readonly connected: string | null;
	readonly expired: number;
}

interface PairingRow extends Omit<PairingRecord, "machine" | "key" | "connected" | "expired"> {
	readonly machine: Relay.MachineInfo;
	readonly key: Jws.PublicKey;
	readonly connected: Relay.Connected | null;
	readonly expired: boolean;
}

const pairingRow = (record: PairingRecord): PairingRow => ({
	...record,
	machine: decodeMachineInfo(record.machine),
	key: decodeKey(record.key),
	connected: decodeConnected(record.connected),
	expired: bool(record.expired),
});

const canManageOthers = (role: string): boolean => role === "owner" || role === "admin";

const toMachine = (row: MachineRow) =>
	new Relay.Machine({
		id: row.id,
		source: row.source,
		localHostName: row.localHostName,
		givenName: row.givenName,
		os: row.os,
		arch: row.arch,
		version: row.version,
		irohRelayUrl: row.irohRelayUrl,
		keyId: row.keyId,
		endpointId: row.endpointId,
		accountId: row.accountId,
		online: row.online,
		lastSeenAt: row.lastSeenAt,
	});

const random = (size: number) => globalThis.crypto.getRandomValues(new Uint8Array(size));
const userCode = () => {
	const letters = Array.from(random(8), (byte) => alphabet[byte % alphabet.length]).join("");
	return `${letters.slice(0, 4)}-${letters.slice(4)}`;
};
/** A code as people type it, in any case and with or without its dash or spaces, as stored. */
const typed = (code: string) => {
	const letters = code.toUpperCase().replace(/[^A-Z]/g, "");
	return letters.length === 8 ? `${letters.slice(0, 4)}-${letters.slice(4)}` : code.toUpperCase();
};

const invalid = (message: string) => new Relay.Unauthorized({ message });

/** Buckets IPv6 addresses to `/64` for rate limiting while keeping full IPv4 addresses intact. */
const rateLimitIp = (raw: string): string => {
	const parsed = Result.getOrUndefined(NetAddress.ipFromString(raw));
	if (parsed === undefined) return raw;
	const canonical = NetAddress.toCanonical(parsed);
	return NetAddress.isIpv6Address(canonical)
		? IpNetwork.format(IpNetwork.fromAddressUnsafe(canonical, 64))
		: NetAddress.formatIp(canonical);
};

/** Machine registrations, shared workspace links, endpoint bindings and access checks. */
export class Machines extends Context.Service<
	Machines,
	{
		readonly challenge: (
			authId: string,
		) => Effect.Effect<Relay.RegistrationChallenge, Relay.TooManyRequests | Relay.Unavailable>;
		readonly register: (
			jws: string,
			clientIp: string | null,
		) => Effect.Effect<typeof Relay.PairingCreated.Type, Relay.Unauthorized | Relay.TooManyRequests>;
		readonly poll: (jws: string) => Effect.Effect<Relay.PairingStatus, Relay.Unauthorized | Relay.NotFound>;
		readonly inspect: (
			authId: string,
			userCode: string,
			clientIp: string | null,
		) => Effect.Effect<
			Relay.PendingRegistration,
			Relay.NotFound | Relay.Forbidden | Relay.TooManyRequests | Relay.Unavailable
		>;
		readonly approve: (
			authId: string,
			input: {
				readonly userCode: string;
				readonly keyId?: string | undefined;
				readonly challenge?: string | undefined;
			},
			clientIp: string | null,
		) => Effect.Effect<
			{ readonly machine: Relay.MachineInfo; readonly replaces: boolean },
			| Relay.BadRequest
			| Relay.NotFound
			| Relay.Forbidden
			| Relay.Conflict
			| Relay.TooManyRequests
			| Relay.Unavailable
		>;
		readonly listOwned: (authId: string) => Effect.Effect<ReadonlyArray<Relay.Machine>, Relay.Unavailable>;
		readonly removeOwned: (
			authId: string,
			machineId: string,
		) => Effect.Effect<void, Relay.NotFound | Relay.Forbidden | Relay.Unavailable>;
		readonly listWorkspace: (
			authId: string,
			workspaceId: string,
		) => Effect.Effect<ReadonlyArray<Relay.Machine>, Relay.BadRequest | Relay.Forbidden | Relay.Unavailable>;
		readonly link: (
			authId: string,
			workspaceId: string,
			machineId: string,
		) => Effect.Effect<Relay.Machine, Relay.BadRequest | Relay.NotFound | Relay.Forbidden | Relay.Unavailable>;
		readonly unlink: (
			authId: string,
			workspaceId: string,
			machineId: string,
		) => Effect.Effect<void, Relay.BadRequest | Relay.NotFound | Relay.Forbidden | Relay.Unavailable>;
		readonly heartbeat: (jws: string) => Effect.Effect<void, Relay.Unauthorized | Relay.MachineRevoked>;
		readonly revoke: (jws: string) => Effect.Effect<void, Relay.Unauthorized | Relay.MachineRevoked>;
		readonly check: (jws: string) => Effect.Effect<Relay.CheckResult, Relay.Unauthorized | Relay.MachineRevoked>;
		readonly endpoints: (
			authId: string,
			payload: Relay.EndpointsPayload,
		) => Effect.Effect<Relay.EndpointsResult, Relay.BadRequest | Relay.Unauthorized | Relay.Unavailable>;
		readonly unbind: (authId: string, endpointId: string) => Effect.Effect<void, Relay.Unavailable>;
		readonly irohAuth: (endpointId: string) => Effect.Effect<boolean>;
		/** Deletes expired pairing, devkey, vouch and assertion rows using their `expires_at` indexes. */
		readonly prune: Effect.Effect<void>;
	}
>()("@codeworksh/relay/machines") {
	static readonly layer = Layer.effect(
		Machines,
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const accounts = yield* Accounts;

			const fresh = Effect.fn(function* (iat: number) {
				const now = yield* Clock.currentTimeMillis;
				if (Math.abs(now - iat) > freshness) return yield* invalid("The request is too old or from the future");
			});

			const takeRate = (bucket: string, limit: number, windowSeconds: number, message: string) =>
				Effect.gen(function* () {
					const [row] = yield* sql<{ readonly count: number }>`
						INSERT INTO rate_limit (bucket, count, reset_at)
						VALUES (${bucket}, 1, ${fromNow(sql, windowSeconds)})
						ON CONFLICT (bucket) DO UPDATE SET
							count = CASE WHEN rate_limit.reset_at <= ${now(sql)} THEN 1 ELSE rate_limit.count + 1 END,
							reset_at = CASE WHEN rate_limit.reset_at <= ${now(sql)} THEN excluded.reset_at ELSE rate_limit.reset_at END
						RETURNING count
					`;
					const count = Number(row?.count ?? 0);
					if (count === 1) {
						yield* sql`DELETE FROM rate_limit WHERE reset_at <= ${now(sql)}`;
					}
					if (count > limit) {
						return yield* new Relay.TooManyRequests({ message });
					}
				});

			const checkRate = (bucket: string, limit: number, message: string) =>
				Effect.gen(function* () {
					const [row] = yield* sql<{ readonly count: number }>`
						SELECT count FROM rate_limit
						WHERE bucket = ${bucket} AND reset_at > ${now(sql)}
					`;
					if (Number(row?.count ?? 0) >= limit) {
						return yield* new Relay.TooManyRequests({ message });
					}
				});

			const recordRate = (bucket: string, windowSeconds: number) =>
				sql`
					INSERT INTO rate_limit (bucket, count, reset_at)
					VALUES (${bucket}, 1, ${fromNow(sql, windowSeconds)})
					ON CONFLICT (bucket) DO UPDATE SET
						count = CASE WHEN rate_limit.reset_at <= ${now(sql)} THEN 1 ELSE rate_limit.count + 1 END,
						reset_at = CASE WHEN rate_limit.reset_at <= ${now(sql)} THEN excluded.reset_at ELSE rate_limit.reset_at END
				`.pipe(Effect.asVoid);

			const enforceCodeRate = (accountId: string, clientIp: string | null) =>
				Effect.gen(function* () {
					yield* checkRate(
						`code-fail:acct:${accountId}`,
						codeFailureAccountLimit,
						"Too many failed code attempts; try again later",
					);
					yield* takeRate(
						`code:acct:${accountId}`,
						codeAccountLimit,
						rateWindowSeconds,
						"Too many code attempts; try again later",
					);
					if (clientIp !== null) {
						yield* takeRate(
							`code:ip:${rateLimitIp(clientIp)}`,
							codeIpLimit,
							rateWindowSeconds,
							"Too many code attempts; try again later",
						);
					}
				});

			const sharedWorkspace = Effect.fn(function* (authId: string, workspaceId: string) {
				const account = yield* accounts.ensureAccount(authId);
				const [row] = yield* retryTransient(
					sql<{ readonly role: typeof Relay.Role.Type; readonly slug: string }>`
						SELECT m.role, w.slug
						FROM member m
						JOIN workspace w ON w.id = m.workspace_id
						WHERE m.workspace_id = ${uuid(workspaceId)} AND m.account_id = ${account.id}
					`,
				).pipe(Effect.orDie);
				if (row === undefined) {
					return yield* new Relay.Forbidden({ message: "You are not a member of this workspace" });
				}
				if (row.slug === Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG) {
					return yield* new Relay.BadRequest({
						message: "Personal workspace does not hold linked machines; use /v1/machines",
					});
				}
				return { account, role: row.role };
			});

			const machineColumns = sql`
				id, source, local_host_name, given_name, os, arch, version, iroh_relay_url,
				account_id, key, key_id, endpoint_id, last_seen_at, revoked_at,
				coalesce(last_seen_at > ${fromNow(sql, -leaseSeconds)}, 0) AS online
			`;

			const machineColumnsOf = sql`
				m.id, m.source, m.local_host_name, m.given_name, m.os, m.arch, m.version, m.iroh_relay_url,
				m.account_id, m.key, m.key_id, m.endpoint_id, m.last_seen_at, m.revoked_at,
				coalesce(m.last_seen_at > ${fromNow(sql, -leaseSeconds)}, 0) AS online
			`;

			interface SignedMachineRecord {
				readonly id: string;
				readonly accountId: string;
				readonly key: string;
				readonly revokedAt: string | null;
			}

			// A machine request names its identity key by thumbprint; an unknown, replaced or revoked key
			// returns MachineRevoked so the host drops its local relay config and closes actor connections.
			// Selects only the columns needed for auth and authorization, not the full heartbeat facts.
			const signed = Effect.fn("Machines.signed")(function* <A extends { readonly iat: number }>(
				jws: string,
				claims: Schema.Decoder<A>,
			) {
				const header = yield* Jws.peek(jws).pipe(Effect.mapError(() => invalid("Malformed signed request")));
				if (header.kid === undefined) return yield* invalid("The request names no key");
				const [record] = yield* retryTransient(
					sql<SignedMachineRecord>`SELECT id, account_id, key, revoked_at FROM machine WHERE key_id = ${header.kid}`,
				);
				if (record === undefined)
					return yield* new Relay.MachineRevoked({ message: "This machine is not registered" });
				const row = { ...record, key: decodeKey(record.key) };
				const decoded = yield* Jws.verify(jws, row.key).pipe(
					Effect.flatMap(Schema.decodeUnknownEffect(claims)),
					Effect.mapError(() => invalid("Invalid signed request")),
				);
				yield* fresh(decoded.iat);
				if (row.revokedAt !== null) {
					return yield* new Relay.MachineRevoked({ message: "This machine was deregistered" });
				}
				return { row, claims: decoded };
			});

			const pairingColumns = sql`
				id, user_code, machine, key, key_id, endpoint_id, approved_by, connected,
				expires_at < ${now(sql)} AS expired,
				CASE WHEN status = 'active' AND NOT EXISTS (
					SELECT 1 FROM machine m
					WHERE m.id = pairing.machine_id AND m.key_id = pairing.key_id AND m.revoked_at IS NULL
				) THEN 'superseded' ELSE status END AS status
			`;

			// The machine proved it holds the approved identity key: register or replace the machine row,
			// preserving its links on a rebuilt key swap, and supersede competing connects for the same id.
			// libSQL write transactions begin immediately and hold the database's one write lock, so every
			// transaction here runs alone, across relay instances too; no row needs locking.
			const activate = (pairingId: string) =>
				retryTransient(
					sql.withTransaction(
						Effect.gen(function* () {
							const [record] = yield* sql<PairingRecord>`
								SELECT ${pairingColumns} FROM pairing WHERE id = ${pairingId}
							`;
							if (record === undefined) return yield* Effect.die(new Error("Pairing vanished"));
							const pairing = pairingRow(record);
							if (pairing.status === "active" && pairing.connected !== null) return pairing.connected;
							if (pairing.status !== "approved" || pairing.approvedBy === null) return undefined;
							const info = pairing.machine;
							const machineId = uuid(info.id);
							// Never let a key already registered to another machine take over or duplicate.
							const keyTaken = yield* sql`
								SELECT 1 FROM machine
								WHERE (key_id = ${pairing.keyId} OR endpoint_id = ${pairing.endpointId})
									AND id <> ${machineId}
							`;
							if (keyTaken.length > 0) {
								yield* sql`UPDATE pairing SET status = 'superseded' WHERE id = ${pairing.id}`;
								return undefined;
							}
							// Defense in depth: a known machine id keeps its original owner.
							const [existing] = yield* sql<{ readonly accountId: string }>`
								SELECT account_id FROM machine WHERE id = ${machineId}
							`;
							if (existing !== undefined && existing.accountId !== pairing.approvedBy) {
								yield* sql`UPDATE pairing SET status = 'superseded' WHERE id = ${pairing.id}`;
								return undefined;
							}
							const pairingKeyJson = yield* encodeJson(pairing.key);
							const [inserted] = yield* sql<MachineRecord>`
								INSERT INTO machine (
									id, source, local_host_name, given_name, os, arch, version, iroh_relay_url,
									account_id, key, key_id, endpoint_id
								) VALUES (
									${machineId}, ${info.source}, ${info.localHostName}, ${info.givenName},
									${info.os}, ${info.arch}, ${info.version}, ${info.irohRelayUrl},
									${pairing.approvedBy}, ${pairingKeyJson},
									${pairing.keyId}, ${pairing.endpointId}
								)
								ON CONFLICT (id) DO UPDATE SET
									source = excluded.source,
									local_host_name = excluded.local_host_name,
									given_name = excluded.given_name,
									os = excluded.os,
									arch = excluded.arch,
									version = excluded.version,
									iroh_relay_url = excluded.iroh_relay_url,
									key = excluded.key,
									key_id = excluded.key_id,
									endpoint_id = excluded.endpoint_id,
									last_seen_at = NULL,
									revoked_at = NULL
								WHERE machine.account_id = excluded.account_id
								RETURNING ${machineColumns}
							`;
							// Another account registered this id between the check above and the insert.
							if (inserted === undefined) {
								yield* sql`UPDATE pairing SET status = 'superseded' WHERE id = ${pairing.id}`;
								return undefined;
							}
							const row = machineRow(inserted);
							const [account] = yield* sql<{ readonly name: string | null }>`
								SELECT name FROM account WHERE id = ${row.accountId}
							`;
							const connected: Relay.Connected = {
								machineId: row.id,
								account: { id: row.accountId, name: account?.name ?? null },
							};
							const connectedJson = yield* encodeJson(connected);
							yield* sql`
								UPDATE pairing SET status = 'active', connected = ${connectedJson}
								WHERE id = ${pairing.id}
							`;
							yield* sql`
								UPDATE pairing SET status = 'superseded'
								WHERE machine_id = ${machineId} AND id <> ${pairing.id}
									AND status IN ('pending', 'approved')
							`;
							return connected;
						}),
					),
				);

			return Machines.of({
				challenge: Effect.fn("Machines.challenge")(
					function* (authId) {
						const account = yield* accounts.ensureAccount(authId);
						yield* takeRate(
							`challenge:acct:${account.id}`,
							challengeAccountLimit,
							rateWindowSeconds,
							"Too many registration challenges requested; try again later",
						);
						yield* sql`DELETE FROM registration_challenge WHERE expires_at <= ${fromNow(sql, -3600)}`;
						const challenge = Base64Url.encode(random(32));
						yield* sql`
							INSERT INTO registration_challenge (challenge, account_id, expires_at)
							VALUES (${challenge}, ${account.id}, ${fromNow(sql, challengeSeconds)})
						`;
						return { challenge, expiresIn: challengeSeconds };
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				register: Effect.fn("Machines.register")(
					function* (jws, clientIp) {
						if (clientIp !== null) {
							yield* takeRate(
								`register:ip:${rateLimitIp(clientIp)}`,
								registerIpLimit,
								rateWindowSeconds,
								"Too many registration requests; try again later",
							);
						}
						const header = yield* Jws.peek(jws).pipe(Effect.mapError(() => invalid("Malformed signed request")));
						if (header.jwk === undefined) return yield* invalid("A registration request embeds its key");
						const claims = yield* Jws.verify(jws, header.jwk).pipe(
							Effect.flatMap(Schema.decodeUnknownEffect(Relay.RegisterClaims)),
							Effect.mapError(() => invalid("Invalid signed request")),
						);
						yield* fresh(claims.iat);
						const keyId = yield* Jws.thumbprint(header.jwk).pipe(Effect.orDie);
						const endpointId = yield* Jws.irohEndpointId(header.jwk).pipe(
							Effect.mapError(() => invalid("Invalid identity key")),
						);
						yield* takeRate(
							`register:key:${keyId}`,
							registerKeyLimit,
							rateWindowSeconds,
							"Too many registration requests for this machine; try again later",
						);
						const machineId = uuid(claims.machine.id);
						return yield* retryTransient(
							sql.withTransaction(
								Effect.gen(function* () {
									// Refuse a known identity key attempting to register under a different machine id.
									const takenMachine = yield* sql`
										SELECT 1 FROM machine
										WHERE (key_id = ${keyId} OR endpoint_id = ${endpointId})
											AND id <> ${machineId}
									`;
									if (takenMachine.length > 0) {
										return yield* invalid("This identity key is already registered to another machine");
									}
									const takenPairing = yield* sql`
										SELECT 1 FROM pairing
										WHERE (key_id = ${keyId} OR endpoint_id = ${endpointId})
											AND machine_id <> ${machineId}
											AND status IN ('pending', 'approved')
											AND expires_at > ${now(sql)}
									`;
									if (takenPairing.length > 0) {
										return yield* invalid("This identity key is already registering another machine");
									}
									let requestedBy: string | null = null;
									let boundChallenge: string | null = null;
									if (claims.challenge !== undefined) {
										const [consumed] = yield* sql<{ readonly accountId: string }>`
											UPDATE registration_challenge
											SET used_at = ${now(sql)}
											WHERE challenge = ${claims.challenge}
												AND used_at IS NULL
												AND expires_at > ${now(sql)}
											RETURNING account_id
										`;
										if (consumed === undefined) {
											return yield* invalid("Invalid, expired, or already used registration challenge");
										}
										requestedBy = consumed.accountId;
										boundChallenge = claims.challenge;
									}
									yield* sql`DELETE FROM pairing WHERE expires_at < ${fromNow(sql, -86_400)}`;
									yield* sql`DELETE FROM registration_challenge WHERE expires_at < ${fromNow(sql, -86_400)}`;
									const code = userCode();
									const machineJson = yield* encodeJson(claims.machine);
									const jwkJson = yield* encodeJson(header.jwk);
									yield* sql`
										INSERT INTO pairing (
											id, user_code, machine_id, machine, key, key_id, endpoint_id, status,
											requested_by, challenge, request_ip, expires_at
										)
										VALUES (
											${uuidv7()}, ${code}, ${machineId}, ${machineJson},
											${jwkJson}, ${keyId}, ${endpointId}, 'pending',
											${requestedBy}, ${boundChallenge}, ${clientIp},
											${fromNow(sql, pairingSeconds)}
										)
									`;
									return { userCode: code, expiresIn: pairingSeconds, interval: pollSeconds };
								}),
							),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				poll: Effect.fn("Machines.poll")(
					function* (jws) {
						const header = yield* Jws.peek(jws).pipe(Effect.mapError(() => invalid("Malformed signed request")));
						if (header.kid === undefined) return yield* invalid("The request names no key");
						const hint = yield* Jws.peekClaims(jws).pipe(
							Effect.flatMap(decodePollHint),
							Effect.mapError(() => invalid("Invalid signed request")),
						);
						const [record] = yield* retryTransient(
							sql<PairingRecord>`
								SELECT ${pairingColumns} FROM pairing
								WHERE user_code = ${hint.userCode} AND key_id = ${header.kid}
							`,
						);
						if (record === undefined) return yield* new Relay.NotFound({ message: "Unknown registration" });
						const pairing = pairingRow(record);
						const claims = yield* Jws.verify(jws, pairing.key).pipe(
							Effect.flatMap(Schema.decodeUnknownEffect(Relay.PollClaims)),
							Effect.mapError(() => invalid("Invalid signed request")),
						);
						yield* fresh(claims.iat);
						if (claims.userCode !== pairing.userCode) return yield* invalid("Invalid signed request");
						switch (pairing.status) {
							case "superseded":
								return { status: "superseded" } as const;
							case "active":
							case "approved": {
								const connected =
									pairing.connected ?? (pairing.expired ? undefined : yield* activate(pairing.id));
								if (connected !== undefined) return { status: "approved", connected } as const;
								const [now] = yield* sql<{ readonly status: PairingRow["status"] }>`
									SELECT status FROM pairing WHERE id = ${pairing.id}
								`;
								return { status: now?.status === "superseded" ? "superseded" : "expired" } as const;
							}
							case "pending":
								if (pairing.expired) return { status: "expired" } as const;
								yield* retryTransient(sql`UPDATE pairing SET seen_at = ${now(sql)} WHERE id = ${pairing.id}`);
								return { status: "pending" } as const;
						}
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				inspect: Effect.fn("Machines.inspect")(
					function* (authId, code, clientIp) {
						const caller = yield* accounts.ensureAccount(authId);
						yield* enforceCodeRate(caller.id, clientIp);
						return yield* Effect.gen(function* () {
							const [pairing] = yield* retryTransient(
								sql<{
									readonly machine: string;
									readonly keyId: string;
									readonly endpointId: string;
									readonly requestedBy: string | null;
									readonly requestIp: string | null;
									readonly expiresAt: string;
									readonly waiting: number;
								}>`
									SELECT
										machine, key_id, endpoint_id, requested_by, request_ip, expires_at,
										seen_at > ${fromNow(sql, -waitingSeconds)} AS waiting
									FROM pairing
									WHERE user_code = ${typed(code)} AND status = 'pending' AND expires_at > ${now(sql)}
								`,
							);
							if (pairing === undefined) {
								return yield* new Relay.NotFound({ message: "Unknown or expired code" });
							}
							// Never disclose identity details of another account's challenge-bound registration.
							if (pairing.requestedBy !== null && pairing.requestedBy !== caller.id) {
								return yield* new Relay.NotFound({ message: "Unknown or expired code" });
							}
							if (!bool(pairing.waiting)) {
								return yield* new Relay.NotFound({
									message: "The machine stopped waiting; run connect on it again",
								});
							}
							const machine = decodeMachineInfo(pairing.machine);
							const [existing] = yield* retryTransient(
								sql<{
									readonly accountId: string;
									readonly revokedAt: string | null;
								}>`
									SELECT account_id, revoked_at FROM machine WHERE id = ${uuid(machine.id)}
								`,
							);
							if (existing !== undefined && existing.accountId !== caller.id) {
								return yield* new Relay.Forbidden({
									message: "Only the machine's owner can approve a replacement for this machine",
								});
							}
							return {
								machine,
								keyId: pairing.keyId,
								fingerprint: Jws.fingerprintOf(pairing.keyId),
								endpointId: pairing.endpointId,
								requestIp: pairing.requestIp,
								replaces: existing !== undefined && existing.revokedAt === null,
								expiresAt: pairing.expiresAt,
							} satisfies Relay.PendingRegistration;
						}).pipe(
							Effect.tapError((error) =>
								error._tag === "SqlError"
									? Effect.void
									: recordRate(`code-fail:acct:${caller.id}`, rateWindowSeconds),
							),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				approve: Effect.fn("Machines.approve")(
					function* (authId, input, clientIp) {
						const approver = yield* accounts.ensureAccount(authId);
						yield* enforceCodeRate(approver.id, clientIp);
						if (input.challenge === undefined && input.keyId === undefined) {
							return yield* new Relay.BadRequest({
								message: "Approval requires either a registration challenge or the inspected keyId",
							});
						}
						return yield* retryTransient(
							sql.withTransaction(
								Effect.gen(function* () {
									const [pairing] = yield* sql<{
										readonly id: string;
										readonly machine: string;
										readonly keyId: string;
										readonly requestedBy: string | null;
										readonly challenge: string | null;
										readonly waiting: number;
									}>`
										SELECT
											id, machine, key_id, requested_by, challenge,
											seen_at > ${fromNow(sql, -waitingSeconds)} AS waiting
										FROM pairing
										WHERE user_code = ${typed(input.userCode)} AND status = 'pending' AND expires_at > ${now(sql)}
									`;
									if (pairing === undefined) {
										return yield* new Relay.NotFound({ message: "Unknown or expired code" });
									}
									// Check cross-account ownership before liveness so another account cannot probe waiting state.
									if (pairing.challenge !== null) {
										if (pairing.requestedBy !== approver.id) {
											return yield* new Relay.Forbidden({
												message: "This registration was started by another account",
											});
										}
										if (input.challenge === undefined || !Door.matches(input.challenge, pairing.challenge)) {
											return yield* new Relay.Forbidden({
												message: "This registration requires the challenge that started it",
											});
										}
									} else if (input.challenge !== undefined) {
										return yield* new Relay.Forbidden({
											message: "This code is not bound to your registration challenge",
										});
									}
									const machine = decodeMachineInfo(pairing.machine);
									if (!bool(pairing.waiting)) {
										return yield* new Relay.NotFound({
											message: "The machine stopped waiting; run connect on it again",
										});
									}
									if (input.keyId !== undefined && !Door.matches(input.keyId, pairing.keyId)) {
										return yield* new Relay.Conflict({
											message: "Pending machine identity does not match the inspected key",
										});
									}
									const [existing] = yield* sql<{
										readonly accountId: string;
										readonly revokedAt: string | null;
									}>`
										SELECT account_id, revoked_at FROM machine WHERE id = ${uuid(machine.id)}
									`;
									// A known machine id (live or previously deregistered) belongs strictly to its owner.
									if (existing !== undefined && existing.accountId !== approver.id) {
										return yield* new Relay.Forbidden({
											message: "Only the machine's owner can approve a replacement for this machine",
										});
									}
									yield* sql`
										UPDATE pairing SET status = 'approved', approved_by = ${approver.id},
											expires_at = max(expires_at, ${fromNow(sql, claimSeconds)})
										WHERE id = ${pairing.id}
									`;
									return {
										machine,
										replaces: existing !== undefined && existing.revokedAt === null,
									};
								}),
							),
						).pipe(
							Effect.tapError((error) =>
								error._tag === "SqlError"
									? Effect.void
									: recordRate(`code-fail:acct:${approver.id}`, rateWindowSeconds),
							),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				listOwned: Effect.fn("Machines.listOwned")(function* (authId) {
					const account = yield* accounts.ensureAccount(authId);
					const rows = yield* retryTransient(
						sql<MachineRecord>`
							SELECT ${machineColumns} FROM machine
							WHERE account_id = ${account.id} AND revoked_at IS NULL
							ORDER BY created_at, id
						`,
					).pipe(Effect.orDie);
					return rows.map((row) => toMachine(machineRow(row)));
				}),

				removeOwned: Effect.fn("Machines.removeOwned")(function* (authId, machineId) {
					const account = yield* accounts.ensureAccount(authId);
					yield* retryTransient(
						sql.withTransaction(
							Effect.gen(function* () {
								const [machine] = yield* sql<{ readonly accountId: string }>`
									SELECT account_id FROM machine WHERE id = ${uuid(machineId)} AND revoked_at IS NULL
								`;
								if (machine === undefined) {
									return yield* new Relay.NotFound({ message: "No such registered machine" });
								}
								if (machine.accountId !== account.id) {
									return yield* new Relay.Forbidden({ message: "Only the machine's owner can remove it" });
								}
								yield* sql`UPDATE machine SET revoked_at = ${now(sql)} WHERE id = ${uuid(machineId)}`;
								yield* sql`DELETE FROM link WHERE machine_id = ${uuid(machineId)}`;
							}),
						),
					).pipe(Effect.catchTag("SqlError", Effect.die));
				}),

				listWorkspace: Effect.fn("Machines.listWorkspace")(function* (authId, workspaceId) {
					yield* sharedWorkspace(authId, workspaceId);
					const rows = yield* retryTransient(
						sql<MachineRecord>`
							SELECT ${machineColumnsOf}
							FROM link l
							JOIN machine m ON m.id = l.machine_id
							WHERE l.workspace_id = ${uuid(workspaceId)} AND m.revoked_at IS NULL
							ORDER BY l.created_at, m.id
						`,
					).pipe(Effect.orDie);
					return rows.map((row) => toMachine(machineRow(row)));
				}),

				link: Effect.fn("Machines.link")(function* (authId, workspaceId, machineId) {
					const { account } = yield* sharedWorkspace(authId, workspaceId);
					return yield* retryTransient(
						sql.withTransaction(
							Effect.gen(function* () {
								// In the write transaction, so a deregistration can't run between this read and the insert.
								const [record] = yield* sql<MachineRecord>`
									SELECT ${machineColumns} FROM machine
									WHERE id = ${uuid(machineId)} AND revoked_at IS NULL
								`;
								if (record === undefined) {
									return yield* new Relay.NotFound({ message: "No such registered machine" });
								}
								const machine = machineRow(record);
								if (machine.accountId !== account.id) {
									return yield* new Relay.Forbidden({
										message: "Only the machine's owner can link it to a workspace",
									});
								}
								yield* sql`
									INSERT INTO link (workspace_id, machine_id, linked_by)
									VALUES (${uuid(workspaceId)}, ${machine.id}, ${account.id})
									ON CONFLICT (workspace_id, machine_id) DO NOTHING
								`;
								return toMachine(machine);
							}),
						),
					).pipe(Effect.catchTag("SqlError", Effect.die));
				}),

				unlink: Effect.fn("Machines.unlink")(function* (authId, workspaceId, machineId) {
					// The owner's way out needs no membership: they may have left the workspace since linking.
					const owner = yield* accounts.ensureAccount(authId);
					const own = yield* retryTransient(
						sql`
							DELETE FROM link
							WHERE workspace_id = ${uuid(workspaceId)} AND machine_id = ${uuid(machineId)}
								AND machine_id IN (SELECT id FROM machine WHERE account_id = ${owner.id})
							RETURNING machine_id
						`,
					).pipe(Effect.orDie);
					if (own.length > 0) return;
					const { account, role } = yield* sharedWorkspace(authId, workspaceId);
					const [existing] = yield* retryTransient(
						sql<{ readonly accountId: string }>`
							SELECT m.account_id
							FROM link l
							JOIN machine m ON m.id = l.machine_id
							WHERE l.workspace_id = ${uuid(workspaceId)} AND l.machine_id = ${uuid(machineId)}
						`,
					).pipe(Effect.orDie);
					if (existing === undefined) {
						return yield* new Relay.NotFound({ message: "This machine is not linked to this workspace" });
					}
					if (existing.accountId !== account.id && !canManageOthers(role)) {
						return yield* new Relay.Forbidden({
							message: "Only the machine's owner or a workspace admin can unlink it",
						});
					}
					yield* retryTransient(
						sql`
							DELETE FROM link
							WHERE workspace_id = ${uuid(workspaceId)} AND machine_id = ${uuid(machineId)}
						`,
					).pipe(Effect.orDie);
				}),

				heartbeat: Effect.fn("Machines.heartbeat")(
					function* (jws) {
						const { row, claims } = yield* signed(jws, Relay.HeartbeatClaims);
						if (claims.machine.id !== row.id) {
							return yield* invalid("The request names another machine");
						}
						const info = claims.machine;
						yield* retryTransient(
							sql`
								UPDATE machine SET
									last_seen_at = ${now(sql)},
									local_host_name = ${info.localHostName},
									given_name = ${info.givenName},
									os = ${info.os},
									arch = ${info.arch},
									version = ${info.version},
									iroh_relay_url = ${info.irohRelayUrl}
								WHERE id = ${row.id} AND revoked_at IS NULL
							`,
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				revoke: Effect.fn("Machines.revoke")(
					function* (jws) {
						const { row, claims } = yield* signed(jws, Relay.RevokeClaims);
						if (claims.machineId !== row.id) {
							return yield* invalid("The request names another machine");
						}
						yield* retryTransient(
							sql.withTransaction(
								Effect.gen(function* () {
									// A jti is kept for twice the freshness window: past that, its iat already refuses a replay.
									yield* sql`DELETE FROM assertion WHERE expires_at < ${now(sql)}`;
									const accepted = yield* sql`
										INSERT INTO assertion (jti, expires_at)
										VALUES (${claims.jti}, ${fromNow(sql, (2 * freshness) / 1000)})
										ON CONFLICT (jti) DO NOTHING RETURNING jti
									`;
									if (accepted.length === 0) return yield* invalid("This request was already used");
									yield* sql`UPDATE machine SET revoked_at = ${now(sql)} WHERE id = ${row.id}`;
									yield* sql`DELETE FROM link WHERE machine_id = ${row.id}`;
								}),
							),
						);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				check: Effect.fn("Machines.check")(
					function* (jws) {
						const { row, claims } = yield* signed(jws, Relay.CheckClaims);
						if (!isUuid(claims.actor.id)) return { allowed: false } as const;
						const actorId = uuid(claims.actor.id);
						// Ownership is a fact about the account and the machine alone, so the owner's answer
						// ignores the scope: no membership and no link are asked for. Skip this query entirely
						// when the actor is not the machine's owner.
						if (actorId === row.accountId) {
							const [owner] = yield* retryTransient(
								sql<{ readonly name: string | null }>`
									SELECT a.name
									FROM devkey dk
									JOIN account a ON a.id = dk.account_id
									JOIN machine m ON m.account_id = a.id AND m.id = ${row.id} AND m.revoked_at IS NULL
									WHERE dk.endpoint_id = ${claims.endpoint}
										AND dk.account_id = ${actorId}
										AND dk.expires_at > ${now(sql)}
								`,
							);
							return owner === undefined
								? ({ allowed: false } as const)
								: ({ allowed: true, access: "owner", name: owner.name } as const);
						}
						if (!isUuid(claims.actor.scope)) return { allowed: false } as const;
						// Permitted(m, k, a, w): shared workspace, live registered machine, linked to workspace,
						// actor is a member of workspace, and devkey binds endpoint k to actor a.
						const [member] = yield* retryTransient(
							sql<{ readonly name: string | null }>`
								SELECT a.name
								FROM devkey dk
								JOIN account a ON a.id = dk.account_id
								JOIN member mem ON mem.account_id = a.id AND mem.workspace_id = ${uuid(claims.actor.scope)}
								JOIN workspace w ON w.id = mem.workspace_id AND w.slug <> ${Relay.DEFAULT_PERSONAL_WORKSPACE_SLUG}
								JOIN link l ON l.workspace_id = w.id AND l.machine_id = ${row.id}
								JOIN machine m ON m.id = l.machine_id AND m.revoked_at IS NULL
								WHERE dk.endpoint_id = ${claims.endpoint}
									AND dk.account_id = ${actorId}
									AND dk.expires_at > ${now(sql)}
							`,
						);
						return member === undefined
							? ({ allowed: false } as const)
							: ({ allowed: true, access: "view", name: member.name } as const);
					},
					Effect.catchTag("SqlError", Effect.die),
				),

				endpoints: Effect.fn("Machines.endpoints")(function* (authId, payload) {
					const account = yield* accounts.ensureAccount(authId);
					let endpointId: string | null = null;
					if (payload.jws !== undefined) {
						const header = yield* Jws.peek(payload.jws).pipe(
							Effect.mapError(() => invalid("Malformed endpoint binding")),
						);
						if (header.jwk === undefined) return yield* invalid("An endpoint binding embeds its key");
						const claims = yield* Jws.verify(payload.jws, header.jwk).pipe(
							Effect.flatMap(Schema.decodeUnknownEffect(Relay.EndpointBindClaims)),
							Effect.mapError(() => invalid("Invalid endpoint binding")),
						);
						yield* fresh(claims.iat);
						if (claims.sub !== account.id) {
							return yield* invalid("Endpoint binding subject does not match the signed-in account");
						}
						endpointId = yield* Jws.irohEndpointId(header.jwk).pipe(
							Effect.mapError(() => invalid("Invalid endpoint key")),
						);
					}
					const vouches = payload.vouch === undefined ? [] : [...new Set(payload.vouch)];
					return yield* retryTransient(
						sql.withTransaction(
							Effect.gen(function* () {
								// The write transaction runs alone, so the caps below hold under concurrent requests.
								let expiresAt = DateTime.formatIso(
									DateTime.add(yield* DateTime.now, { seconds: vouchSeconds }),
								);
								if (endpointId !== null) {
									yield* sql`DELETE FROM devkey WHERE expires_at <= ${now(sql)}`;
									const [others] = yield* sql<{ readonly count: number }>`
										SELECT count(*) AS count FROM devkey
										WHERE account_id = ${account.id} AND endpoint_id <> ${endpointId}
									`;
									if ((others?.count ?? 0) >= maxDeviceKeysPerAccount) {
										return yield* new Relay.BadRequest({
											message: `At most ${maxDeviceKeysPerAccount} devices can be signed in per account`,
										});
									}
									const [bound] = yield* sql<{ readonly expiresAt: string }>`
										INSERT INTO devkey (endpoint_id, account_id, expires_at)
										VALUES (${endpointId}, ${account.id}, ${fromNow(sql, deviceKeySeconds)})
										ON CONFLICT (endpoint_id) DO UPDATE SET
											account_id = excluded.account_id,
											expires_at = excluded.expires_at
										RETURNING expires_at
									`;
									if (bound !== undefined) expiresAt = bound.expiresAt;
								}
								if (vouches.length > 0) {
									yield* sql`DELETE FROM vouch WHERE account_id = ${account.id} AND expires_at <= ${now(sql)}`;
									const existing = yield* sql<{ readonly endpointId: string }>`
										SELECT endpoint_id FROM vouch WHERE account_id = ${account.id}
									`;
									const total = new Set([...existing.map((item) => item.endpointId), ...vouches]).size;
									if (total > maxVouchesPerAccount) {
										return yield* new Relay.BadRequest({
											message: `At most ${maxVouchesPerAccount} vouched endpoints are allowed per account`,
										});
									}
									// Batch all vouches into a single INSERT so we hold the write lock for 1 round-trip, not N.
									const values = sql.csv(
										vouches.map((vouched) => sql`(${account.id}, ${vouched}, ${fromNow(sql, vouchSeconds)})`),
									);
									const [row] = yield* sql<{ readonly expiresAt: string }>`
										INSERT INTO vouch (account_id, endpoint_id, expires_at)
										VALUES ${values}
										ON CONFLICT (account_id, endpoint_id) DO UPDATE SET
											expires_at = excluded.expires_at
										RETURNING expires_at
									`;
									if (endpointId === null && row !== undefined) expiresAt = row.expiresAt;
								}
								return { endpointId, expiresAt };
							}),
						),
					).pipe(Effect.catchTag("SqlError", Effect.die));
				}),

				unbind: Effect.fn("Machines.unbind")(function* (authId, endpointId) {
					const account = yield* accounts.ensureAccount(authId);
					yield* retryTransient(
						sql`
							DELETE FROM devkey
							WHERE endpoint_id = ${endpointId} AND account_id = ${account.id}
						`,
					).pipe(Effect.orDie);
				}),

				irohAuth: Effect.fn("Machines.irohAuth")(function* (endpointId) {
					if (!isEndpointId(endpointId)) return false;
					const [row] = yield* retryTransient(
						sql<{ readonly admitted: number }>`
							SELECT (
								EXISTS (SELECT 1 FROM machine WHERE endpoint_id = ${endpointId} AND revoked_at IS NULL)
								OR EXISTS (SELECT 1 FROM devkey WHERE endpoint_id = ${endpointId} AND expires_at > ${now(sql)})
								OR EXISTS (SELECT 1 FROM vouch WHERE endpoint_id = ${endpointId} AND expires_at > ${now(sql)})
							) AS admitted
						`,
					).pipe(Effect.orDie);
					return bool(row?.admitted);
				}),

				prune: Effect.gen(function* () {
					yield* retryTransient(sql`DELETE FROM pairing WHERE expires_at < ${fromNow(sql, -86_400)}`);
					yield* retryTransient(
						sql`DELETE FROM registration_challenge WHERE expires_at < ${fromNow(sql, -86_400)}`,
					);
					yield* retryTransient(sql`DELETE FROM rate_limit WHERE reset_at < ${now(sql)}`);
					yield* retryTransient(sql`DELETE FROM devkey WHERE expires_at <= ${now(sql)}`);
					yield* retryTransient(sql`DELETE FROM vouch WHERE expires_at <= ${now(sql)}`);
					yield* retryTransient(sql`DELETE FROM assertion WHERE expires_at < ${now(sql)}`);
				}).pipe(Effect.orDie, Effect.withSpan("Machines.prune")),
			});
		}),
	);
}
