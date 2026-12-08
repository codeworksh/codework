/* @effect-diagnostics nodeBuiltinImport:off -- the suite runs against a real Relay on a libSQL file. */
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { clerkUser, newRun, secretKey, startRelay } from "./utils.ts";

const run = newRun();
const irohToken = "iroh-test-secret-token";
const decodeMe = Schema.decodeUnknownSync(Relay.Me);
const decodeWorkspace = Schema.decodeUnknownSync(Relay.Workspace);
const decodeCheck = Schema.decodeUnknownSync(Relay.CheckResult);
const decodeError = Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String, message: Schema.String }));
const decodeEndpoints = Schema.decodeUnknownSync(Relay.EndpointsResult);

let relay: Awaited<ReturnType<typeof startRelay>>;
let owner: Awaited<ReturnType<typeof clerkUser>>;
let member: Awaited<ReturnType<typeof clerkUser>>;
let outsider: Awaited<ReturnType<typeof clerkUser>>;

const asPerson = async (who: Awaited<ReturnType<typeof clerkUser>>, path: string, init: RequestInit = {}) =>
	fetch(`${relay.base}${path}`, {
		...init,
		headers: { authorization: `Bearer ${await who.token()}`, "content-type": "application/json" },
	});

const irohCallout = (endpointId: string, token?: string) =>
	fetch(`${relay.base}/v1/iroh/auth`, {
		method: "POST",
		headers: {
			"x-iroh-endpoint-id": endpointId,
			...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
		},
	});

const registerMachine = async (who: Awaited<ReturnType<typeof clerkUser>>, name: string) => {
	const id = randomUUID();
	const key = await Effect.runPromise(Jws.generate());
	const keyId = await Effect.runPromise(Jws.thumbprint(Jws.publicOf(key)));
	const endpointId = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(key)));
	const claims: Relay.RegisterClaims = {
		op: "machine.register",
		iat: Date.now(),
		machine: {
			id,
			source: "generated",
			localHostName: name,
			givenName: null,
			os: "linux",
			arch: "arm64",
			version: "0.0.0",
			irohRelayUrl: "http://127.0.0.1:3340",
		},
	};
	const regRes = await fetch(`${relay.base}/v1/machines`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jws: await Effect.runPromise(Jws.sign(claims, key, { embed: true })) }),
	});
	expect(regRes.status).toBe(200);
	const { userCode } = Schema.decodeUnknownSync(Relay.PairingCreated)(await regRes.json());
	const appRes = await asPerson(who, "/v1/machines/approve", {
		method: "POST",
		body: JSON.stringify({ userCode, keyId }),
	});
	expect(appRes.status).toBe(200);
	const pollRes = await fetch(`${relay.base}/v1/machines/poll`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			jws: await Effect.runPromise(
				Jws.sign({ op: "machine.poll", iat: Date.now(), userCode } satisfies Relay.PollClaims, key, { kid: keyId }),
			),
		}),
	});
	expect(pollRes.status).toBe(200);
	const polled = Schema.decodeUnknownSync(Relay.PairingStatus)(await pollRes.json());
	expect(polled.status).toBe("approved");
	return { id, key, keyId, endpointId };
};

const checkAccess = async (
	machine: { readonly key: Jws.PrivateKey; readonly keyId: string },
	endpoint: string,
	actor: { readonly id: string; readonly scope: string },
) => {
	const claims: Relay.CheckClaims = {
		op: "machine.check",
		iat: Date.now(),
		endpoint,
		actor,
	};
	return fetch(`${relay.base}/v1/machines/check`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jws: await Effect.runPromise(Jws.sign(claims, machine.key, { kid: machine.keyId })) }),
	});
};

const bindKey = async (
	who: Awaited<ReturnType<typeof clerkUser>>,
	key: Jws.PrivateKey,
	sub: string,
	options: { readonly iat?: number; readonly vouch?: ReadonlyArray<string> } = {},
) => {
	const claims: Relay.EndpointBindClaims = {
		op: "endpoint.bind",
		sub,
		iat: options.iat ?? Date.now(),
	};
	const jws = await Effect.runPromise(Jws.sign(claims, key, { embed: true }));
	return asPerson(who, "/v1/endpoints", {
		method: "POST",
		body: JSON.stringify({ jws, ...(options.vouch === undefined ? {} : { vouch: options.vouch }) }),
	});
};

