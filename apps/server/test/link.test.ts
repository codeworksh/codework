/* @effect-diagnostics nodeBuiltinImport:off -- tests write a local machine.json in a temp home. */
import { Jws } from "@codeworksh/schema/jws";
import type { Machine } from "@codeworksh/schema/machine";
import { Relay } from "@codeworksh/schema/relay";
import { Effect, Option, Schema, Stream } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vite-plus/test";
import { clerkUser, newRun, secretKey, startRelay } from "../../../infra/relay/test/utils.ts";
import { addMachine, app, cleanup, codework, freePort, snapshot, tempDir, waitFor, watchOf } from "./fixtures/apps.ts";

const decodeMachines = Schema.decodeUnknownSync(Schema.Array(Relay.Machine));
const decodeChallenge = Schema.decodeUnknownSync(Relay.RegistrationChallenge);

const run = newRun();
let relay: Awaited<ReturnType<typeof startRelay>>;
let user: Awaited<ReturnType<typeof clerkUser>>;

const asPerson = async (path: string, init: RequestInit = {}) =>
	fetch(`${relay.base}${path}`, {
		...init,
		headers: { authorization: `Bearer ${await user.token()}`, "content-type": "application/json" },
	});

describe.skipIf(secretKey === undefined)("registering a paired machine through Relay", () => {
	beforeAll(async () => {
		relay = await startRelay(run);
		user = await clerkUser(run);
	});

	afterAll(async () => {
		await cleanup();
		await user?.remove();
		relay?.stop();
	});

	it("registers and deregisters it, and a disconnect while Relay is down finishes once Relay is back", async () => {
		await asPerson("/v1/me");
		const appHome = tempDir("link-app");
		const machine = await codework(tempDir("link-machine"), await freePort(), { relay: relay.base });
		const desk = await app(appHome);
		const id = await addMachine(appHome, machine, desk.run);
		const status = watchOf(desk, id);

		const listed = async () =>
			decodeMachines(await (await asPerson("/v1/machines")).json()).map(({ id, keyId, online }) => ({
				id,
				keyId,
				online,
			}));
		const own = () => machine.run((rpc) => rpc["machine.info"]({})).then(({ relay }) => relay);
		// Through the app server, as the desktop app registers a paired machine: fetch a single-use
		// challenge from Relay, pass it into `machine.connect`, then approve with that same challenge.
		const machineKeyId = (await machine.fingerprint()).replace(/^SHA256:/, "");
		const register = async () => {
			const { challenge } = decodeChallenge(
				await (await asPerson("/v1/machines/challenges", { method: "POST" })).json(),
			);
			const events: Array<Machine.ConnectEvent> = [];
			const connecting = desk.background((rpc) =>
				rpc["machine.connect"]({ serverId: id, challenge }).pipe(
					Stream.runForEach((event) => Effect.sync(() => events.push(event))),
				),
			);
			const code = await waitFor(
				() => events.flatMap((event) => (event._tag === "Code" ? [event.userCode] : []))[0],
				"the connect code",
			);
			const withoutChallenge = await asPerson("/v1/machines/approve", {
				method: "POST",
				body: JSON.stringify({ userCode: code, keyId: machineKeyId }),
			});
			const approved = await asPerson("/v1/machines/approve", {
				method: "POST",
				body: JSON.stringify({ userCode: code, challenge, keyId: machineKeyId }),
			});
			await connecting.done;
			return {
				events: events.map((event) => event._tag),
				withoutChallenge: withoutChallenge.status,
				approve: approved.status,
			};
		};
		const deregister = () =>
			desk
				.run((rpc) => rpc["machine.disconnect"]({ serverId: id }))
				.then(({ revoked, status }) => ({ revoked, relay: status.relay }));
		const revokedAt = () =>
			relay.query(`SELECT coalesce(revoked_at, 'none') FROM machine WHERE id = '${machineId}'`) === "none"
				? "not revoked"
				: "revoked";

		const first = await register();
		const machineId = (await machine.run((rpc) => rpc["machine.info"]({}))).id;
		const registered = await status("the registration in the app's status", (each) => each.relay !== null);
		// The connect sends a heartbeat at once, so Relay sees it online.
		const online = await waitFor(async () => {
			const list = await listed();
			return list.some((each) => each.online) ? list : undefined;
		}, "the machine online at Relay");
		const keyId = online[0]?.keyId;
		const unlinkedUp = await deregister();
		const afterUp = await status("no registration in the app's status", (each) => each.relay === null);
		const listedAfterUp = await listed();

		const second = await register();
		await status("the second registration in the app's status", (each) => each.relay !== null);
		await relay.down();
		const unlinkedDown = await deregister();
		const leaving = await status("the registration leaving", (each) => each.relay?.leaving === true);
		const ownLeaving = await own();
		const atRelayWhileDown = revokedAt();

		await relay.up();
		// Each heartbeat, every 30 seconds, asks Relay to revoke a leaving registration until it confirms.
		const ownAfter = await waitFor(
			async () => {
				const reg = await own();
				return reg === null ? reg : undefined;
			},
			"the machine to drop the registration once Relay confirms",
			45_000,
		);

		const text = JSON.stringify({
			"first register": {
				"connect events": first.events,
				"approve without challenge": first.withoutChallenge,
				"approve status": first.approve,
				"app status": registered.relay,
				relay: online,
			},
			"disconnect with Relay up": { reply: unlinkedUp, "app status": afterUp.relay, relay: listedAfterUp },
			"second register": {
				"connect events": second.events,
				"approve without challenge": second.withoutChallenge,
				"approve status": second.approve,
			},
			"disconnect with Relay down": {
				reply: unlinkedDown,
				"app status": leaving.relay,
				"machine's own record": ownLeaving,
				"relay row": atRelayWhileDown,
			},
			"Relay back": { "machine's own record": ownAfter, relay: await listed(), "relay row": revokedAt() },
		})
			.replaceAll(relay.base, "<relay>")
			.replaceAll(machineId ?? "<none>", "<machine id>")
			.replaceAll(keyId ?? "<none>", "<key>");
		await snapshot("link", JSON.parse(text));
	}, 180_000);
});

