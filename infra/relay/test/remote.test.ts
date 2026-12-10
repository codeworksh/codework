import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { liveClerkUser, newRun, publishableKey, secretKey } from "./utils.ts";

// A smoke test against a Relay someone else runs, such as the Worker under `vp run dev`: set RELAY_URL and
// that Relay's IROH_AUTH_TOKEN. It reads no rows directly and leaves nothing behind but the account it
// creates, so it is safe on a shared database. It signs in through a Clerk development instance only.
const base = process.env.RELAY_URL;
const irohToken = process.env.IROH_AUTH_TOKEN;
const run = newRun();
const decodeMe = Schema.decodeUnknownSync(Relay.Me);

let person: Awaited<ReturnType<typeof liveClerkUser>>;

const asPerson = async (path: string, init: RequestInit = {}) =>
	fetch(`${base}${path}`, {
		...init,
		headers: { authorization: `Bearer ${await person.token()}`, "content-type": "application/json" },
	});

const asMachine = async (path: string, jws: string) =>
	fetch(`${base}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jws }),
	});

const iroh = async (endpointId: string, token?: string) => {
	const res = await fetch(`${base}/v1/iroh/auth`, {
		method: "POST",
		headers: {
			"x-iroh-endpoint-id": endpointId,
			...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
		},
	});
	return res.status === 200 ? await res.json() : res.status;
};

const endpointOf = (key: Jws.PrivateKey) => Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(key)));

describe.skipIf(
	base === undefined || irohToken === undefined || secretKey === undefined || publishableKey === undefined,
)(`relay at ${base}`, () => {
	beforeAll(async () => {
		person = await liveClerkUser(`${run}-remote`);
	});

	afterAll(async () => {
		await person?.remove();
	});

	it("signs in, connects and revokes a machine, binds a device key, and admits iroh endpoints", async () => {
		const unauthenticated = (await fetch(`${base}/v1/me`)).status;
		const me = decodeMe(await (await asPerson("/v1/me")).json());

		const key = await Effect.runPromise(Jws.generate());
		const keyId = await Effect.runPromise(Jws.thumbprint(Jws.publicOf(key)));
		const machineEndpoint = await endpointOf(key);
		const machineId = randomUUID();
		const register: Relay.RegisterClaims = {
			op: "machine.register",
			iat: Date.now(),
			machine: {
				id: machineId,
				source: "generated",
				localHostName: `relay-remote-${run}`,
				givenName: null,
				os: "linux",
				arch: "arm64",
				version: "0.0.0",
				irohRelayUrl: null,
			},
		};
		const created = await asMachine(
			"/v1/machines",
			await Effect.runPromise(Jws.sign(register, key, { embed: true })),
		);
		const { userCode } = Schema.decodeUnknownSync(Relay.PairingCreated)(await created.json());
		const approved = (
			await asPerson("/v1/machines/approve", { method: "POST", body: JSON.stringify({ userCode, keyId }) })
		).status;
		const poll: Relay.PollClaims = { op: "machine.poll", iat: Date.now(), userCode };
		const polled = Schema.decodeUnknownSync(Relay.PairingStatus)(
			await (
				await asMachine("/v1/machines/poll", await Effect.runPromise(Jws.sign(poll, key, { kid: keyId })))
			).json(),
		);
		const listed = Schema.decodeUnknownSync(Schema.Array(Relay.Machine))(
			await (await asPerson("/v1/machines")).json(),
		);
		const irohMachine = await iroh(machineEndpoint, irohToken);

		const deviceKey = await Effect.runPromise(Jws.generate());
		const bind: Relay.EndpointBindClaims = { op: "endpoint.bind", sub: me.account.id, iat: Date.now() };
		const bound = (
			await asPerson("/v1/endpoints", {
				method: "POST",
				body: JSON.stringify({ jws: await Effect.runPromise(Jws.sign(bind, deviceKey, { embed: true })) }),
			})
		).status;

		const revoke: Relay.RevokeClaims = { op: "machine.revoke", iat: Date.now(), jti: randomUUID(), machineId };
		const revoked = (
			await asMachine("/v1/machines/revoke", await Effect.runPromise(Jws.sign(revoke, key, { kid: keyId })))
		).status;

		const unknown = await endpointOf(await Effect.runPromise(Jws.generate()));
		const artifact = {
			me: {
				unauthenticated,
				personalWorkspace: me.workspaces.some(Relay.isPersonalWorkspace),
			},
			machine: {
				approved,
				polled: polled.status,
				listed: listed.some((machine) => machine.id === machineId),
				revoked,
			},
			endpoints: { bound },
			iroh: {
				noToken: await iroh(unknown),
				wrongToken: await iroh(unknown, "wrong"),
				unknown: await iroh(unknown, irohToken),
				machine: irohMachine,
				revokedMachine: await iroh(machineEndpoint, irohToken),
				deviceKey: await iroh(await endpointOf(deviceKey), irohToken),
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/remote.json");
	});
});
