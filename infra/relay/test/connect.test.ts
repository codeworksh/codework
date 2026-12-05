/* @effect-diagnostics nodeBuiltinImport:off -- the suite spawns the real codework CLI and server. */
import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { Effect, Schema } from "effect";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { clerkUser, newRun, secretKey, startRelay, waitForLine } from "./utils.ts";

const run = newRun();
const cli = fileURLToPath(new URL("../../../packages/codework/src/index.ts", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "codework-connect-"));
const decodeMe = Schema.decodeUnknownSync(Relay.Me);
const decodeWorkspace = Schema.decodeUnknownSync(Relay.Workspace);
const decodeMachines = Schema.decodeUnknownSync(Schema.Array(Relay.Machine));
const decodeApproved = Schema.decodeUnknownSync(
	Schema.Struct({ machine: Relay.MachineInfo, replaces: Schema.Boolean }),
);
const decodeError = Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String, message: Schema.String }));

let relay: Awaited<ReturnType<typeof startRelay>>;
let user: Awaited<ReturnType<typeof clerkUser>>;
let other: Awaited<ReturnType<typeof clerkUser>>;
const children: Array<ChildProcess> = [];

/**
 * `stderr` pipes it for {@link finished} to read; a long-running server leaves it inherited. `relayUrl`
 * points the CLI's new connects at another relay, and `home` runs it in another home.
 */
const codework = (
	args: ReadonlyArray<string>,
	options: { readonly stderr?: boolean; readonly relayUrl?: string; readonly home?: string } = {},
) => {
	const child = spawn(process.execPath, ["--conditions=development", cli, ...args, "--home", options.home ?? home], {
		env: { ...process.env, CODEWORK_RELAY_URL: options.relayUrl ?? relay.base },
		stdio: ["ignore", "pipe", options.stderr === true ? "pipe" : "inherit"],
	});
	children.push(child);
	return child;
};

const finished = (child: ChildProcess) =>
	new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
		let out = "";
		let err = "";
		child.stdout!.on("data", (chunk) => (out += chunk));
		child.stderr?.on("data", (chunk) => (err += chunk));
		child.once("exit", (code) => resolve({ code, out, err }));
	});

const asPerson = async (path: string, init: RequestInit = {}, who: Awaited<ReturnType<typeof clerkUser>> = user) =>
	fetch(`${relay.base}${path}`, {
		...init,
		headers: { authorization: `Bearer ${await who.token()}`, "content-type": "application/json" },
	});

const ownedMachines = async (who: Awaited<ReturnType<typeof clerkUser>> = user) =>
	decodeMachines(await (await asPerson("/v1/machines", {}, who)).json());

const workspaceMachines = async (workspaceId: string, who: Awaited<ReturnType<typeof clerkUser>> = user) =>
	decodeMachines(await (await asPerson(`/v1/workspaces/${workspaceId}/machines`, {}, who)).json());

const until = async <A>(probe: () => Promise<A | undefined>, timeout = 20_000): Promise<A> => {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const value = await probe();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error("timed out");
};

const machineFile = (dir = home) => JSON.parse(readFileSync(join(dir, "machine.json"), "utf8"));