describe.skipIf(secretKey === undefined)("relay authorization, endpoints, and iroh auth", () => {
	beforeAll(async () => {
		relay = await startRelay(run, { IROH_AUTH_TOKEN: irohToken });
		owner = await clerkUser(`${run}-owner`);
		member = await clerkUser(`${run}-member`);
		outsider = await clerkUser(`${run}-outsider`);
	});

	afterAll(async () => {
		await owner?.remove();
		await member?.remove();
		await outsider?.remove();
		relay?.stop();
	});

	it("round-trips Ed25519 JWK seed and Iroh endpoint id helpers", async () => {
		const key = await Effect.runPromise(Jws.generate());
		const seed = await Effect.runPromise(Jws.seedOf(key));
		const endpointId = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(key)));
		const restored = await Effect.runPromise(Jws.publicOfEndpoint(endpointId));
		expect(seed.length).toBe(32);
		expect(endpointId).toMatch(/^[0-9a-f]{64}$/);
		expect(restored).toEqual(Jws.publicOf(key));
		const invalid = await Effect.runPromise(Effect.exit(Jws.publicOfEndpoint("not-hex")));
		expect(invalid._tag).toBe("Failure");
	});

	it("enforces every IrohP2P.tla Relay authorization rule, personal workspace refusal, endpoint binding, and iroh auth", async () => {
		const ownerMe = decodeMe(await (await asPerson(owner, "/v1/me")).json());
		const memberMe = decodeMe(await (await asPerson(member, "/v1/me")).json());
		const outsiderMe = decodeMe(await (await asPerson(outsider, "/v1/me")).json());
		const personalWs = ownerMe.workspaces.find(Relay.isPersonalWorkspace)!;

		const teamWs = decodeWorkspace(
			await (
				await asPerson(owner, "/v1/workspaces", { method: "POST", body: JSON.stringify({ name: "Core Team" }) })
			).json(),
		);
		// Add member to teamWs.
		relay.query(
			`INSERT INTO member (workspace_id, account_id, role) VALUES ('${teamWs.id}', '${memberMe.account.id}', 'member')`,
		);

		const machineLinked = await registerMachine(owner, "linked-box");
		const machineUnlinked = await registerMachine(owner, "unlinked-box");

		// Personal ('local') workspace refuses link, list, and unlink.
		const personalLink = await asPerson(owner, `/v1/workspaces/${personalWs.id}/machines`, {
			method: "POST",
			body: JSON.stringify({ machineId: machineLinked.id }),
		});
		const personalList = await asPerson(owner, `/v1/workspaces/${personalWs.id}/machines`);
		const personalUnlink = await asPerson(owner, `/v1/workspaces/${personalWs.id}/machines/${machineLinked.id}`, {
			method: "DELETE",
		});

		// Non-owner member cannot link owner's machine; owner can.
		const nonOwnerLink = await asPerson(member, `/v1/workspaces/${teamWs.id}/machines`, {
			method: "POST",
			body: JSON.stringify({ machineId: machineLinked.id }),
		});
		const ownerLink = await asPerson(owner, `/v1/workspaces/${teamWs.id}/machines`, {
			method: "POST",
			body: JSON.stringify({ machineId: machineLinked.id }),
		});
		expect(ownerLink.status).toBe(200);

		// Desktop keys: member, owner, outsider, attacker (never bound), vouched (unlinked machine).
		const memberKey = await Effect.runPromise(Jws.generate());
		const ownerKey = await Effect.runPromise(Jws.generate());
		const outsiderKey = await Effect.runPromise(Jws.generate());
		const attackerKey = await Effect.runPromise(Jws.generate());
		const vouchedKey = await Effect.runPromise(Jws.generate());

		const memberEp = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(memberKey)));
		const ownerEp = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(ownerKey)));
		const outsiderEp = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(outsiderKey)));
		const attackerEp = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(attackerKey)));
		const vouchedEp = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(vouchedKey)));

		// Endpoint binding checks: sub !== caller.accountId replay and stale iat are refused.
		const subMismatch = await bindKey(member, memberKey, ownerMe.account.id);
		const staleBind = await bindKey(member, memberKey, memberMe.account.id, { iat: Date.now() - 120_000 });
		const memberBind = await bindKey(member, memberKey, memberMe.account.id, { vouch: [vouchedEp] });
		const ownerBind = await bindKey(owner, ownerKey, ownerMe.account.id);
		const outsiderBind = await bindKey(outsider, outsiderKey, outsiderMe.account.id);
		expect(decodeEndpoints(await memberBind.json()).endpointId).toBe(memberEp);
		expect(ownerBind.status).toBe(200);
		expect(outsiderBind.status).toBe(200);

		// iroh-relay admission callout (/v1/iroh/auth): requires bearer token, admits registered machine,
		// live devkey, and live vouch; denies unknown endpoint.
		const irohNoAuth = await irohCallout(machineLinked.endpointId);
		const irohWrongAuth = await irohCallout(machineLinked.endpointId, "wrong");
		const irohMachine = await irohCallout(machineLinked.endpointId, irohToken);
		const irohDeviceKey = await irohCallout(memberEp, irohToken);
		const irohVouch = await irohCallout(vouchedEp, irohToken);
		const irohUnknown = await irohCallout(attackerEp, irohToken);

		// Check matrix against linked machine and unlinked machine:
		const validMember = decodeCheck(
			await (await checkAccess(machineLinked, memberEp, { id: memberMe.account.id, scope: teamWs.id })).json(),
		);
		const unboundAttacker = decodeCheck(
			await (await checkAccess(machineLinked, attackerEp, { id: memberMe.account.id, scope: teamWs.id })).json(),
		);
		const vouchedAsActor = decodeCheck(
			await (await checkAccess(machineLinked, vouchedEp, { id: memberMe.account.id, scope: teamWs.id })).json(),
		);
		const crossAccountKey = decodeCheck(
			await (await checkAccess(machineLinked, ownerEp, { id: memberMe.account.id, scope: teamWs.id })).json(),
		);
		const personalScope = decodeCheck(
			await (
				await checkAccess(machineLinked, memberEp, {
					id: memberMe.account.id,
					scope: memberMe.workspaces.find(Relay.isPersonalWorkspace)!.id,
				})
			).json(),
		);
		const rootClaim = decodeCheck(
			await (await checkAccess(machineLinked, ownerEp, { id: "local", scope: "local" })).json(),
		);
		const nonMember = decodeCheck(
			await (await checkAccess(machineLinked, outsiderEp, { id: outsiderMe.account.id, scope: teamWs.id })).json(),
		);
		const unlinkedMachine = decodeCheck(
			await (await checkAccess(machineUnlinked, memberEp, { id: memberMe.account.id, scope: teamWs.id })).json(),
		);

		// The owner's bound key gets owner access with no link and whatever the scope names.
		const ownerAsOwner = async (machine: typeof machineLinked, scope: string) =>
			decodeCheck(await (await checkAccess(machine, ownerEp, { id: ownerMe.account.id, scope })).json());
		const ownerChecks = {
			unlinkedPersonalScope: await ownerAsOwner(machineUnlinked, personalWs.id),
			unlinkedSharedScope: await ownerAsOwner(machineUnlinked, teamWs.id),
			unlinkedUnrelatedScope: await ownerAsOwner(machineUnlinked, randomUUID()),
			unlinkedNonUuidScope: await ownerAsOwner(machineUnlinked, "anything"),
			linkedSharedScope: await ownerAsOwner(machineLinked, teamWs.id),
			// A key bound to the member, naming the owner as its actor.
			otherAccountsKey: decodeCheck(
				await (
					await checkAccess(machineUnlinked, memberEp, { id: ownerMe.account.id, scope: personalWs.id })
				).json(),
			),
			// The owner of one machine is no one on another account's machine.
			outsiderOnOwnersMachine: decodeCheck(
				await (
					await checkAccess(machineUnlinked, outsiderEp, { id: outsiderMe.account.id, scope: personalWs.id })
				).json(),
			),
		};
		relay.query(
			`UPDATE devkey SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minute') WHERE endpoint_id = '${ownerEp}'`,
		);
		const ownerExpiredKey = await ownerAsOwner(machineUnlinked, personalWs.id);
		expect((await bindKey(owner, ownerKey, ownerMe.account.id)).status).toBe(200);
		expect((await asPerson(owner, `/v1/endpoints/${ownerEp}`, { method: "DELETE" })).status).toBe(204);
		const ownerUnboundKey = await ownerAsOwner(machineUnlinked, personalWs.id);
		expect((await bindKey(owner, ownerKey, ownerMe.account.id)).status).toBe(200);

		// Member removed from workspace -> denied immediately.
		relay.query(`DELETE FROM member WHERE workspace_id = '${teamWs.id}' AND account_id = '${memberMe.account.id}'`);
		const afterMemberRemoved = decodeCheck(
			await (await checkAccess(machineLinked, memberEp, { id: memberMe.account.id, scope: teamWs.id })).json(),
		);

		// Re-add member, then unbind key (sign-out) -> denied immediately.
		relay.query(
			`INSERT INTO member (workspace_id, account_id, role) VALUES ('${teamWs.id}', '${memberMe.account.id}', 'member')`,
		);
		expect((await asPerson(member, `/v1/endpoints/${memberEp}`, { method: "DELETE" })).status).toBe(204);
		const afterUnbind = decodeCheck(
			await (await checkAccess(machineLinked, memberEp, { id: memberMe.account.id, scope: teamWs.id })).json(),
		);

		// Re-bind member key, test non-admin unlink refusal vs owner unlink.
		expect((await bindKey(member, memberKey, memberMe.account.id)).status).toBe(200);
		const nonAdminUnlink = await asPerson(member, `/v1/workspaces/${teamWs.id}/machines/${machineLinked.id}`, {
			method: "DELETE",
		});
		const ownerUnlink = await asPerson(owner, `/v1/workspaces/${teamWs.id}/machines/${machineLinked.id}`, {
			method: "DELETE",
		});
		const afterUnlink = decodeCheck(
			await (await checkAccess(machineLinked, memberEp, { id: memberMe.account.id, scope: teamWs.id })).json(),
		);

		// Re-link, then deregister machine -> links deleted, check returns MachineRevoked, iroh auth returns false.
		expect(
			(
				await asPerson(owner, `/v1/workspaces/${teamWs.id}/machines`, {
					method: "POST",
					body: JSON.stringify({ machineId: machineLinked.id }),
				})
			).status,
		).toBe(200);
		const revokeRes = await fetch(`${relay.base}/v1/machines/revoke`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jws: await Effect.runPromise(
					Jws.sign(
						{
							op: "machine.revoke",
							iat: Date.now(),
							jti: randomUUID(),
							machineId: machineLinked.id,
						} satisfies Relay.RevokeClaims,
						machineLinked.key,
						{ kid: machineLinked.keyId },
					),
				),
			}),
		});
		expect(revokeRes.status).toBe(204);
		const afterRevokeCheck = await checkAccess(machineLinked, memberEp, {
			id: memberMe.account.id,
			scope: teamWs.id,
		});
		const ownerAfterRevokeCheck = await checkAccess(machineLinked, ownerEp, {
			id: ownerMe.account.id,
			scope: personalWs.id,
		});
		const irohAfterRevoke = await irohCallout(machineLinked.endpointId, irohToken);

		const artifact = {
			personalWorkspace: {
				link: { status: personalLink.status, tag: decodeError(await personalLink.json())._tag },
				list: { status: personalList.status, tag: decodeError(await personalList.json())._tag },
				unlink: { status: personalUnlink.status, tag: decodeError(await personalUnlink.json())._tag },
			},
			nonOwnerLink: { status: nonOwnerLink.status, tag: decodeError(await nonOwnerLink.json())._tag },
			endpoints: {
				subMismatch: { status: subMismatch.status, tag: decodeError(await subMismatch.json())._tag },
				staleBind: { status: staleBind.status, tag: decodeError(await staleBind.json())._tag },
			},
			irohAuth: {
				noAuth: irohNoAuth.status,
				wrongAuth: irohWrongAuth.status,
				registeredMachine: { status: irohMachine.status, body: await irohMachine.text() },
				deviceKey: { status: irohDeviceKey.status, body: await irohDeviceKey.text() },
				vouch: { status: irohVouch.status, body: await irohVouch.text() },
				unknown: { status: irohUnknown.status, body: await irohUnknown.text() },
				revokedMachine: { status: irohAfterRevoke.status, body: await irohAfterRevoke.text() },
			},
			checks: {
				validMember,
				unboundAttacker,
				vouchedAsActor,
				crossAccountKey,
				personalScope,
				rootClaim,
				nonMember,
				unlinkedMachine,
				owner: { ...ownerChecks, expiredKey: ownerExpiredKey, unboundKey: ownerUnboundKey },
				afterMemberRemoved,
				afterUnbind,
				nonAdminUnlink: { status: nonAdminUnlink.status, tag: decodeError(await nonAdminUnlink.json())._tag },
				ownerUnlinkStatus: ownerUnlink.status,
				afterUnlink,
				afterRevoke: { status: afterRevokeCheck.status, tag: decodeError(await afterRevokeCheck.json())._tag },
				ownerAfterRevoke: {
					status: ownerAfterRevokeCheck.status,
					tag: decodeError(await ownerAfterRevokeCheck.json())._tag,
				},
				remainingLinksForRevokedMachine: Number(
					relay.query(`SELECT count(*) FROM link WHERE machine_id = '${machineLinked.id}'`),
				),
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/authz.json");
	}, 60_000);

	it("lets an owner who left the workspace unlink their machine, and caps and purges device keys", async () => {
		const ownerMe = decodeMe(await (await asPerson(owner, "/v1/me")).json());
		const memberMe = decodeMe(await (await asPerson(member, "/v1/me")).json());
		const outsiderMe = decodeMe(await (await asPerson(outsider, "/v1/me")).json());

		const teamWs = decodeWorkspace(
			await (
				await asPerson(member, "/v1/workspaces", { method: "POST", body: JSON.stringify({ name: "Exit Team" }) })
			).json(),
		);
		relay.query(
			`INSERT INTO member (workspace_id, account_id, role) VALUES ('${teamWs.id}', '${ownerMe.account.id}', 'member')`,
		);
		const machine = await registerMachine(owner, "exit-box");
		expect(
			(
				await asPerson(owner, `/v1/workspaces/${teamWs.id}/machines`, {
					method: "POST",
					body: JSON.stringify({ machineId: machine.id }),
				})
			).status,
		).toBe(200);

		// The owner leaves the workspace: the link is still theirs to remove, and nobody else's.
		relay.query(`DELETE FROM member WHERE workspace_id = '${teamWs.id}' AND account_id = '${ownerMe.account.id}'`);
		const strangerUnlink = await asPerson(outsider, `/v1/workspaces/${teamWs.id}/machines/${machine.id}`, {
			method: "DELETE",
		});
		const leftOwnerUnlink = await asPerson(owner, `/v1/workspaces/${teamWs.id}/machines/${machine.id}`, {
			method: "DELETE",
		});
		const leftOwnerUnlinkAgain = await asPerson(owner, `/v1/workspaces/${teamWs.id}/machines/${machine.id}`, {
			method: "DELETE",
		});

		// Device keys: 16 live ones per account, a bound key still refreshes at the cap, and expired
		// rows of any account are purged on the next bind.
		relay.query(`DELETE FROM devkey WHERE account_id = '${outsiderMe.account.id}'`);
		const keys = await Promise.all(Array.from({ length: 17 }, () => Effect.runPromise(Jws.generate())));
		const binds: Array<number> = [];
		for (const key of keys.slice(0, 16)) binds.push((await bindKey(outsider, key, outsiderMe.account.id)).status);
		const overCap = await bindKey(outsider, keys[16]!, outsiderMe.account.id);
		const refreshAtCap = await bindKey(outsider, keys[0]!, outsiderMe.account.id);
		const firstEndpoint = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(keys[0]!)));
		relay.query(
			`UPDATE devkey SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour') WHERE endpoint_id = '${firstEndpoint}'`,
		);
		const memberKey = await Effect.runPromise(Jws.generate());
		expect((await bindKey(member, memberKey, memberMe.account.id)).status).toBe(200);
		const expiredRows = Number(
			relay.query(`SELECT count(*) FROM devkey WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`),
		);
		const afterExpiry = await bindKey(outsider, keys[16]!, outsiderMe.account.id);

		const artifact = {
			strangerUnlink: { status: strangerUnlink.status, tag: decodeError(await strangerUnlink.json())._tag },
			leftOwnerUnlink: leftOwnerUnlink.status,
			leftOwnerUnlinkAgain: {
				status: leftOwnerUnlinkAgain.status,
				tag: decodeError(await leftOwnerUnlinkAgain.json())._tag,
			},
			remainingLinks: Number(relay.query(`SELECT count(*) FROM link WHERE machine_id = '${machine.id}'`)),
			deviceKeys: {
				firstSixteen: [...new Set(binds)],
				overCap: { status: overCap.status, tag: decodeError(await overCap.json())._tag },
				refreshAtCap: refreshAtCap.status,
				expiredRowsAfterAnotherBind: expiredRows,
				afterExpiry: afterExpiry.status,
				liveForAccount: Number(
					relay.query(
						`SELECT count(*) FROM devkey WHERE account_id = '${outsiderMe.account.id}' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
					),
				),
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/authz-exits.json");
	}, 60_000);
});