it("skips duplicating the local machine on reconcileRelay even while the local server is stopped", async () => {
	try {
		const appHome = tempDir("reconcile-local-app");
		const cliHome = join(appHome, "cli");
		mkdirSync(cliHome, { recursive: true });
		const localKey = await Effect.runPromise(Jws.generate());
		const localKeyId = await Effect.runPromise(Jws.thumbprint(Jws.publicOf(localKey)));
		const localEndpointId = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(localKey)));
		const localMachineId = randomUUID();
		writeFileSync(
			join(cliHome, "machine.json"),
			JSON.stringify({
				id: localMachineId,
				source: "generated",
				identity: { key: localKey, keyId: localKeyId },
			}),
		);

		const remoteKey = await Effect.runPromise(Jws.generate());
		const remoteEndpointId = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(remoteKey)));
		const remoteMachineId = randomUUID();

		// Start the app server with no local `codework serve` running so `local.identity` stays NULL in app.db.
		const desk = await app(appHome);
		await desk.run((rpc) =>
			rpc["servers.reconcileRelay"]({
				accountId: randomUUID(),
				entries: [
					{
						access: "owner",
						workspaceId: randomUUID(),
						machineId: localMachineId,
						name: "Local MacBook",
						endpointId: localEndpointId,
						irohRelayUrl: null,
					},
					{
						access: "owner",
						workspaceId: randomUUID(),
						machineId: remoteMachineId,
						name: "Remote Linux",
						endpointId: remoteEndpointId,
						irohRelayUrl: null,
					},
				],
			}),
		);
		await desk.run((rpc) => rpc["servers.check"](undefined));
		const statuses = await desk.run((rpc) =>
			rpc["servers.watch"](undefined).pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
		);
		const local = statuses.find((status) => status.kind === "local");
		const remotes = statuses.filter((status) => status.kind === "remote");

		await snapshot("link.local", {
			local: {
				serverState: local?.kind === "local" ? local.server._tag : null,
				machineIdMatches: local?.kind === "local" && local.machineId === localMachineId,
			},
			remotes: remotes.map((row) => ({
				accessMode: row.accessMode,
				name: row.name,
				isLocalMachine: row.machineId === localMachineId,
				isRemoteMachine: row.machineId === remoteMachineId,
			})),
		});
	} finally {
		await cleanup();
	}
}, 60_000);