describe.skipIf(secretKey === undefined)("codework machine register", () => {
	beforeAll(async () => {
		relay = await startRelay(run);
		user = await clerkUser(`${run}-a`);
		other = await clerkUser(`${run}-b`);
	});

	afterAll(async () => {
		for (const child of children) child.kill("SIGKILL");
		await user?.remove();
		await other?.remove();
		relay?.stop();
		rmSync(home, { recursive: true, force: true });
	});

	it("registers under a UUID, heartbeats, links to a shared workspace, and deregisters deleting links", async () => {
		const me = decodeMe(await (await asPerson("/v1/me")).json());
		const created = await asPerson("/v1/workspaces", { method: "POST", body: JSON.stringify({ name: "Team" }) });
		const team = decodeWorkspace(await created.json());
		const chosenId = randomUUID();

		// Non-UUID --machine-id is refused before any network request.
		const badId = await finished(codework(["machine", "register", "--machine-id", "not-a-uuid"], { stderr: true }));
		expect(badId.code).toBe(1);

		// Connect: the CLI registers its identity key under chosenId and shows a code; owner approves it.
		const connect = codework(["machine", "register", "--machine-id", chosenId]);
		const connectDone = finished(connect);
		const code = await waitForLine(connect, (line) => /code ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]);
		const approve = await asPerson("/v1/machines/approve", {
			method: "POST",
			body: JSON.stringify({ userCode: code }),
		});
		const approved = decodeApproved(await approve.json());
		const connected = await connectDone;
		const reused = await asPerson("/v1/machines/approve", {
			method: "POST",
			body: JSON.stringify({ userCode: code }),
		});

		const file = machineFile();
		const expectedEndpoint = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(file.identity.key)));
		const beforeServe = await ownedMachines();

		// Serve: its first single-request heartbeat marks the machine online.
		const serve = codework(["serve", "--port", "0"]);
		const online = await until(async () => (await ownedMachines()).find((machine) => machine.online));
		serve.kill("SIGTERM");

		// A forged heartbeat (wrong signature for this kid) is refused.
		const forged = await fetch(`${relay.base}/v1/machines/heartbeat`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jws: `${btoa(JSON.stringify({ alg: "EdDSA", kid: file.identity.keyId })).replace(/=+$/, "")}.e30.AAAA`,
			}),
		});

		// Link the registered machine to the shared workspace.
		const linkRes = await asPerson(`/v1/workspaces/${team.id}/machines`, {
			method: "POST",
			body: JSON.stringify({ machineId: chosenId }),
		});
		expect(linkRes.status).toBe(200);
		const linkedList = await workspaceMachines(team.id);

		// Unregister: Relay sets revoked_at AND deletes link rows; machine.json drops relay.
		const disconnected = await finished(codework(["machine", "unregister"]));
		const afterDisconnectOwned = await ownedMachines();
		const afterDisconnectLinked = await workspaceMachines(team.id);

		const artifact = {
			badId: { exitCode: badId.code, error: badId.err.trim() },
			connect: {
				exitCode: connected.code,
				output: connected.out.replace(code, "<code>").replaceAll(chosenId, "<machine>").replaceAll(home, "<home>"),
				approveStatus: approve.status,
				approved: {
					idIsChosen: approved.machine.id === chosenId,
					source: approved.machine.source,
					replaces: approved.replaces,
				},
				reusedCode: { status: reused.status, tag: decodeError(await reused.json())._tag },
			},
			machineFile: {
				idIsChosen: file.id === chosenId,
				source: file.source,
				mode: (statSync(join(home, "machine.json")).mode & 0o777).toString(8),
				hasWorkspacesField: "workspaces" in file,
				relayUrlMatches: file.relay?.url === relay.base,
				identityKty: file.identity.key.kty,
				identityCrv: file.identity.key.crv,
			},
			ownedBeforeServe: beforeServe.map((machine) => ({
				idIsChosen: machine.id === chosenId,
				online: machine.online,
				accountIsOwner: machine.accountId === me.account.id,
				keyIsIdentityKey: machine.keyId === file.identity.keyId,
				endpointMatches: machine.endpointId === expectedEndpoint,
			})),
			online: { idIsChosen: online.id === chosenId, online: online.online, version: online.version.length > 0 },
			forgedHeartbeat: { status: forged.status, tag: decodeError(await forged.json())._tag },
			linkedCount: linkedList.length,
			disconnect: {
				exitCode: disconnected.code,
				output: disconnected.out,
				machineFileHasRelay: machineFile().relay !== undefined,
				ownedAfter: afterDisconnectOwned.length,
				linkedAfter: afterDisconnectLinked.length,
				revokedRows: Number(relay.query("SELECT count(*) FROM machine WHERE revoked_at IS NOT NULL")),
				linkRows: Number(relay.query("SELECT count(*) FROM link")),
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/connect.json");
	});

	it("accepts a code typed without its dash, handles owner removal, and drops stale registration on heartbeat", async () => {
		// Connect with code typed lowercase, no dash.
		const connect = codework(["machine", "register"]);
		const connectDone = finished(connect);
		const code = await waitForLine(connect, (line) => /code ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]);
		const approve = await asPerson("/v1/machines/approve", {
			method: "POST",
			body: JSON.stringify({ userCode: code.replace("-", "").toLowerCase() }),
		});
		const connected = await connectDone;
		const machineId = machineFile().id as string;

		// Non-owner cannot remove the machine.
		const nonOwnerRemove = await asPerson(`/v1/machines/${machineId}`, { method: "DELETE" }, other);
		expect(nonOwnerRemove.status).toBe(403);

		// Owner removes it while its server is down; the machine forgets relay on its next heartbeat.
		const remove = await asPerson(`/v1/machines/${machineId}`, { method: "DELETE" });
		const afterRemove = await ownedMachines();
		const serve = codework(["serve", "--port", "0"]);
		const forgotten = await until(async () => (machineFile().relay === undefined ? true : undefined));
		serve.kill("SIGTERM");
		const removedAgain = await asPerson(`/v1/machines/${machineId}`, { method: "DELETE" });
		const badParam = await asPerson("/v1/workspaces/typo/machines");

		const artifact = {
			typedCode: {
				status: approve.status,
				exitCode: connected.code,
				output: connected.out.replace(code, "<code>").replaceAll(machineId, "<machine>").replaceAll(home, "<home>"),
			},
			remove: {
				nonOwnerStatus: nonOwnerRemove.status,
				status: remove.status,
				ownedAfter: afterRemove.length,
				machineFileForgot: forgotten,
				again: { status: removedAgain.status, tag: decodeError(await removedAgain.json())._tag },
			},
			badParam: { status: badParam.status },
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/manage.json");
	});

	it("never activates an abandoned connect, and lets one of two competing connects win", async () => {
		const approve = (userCode: string) =>
			asPerson("/v1/machines/approve", {
				method: "POST",
				body: JSON.stringify({ userCode }),
			});
		const started = async () => {
			const child = codework(["machine", "register"], { stderr: true });
			const done = finished(child);
			const code = await waitForLine(child, (line) => /code ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]);
			return { child, done, code };
		};

		// A connect killed while pending, approved anyway: nobody polls it so it never activates.
		const abandoned = await started();
		abandoned.child.kill("SIGKILL");
		const raceApprove = await approve(abandoned.code);
		const kept = await started();
		await approve(kept.code);
		const keptDone = await kept.done;
		const serve = codework(["serve", "--port", "0"]);
		const online = await until(async () => (await ownedMachines()).find((machine) => machine.online));
		serve.kill("SIGTERM");

		// Two live connects for one machine, both approved: the first to poll wins, the other is superseded.
		const [first, second] = await Promise.all([started(), started()]);
		await Promise.all([approve(first.code), approve(second.code)]);
		const outcomes = (await Promise.all([first.done, second.done]))
			.map((result) => ({ exitCode: result.code, error: result.err.trim() }))
			.sort((a, b) => (a.exitCode ?? 0) - (b.exitCode ?? 0));

		const artifact = {
			kept: { exitCode: keptDone.code },
			raceApprove: { status: raceApprove.status },
			afterRace: {
				online: online.online,
				relayKeyIsLocalKey: online.keyId === machineFile().identity.keyId,
				machineHasRelay: machineFile().relay !== undefined,
			},
			competing: outcomes,
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/abandon.json");
	}, 90_000);

	it("keeps its registered Relay URL when CODEWORK_RELAY_URL points elsewhere", async () => {
		const otherRelay = await startRelay(`${run}b`);
		try {
			const seen = () => relay.query(`SELECT coalesce(max(last_seen_at), '') FROM machine`);
			const seenBefore = seen();
			const serve = codework(["serve", "--port", "0"], { relayUrl: otherRelay.base });
			const beat = await until(async () => (seen() > seenBefore ? true : undefined));
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			serve.kill("SIGTERM");
			const artifact = {
				heartbeatReachedItsRelay: beat,
				machineStillRegistered: machineFile().relay?.url === relay.base,
				machinesOnOtherRelay: Number(otherRelay.query("SELECT count(*) FROM machine")),
			};
			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/relays.json");
		} finally {
			otherRelay.stop();
		}
	});

	it("marks relay leaving when a committed revoke loses its reply, until Relay confirms", async () => {
		let revokeStatus: number | undefined;
		let dropping = true;
		const gateway = createServer((incoming, outgoing) => {
			const upstream = request(
				new URL(incoming.url ?? "/", relay.base),
				{
					method: incoming.method,
					headers: incoming.headers,
				},
				(response) => {
					if (incoming.url === "/v1/machines/revoke" && dropping) {
						revokeStatus = response.statusCode;
						response.resume();
						return;
					}
					outgoing.writeHead(response.statusCode ?? 502, response.headers);
					response.pipe(outgoing);
				},
			);
			upstream.on("error", () => outgoing.destroy());
			incoming.pipe(upstream);
		});
		await new Promise<void>((ready) => gateway.listen(0, "127.0.0.1", ready));
		try {
			const connect = codework(["machine", "register"], {
				relayUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
			});
			const done = finished(connect);
			const userCode = await waitForLine(connect, (line) => /code ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]);
			expect(
				(
					await asPerson("/v1/machines/approve", {
						method: "POST",
						body: JSON.stringify({ userCode }),
					})
				).status,
			).toBe(200);
			expect((await done).code).toBe(0);

			const lost = await finished(codework(["machine", "unregister"]));
			const kept = machineFile().relay;
			const relayMachineGone = (await ownedMachines()).length === 0;

			// Once the network recovers, unregister (or serve's heartbeat) gets MachineRevoked and clears relay.
			dropping = false;
			const retried = await finished(codework(["machine", "unregister"]));
			const artifact = {
				revokeStatus,
				lostReply: {
					exitCode: lost.code,
					output: lost.out,
					localLeaving: kept?.leaving === true,
					relayMachineGone,
				},
				retry: {
					exitCode: retried.code,
					output: retried.out,
					localRelayCleared: machineFile().relay === undefined,
				},
			};
			expect(artifact.lostReply.localLeaving).toBe(true);
			expect(artifact.retry.localRelayCleared).toBe(true);
			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/disconnect.json",
			);
		} finally {
			gateway.close();
			gateway.closeAllConnections();
		}
	}, 30_000);

	it("reclaims a rebuilt machine id with owner-only approval, keeps links, revokes old key, and refuses a known key under another id", async () => {
		const originalHome = mkdtempSync(join(tmpdir(), "codework-orig-"));
		const rebuiltHome = mkdtempSync(join(tmpdir(), "codework-rebuilt-"));
		try {
			const team = decodeWorkspace(
				await (
					await asPerson("/v1/workspaces", { method: "POST", body: JSON.stringify({ name: "Rebuild Team" }) })
				).json(),
			);

			// 1. Fresh home generates UUID + identity key on serve, registers, and links to team workspace.
			const serve = codework(["serve", "--port", "0"], { home: originalHome });
			await until(async () => (existsSync(join(originalHome, "machine.json")) ? true : undefined));
			serve.kill("SIGTERM");
			const started = machineFile(originalHome);

			const c1 = codework(["machine", "register"], { home: originalHome });
			const d1 = finished(c1);
			const code1 = await waitForLine(c1, (line) => /code ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]);
			expect(
				(await asPerson("/v1/machines/approve", { method: "POST", body: JSON.stringify({ userCode: code1 }) }))
					.status,
			).toBe(200);
			expect((await d1).code).toBe(0);
			expect(
				(
					await asPerson(`/v1/workspaces/${team.id}/machines`, {
						method: "POST",
						body: JSON.stringify({ machineId: started.id }),
					})
				).status,
			).toBe(200);

			// 2. A known identity key trying to register under a different machine id is refused.
			const otherId = randomUUID();
			const hijackClaims: Relay.RegisterClaims = {
				op: "machine.register",
				iat: Date.now(),
				machine: {
					id: otherId,
					source: "flag",
					localHostName: "hijack",
					givenName: null,
					os: "linux",
					arch: "arm64",
					version: "0.0.0",
					irohRelayUrl: null,
				},
			};
			const knownKeyDiffId = await fetch(`${relay.base}/v1/machines`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jws: await Effect.runPromise(Jws.sign(hijackClaims, started.identity.key, { embed: true })),
				}),
			});

			// 3. Rebuilt home (fresh identity key) reclaims the original UUID with --machine-id.
			const c2 = codework(["machine", "register", "--machine-id", started.id], { home: rebuiltHome });
			const d2 = finished(c2);
			const code2 = await waitForLine(c2, (line) => /code ([A-Z]{4}-[A-Z]{4})/.exec(line)?.[1]);

			// Non-owner approval is refused with 403 Forbidden.
			const nonOwnerApprove = await asPerson(
				"/v1/machines/approve",
				{ method: "POST", body: JSON.stringify({ userCode: code2 }) },
				other,
			);
			// Owner approval succeeds with replaces: true and swaps the identity key, preserving links.
			const ownerApprove = await asPerson("/v1/machines/approve", {
				method: "POST",
				body: JSON.stringify({ userCode: code2 }),
			});
			const ownerApproved = decodeApproved(await ownerApprove.json());
			const reclaimed = await d2;
			const rebuilt = machineFile(rebuiltHome);

			// Old key gets MachineRevoked on heartbeat and check.
			const oldBeat = await fetch(`${relay.base}/v1/machines/heartbeat`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jws: await Effect.runPromise(
						Jws.sign(
							{
								op: "machine.heartbeat",
								iat: Date.now(),
								machine: {
									id: started.id,
									source: "generated",
									localHostName: "old",
									givenName: null,
									os: "linux",
									arch: "arm64",
									version: "0.0.0",
									irohRelayUrl: null,
								},
							} satisfies Relay.HeartbeatClaims,
							started.identity.key,
							{ kid: started.identity.keyId },
						),
					),
				}),
			});

			// Links stayed intact under the new endpointId.
			const teamMachines = await workspaceMachines(team.id);
			const rebuiltEndpoint = await Effect.runPromise(Jws.irohEndpointId(Jws.publicOf(rebuilt.identity.key)));

			// Once registered, --machine-id cannot change the home's id locally.
			const changeAfter = await finished(
				codework(["machine", "register", "--machine-id", randomUUID()], { home: rebuiltHome, stderr: true }),
			);

			const artifact = {
				startup: {
					source: started.source,
					idIsUuid: /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(started.id),
					hasIdentity: started.identity?.keyId !== undefined,
					hasRelay: started.relay !== undefined,
					mode: (statSync(join(originalHome, "machine.json")).mode & 0o777).toString(8),
				},
				knownKeyDifferentId: {
					status: knownKeyDiffId.status,
					tag: decodeError(await knownKeyDiffId.json())._tag,
				},
				reclaim: {
					nonOwnerStatus: nonOwnerApprove.status,
					nonOwnerTag: decodeError(await nonOwnerApprove.json())._tag,
					ownerStatus: ownerApprove.status,
					replaces: ownerApproved.replaces,
					exitCode: reclaimed.code,
					idPreserved: rebuilt.id === started.id,
					keySwapped: rebuilt.identity.keyId !== started.identity.keyId,
					linkPreserved: teamMachines.length === 1 && teamMachines[0]!.id === started.id,
					linkEndpointUpdated: teamMachines[0]?.endpointId === rebuiltEndpoint,
					oldKeyHeartbeat: { status: oldBeat.status, tag: decodeError(await oldBeat.json())._tag },
				},
				changeAfterRegister: {
					exitCode: changeAfter.code,
					refused: (changeAfter.err + changeAfter.out).includes("its id can't change"),
				},
			};
			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/rebuilt.json");
		} finally {
			rmSync(originalHome, { recursive: true, force: true });
			rmSync(rebuiltHome, { recursive: true, force: true });
		}
	}, 60_000);
});
