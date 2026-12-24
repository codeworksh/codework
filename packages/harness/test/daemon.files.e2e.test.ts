import { Effect, Option } from "effect";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vite-plus/test";
import * as DaemonHost from "../src/daemon/host.ts";
import type * as Files from "../src/daemon/files.ts";
import * as Sandbox from "../src/effect/sandbox.ts";
import * as Session from "../src/effect/session.ts";
import * as SandboxController from "../src/sandbox/control.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import * as DaytonaDriver from "../src/sandboxes/daytona/index.ts";
import { PINNED, REPO, run, withWorkspace } from "./fixtures/daemon.spec.ts";
import { remoteSuite } from "./fixtures/live.ts";
import "./utils/env.ts";

const TIMEOUT = 600_000;

const callFiles = <T>(
	spaceId: string,
	method: "list" | "read" | "stat" | "find",
	input: Record<string, unknown> = {},
) =>
	Effect.flatMap(DaemonHost.Service, (host) =>
		host.call({ plugin: "files", spaceId, method, input }).pipe(
			Effect.map((data) => ({ ok: true as const, data: data as T })),
			Effect.catchTag("DaemonCallError", (error) =>
				Effect.succeed({
					ok: false as const,
					reason: error.reason,
					...(error.code === undefined ? {} : { code: error.code }),
				}),
			),
		),
	);

it(
	"lists, reads, stats, and fuzzy-finds across a host git repo (symlinks, gitignored, UTF-8 truncation, large files, FIFO, SSH paths)",
	() =>
		withWorkspace(async (workspace) => {
			const repo = path.join(workspace.root, "69th");
			execFileSync("git", ["clone", "-q", REPO, repo], { stdio: "pipe" });
			execFileSync("git", ["-C", repo, "checkout", "-q", "-B", "main", PINNED], { stdio: "pipe" });

			await fs.mkdir(path.join(repo, "empty-dir"), { recursive: true });
			await fs.mkdir(path.join(repo, "ignored-dir"), { recursive: true });
			await fs.mkdir(path.join(repo, "sub"), { recursive: true });
			await fs.writeFile(path.join(repo, ".gitignore"), ".env\nignored-dir/\n");
			await fs.writeFile(path.join(repo, ".env"), "SECRET=top-secret\n");
			await fs.writeFile(path.join(repo, "ignored-dir", "junk.txt"), "ignored\n");
			await fs.writeFile(path.join(repo, "fresh-untracked.txt"), "brand new\n");
			await fs.writeFile(path.join(repo, "sub", "nested.ts"), "export const nested = true;\n");
			const utf8Text = "héllo 🚀 wörld 日本語 café\n";
			await fs.writeFile(path.join(repo, "utf8.txt"), utf8Text);
			const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
			await fs.writeFile(path.join(repo, "sample.bin"), binBytes);
			// > 1 MiB text file to exercise hard 1 MiB text cap and offset pagination
			const bigLine = "0123456789abcdef".repeat(64) + "\n"; // 1025 bytes
			const bigContent = bigLine.repeat(1200); // ~1.23 MiB
			await fs.writeFile(path.join(repo, "large.txt"), bigContent);
			await fs.symlink("utf8.txt", path.join(repo, "link-to-utf8.txt"));
			await fs.symlink("no-such-target", path.join(repo, "dangling-link.txt"));
			execFileSync("mkfifo", [path.join(repo, "pipe.fifo")]);

			const artifact = await run(
				workspace,
				[],
				Effect.gen(function* () {
					const session = yield* Session.create({ directory: repo, hostDir: repo });
					const spaceId = (yield* session.info).spaceId;
					const host = yield* DaemonHost.Service;
					yield* host.wake(spaceId);

					const rootList = yield* callFiles<Files.ListOutput>(spaceId, "list");
					const parentList = yield* callFiles<Files.ListOutput>(spaceId, "list", { path: ".." });
					const homeList = yield* callFiles<Files.ListOutput>(spaceId, "list", { path: "~" });
					const nulErr = yield* callFiles<Files.ListOutput>(spaceId, "list", { path: "bad\0path" });

					const statFile = yield* callFiles<Files.StatOutput>(spaceId, "stat", { path: "utf8.txt" });
					const statLink = yield* callFiles<Files.StatOutput>(spaceId, "stat", { path: "link-to-utf8.txt" });
					const statDangling = yield* callFiles<Files.StatOutput>(spaceId, "stat", { path: "dangling-link.txt" });

					const readUtf8Cut = yield* callFiles<Files.ReadOutput>(spaceId, "read", {
						path: "utf8.txt",
						offset: 0,
						maxBytes: 8,
						encoding: "utf8",
					});
					const readBinAuto = yield* callFiles<Files.ReadOutput>(spaceId, "read", {
						path: "sample.bin",
						encoding: "auto",
					});
					const readBinB64 = yield* callFiles<Files.ReadOutput>(spaceId, "read", {
						path: "sample.bin",
						encoding: "base64",
					});
					const readEnv = yield* callFiles<Files.ReadOutput>(spaceId, "read", { path: ".env" });
					const readDirErr = yield* callFiles<Files.ReadOutput>(spaceId, "read", { path: "sub" });
					const readFifoErr = yield* callFiles<Files.ReadOutput>(spaceId, "read", { path: "pipe.fifo" });
					const readLargeP1 = yield* callFiles<Files.ReadOutput>(spaceId, "read", { path: "large.txt" });
					const readLargeP2 = yield* callFiles<Files.ReadOutput>(spaceId, "read", {
						path: "large.txt",
						offset: 1_048_576,
					});

					const findEmpty = yield* callFiles<Files.FindOutput>(spaceId, "find", { query: "", limit: 5 });
					const findUnder = yield* callFiles<Files.FindOutput>(spaceId, "find", {
						query: "nested",
						under: "sub",
						kind: "file",
					});
					const findIgnored = yield* callFiles<Files.FindOutput>(spaceId, "find", { query: "env" });

					// TurnEnded invalidates find index
					yield* session.main.run("printf 'after turn\\n' > sub/after-turn.ts");
					const findAfterTurn = yield* callFiles<Files.FindOutput>(spaceId, "find", {
						query: "after-turn",
						under: "sub",
					});

					expect(rootList.ok).toBe(true);
					const entries = rootList.ok ? rootList.data.entries : [];
					expect(entries.find((e) => e.name === ".env")).toEqual({ name: ".env", kind: "file", ignored: true });
					expect(entries.find((e) => e.name === "ignored-dir")).toEqual({
						name: "ignored-dir",
						kind: "directory",
						ignored: true,
					});
					expect(entries.find((e) => e.name === "empty-dir")).toEqual({ name: "empty-dir", kind: "directory" });
					expect(entries.find((e) => e.name === "fresh-untracked.txt")).toEqual({
						name: "fresh-untracked.txt",
						kind: "file",
					});
					expect(entries.find((e) => e.name === "link-to-utf8.txt")?.kind).toBe("symlink");
					expect(entries.find((e) => e.name === "dangling-link.txt")?.kind).toBe("symlink");
					expect(parentList.ok && parentList.data.entries.some((e) => e.name === "69th")).toBe(true);
					expect(homeList.ok && homeList.data.path.startsWith("/")).toBe(true);
					expect(nulErr).toEqual({ ok: false, reason: "failed", code: "invalid_path" });

					expect(statFile.ok && statFile.data.kind).toBe("file");
					expect(statLink.ok && statLink.data.kind).toBe("file");
					expect(statDangling).toEqual({ ok: false, reason: "failed", code: "not_found" });

					expect(readUtf8Cut.ok && !readUtf8Cut.data.content.includes("\uFFFD")).toBe(true);
					expect(readUtf8Cut.ok && readUtf8Cut.data.truncated).toBe(true);
					expect(readUtf8Cut.ok && utf8Text.startsWith(readUtf8Cut.data.content)).toBe(true);
					expect(readBinAuto.ok && readBinAuto.data.binary && readBinAuto.data.content === "").toBe(true);
					expect(readBinB64.ok && Buffer.from(readBinB64.data.content, "base64").equals(binBytes)).toBe(true);
					expect(readEnv.ok && readEnv.data.content).toBe("SECRET=top-secret\n");
					expect(readDirErr).toEqual({ ok: false, reason: "failed", code: "is_directory" });
					expect(readFifoErr).toEqual({ ok: false, reason: "failed", code: "not_a_file" });
					expect(
						readLargeP1.ok &&
							readLargeP1.data.truncated &&
							Buffer.byteLength(readLargeP1.data.content) === 1_048_576,
					).toBe(true);
					expect(
						readLargeP1.ok &&
							readLargeP2.ok &&
							!readLargeP2.data.truncated &&
							readLargeP1.data.content + readLargeP2.data.content === bigContent,
					).toBe(true);

					expect(findEmpty.ok && findEmpty.data.matches.length === 5).toBe(true);
					expect(findUnder.ok && findUnder.data.matches).toEqual([{ path: "nested.ts", kind: "file" }]);
					expect(findIgnored.ok && findIgnored.data.matches.some((m) => m.path === ".env")).toBe(false);
					expect(findAfterTurn.ok).toBe(true);

					return {
						rootEntries: entries.filter((e) =>
							[
								".git",
								"empty-dir",
								"ignored-dir",
								"sub",
								".env",
								"fresh-untracked.txt",
								"link-to-utf8.txt",
								"dangling-link.txt",
								"pipe.fifo",
							].includes(e.name),
						),
						utf8Cut: readUtf8Cut.ok
							? { content: readUtf8Cut.data.content, truncated: readUtf8Cut.data.truncated }
							: null,
						binAuto: readBinAuto.ok
							? { binary: readBinAuto.data.binary, content: readBinAuto.data.content }
							: null,
						largePages: {
							p1Bytes: readLargeP1.ok ? Buffer.byteLength(readLargeP1.data.content) : 0,
							p1Truncated: readLargeP1.ok ? readLargeP1.data.truncated : false,
							p2Bytes: readLargeP2.ok ? Buffer.byteLength(readLargeP2.data.content) : 0,
							p2Truncated: readLargeP2.ok ? readLargeP2.data.truncated : false,
						},
						errors: { nulErr, statDangling, readDirErr, readFifoErr },
						findUnder: findUnder.ok ? findUnder.data : null,
					};
				}),
			);

			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/files.local.json",
			);
		}),
	TIMEOUT,
);

it(
	"works on a local non-git folder and a virtual memory sandbox (tier-2 find + readdirWithFileTypes)",
	() =>
		withWorkspace(async (workspace) => {
			const plain = path.join(workspace.root, "plain-folder");
			await fs.mkdir(path.join(plain, "node_modules", "pkg"), { recursive: true });
			await fs.mkdir(path.join(plain, "app"), { recursive: true });
			await fs.writeFile(path.join(plain, "node_modules", "pkg", "index.js"), "ignored\n");
			await fs.writeFile(path.join(plain, "app", "main.ts"), "console.log('hi')\n");

			const artifact = await run(
				workspace,
				[],
				Effect.gen(function* () {
					// 1. Plain local non-git folder
					const localSession = yield* Session.create({ directory: plain, hostDir: plain });
					const localSpaceId = (yield* localSession.info).spaceId;
					const host = yield* DaemonHost.Service;
					yield* host.wake(localSpaceId);
					const localList = yield* callFiles<Files.ListOutput>(localSpaceId, "list");
					const localFind = yield* callFiles<Files.FindOutput>(localSpaceId, "find", { query: "main" });
					const localFindPruned = yield* callFiles<Files.FindOutput>(localSpaceId, "find", {
						query: "pkg",
					});

					// 2. Virtual memory sandbox (just-bash)
					const mem = yield* Sandbox.create({ driver: "memory", config: {} });
					const memSession = yield* Session.create({
						sandbox: mem,
						directory: "/",
						hostDir: workspace.root,
					});
					const memSpaceId = (yield* memSession.info).spaceId;
					yield* memSession.main.run("mkdir -p src && printf 'hello virtual\\n' > src/virt.ts");
					yield* host.wake(memSpaceId);
					const memList = yield* callFiles<Files.ListOutput>(memSpaceId, "list");
					const memRead = yield* callFiles<Files.ReadOutput>(memSpaceId, "read", {
						path: "src/virt.ts",
					});
					const memFind = yield* callFiles<Files.FindOutput>(memSpaceId, "find", { query: "virt" });

					expect(localList.ok && localList.data.entries.every((e) => e.ignored === undefined)).toBe(true);
					expect(localFind.ok && localFind.data.matches).toEqual([{ path: "app/main.ts", kind: "file" }]);
					expect(localFindPruned.ok && localFindPruned.data.matches).toEqual([]);
					expect(memList.ok && memList.data.entries.some((e) => e.name === "src" && e.kind === "directory")).toBe(
						true,
					);
					expect(memRead.ok && memRead.data.content).toBe("hello virtual\n");
					expect(memFind.ok && memFind.data.matches.some((m) => m.path === "src/virt.ts")).toBe(true);

					return {
						plainList: localList.ok ? localList.data.entries : [],
						plainFind: localFind.ok ? localFind.data.matches : [],
						memList: memList.ok ? memList.data.entries : [],
						memRead: memRead.ok ? memRead.data.content : "",
						memFind: memFind.ok ? memFind.data.matches : [],
					};
				}),
			);

			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/files.virtual.json",
			);
		}),
	TIMEOUT,
);

remoteSuite("DAYTONA_API_KEY", Boolean(process.env.DAYTONA_API_KEY?.trim()))(
	"files daemon + browseHold & daemon.wake — live daytona",
	() => {
		it(
			"browses, detects symlinks & ignored files, stays detached when stopped, and wakes cleanly via daemon.wake",
			() =>
				withWorkspace(async (workspace) => {
					const artifact = await run(
						workspace,
						[DaytonaDriver.make()],
						Effect.gen(function* () {
							const created = yield* Sandbox.create({ driver: "daytona", config: { language: "typescript" } });
							const providerResourceId = Option.getOrUndefined(created.providerResourceId);
							return yield* Effect.ensuring(
								Effect.gen(function* () {
									const host = yield* DaemonHost.Service;
									const controller = yield* SandboxController.Controller;

									const base = yield* controller.withMount(
										created.id,
										Effect.gen(function* () {
											const exe = yield* SandboxIO.Shell;
											const dir = (yield* exe.exec("pwd")).stdout.trim();
											const clone = yield* exe.exec(
												[
													`git clone -q ${REPO} 69th`,
													`git -C 69th checkout -q -B main ${PINNED}`,
													`printf '.env\\n' >> 69th/.gitignore`,
													`printf 'DAYTONA_SECRET=1\\n' > 69th/.env`,
													`ln -s README.md 69th/readme-link.md`,
													`mkdir -p 69th/empty-dir`,
													`printf 'daytona-ok\\n' > 69th/from-daytona.txt`,
												].join(" && "),
											);
											if (clone.exitCode !== 0) {
												return yield* Effect.die(`daytona setup failed: ${clone.stderr}${clone.stdout}`);
											}
											return dir;
										}),
									);

									const repoSession = yield* Session.create({
										sandbox: created,
										directory: `${base}/69th`,
										hostDir: workspace.root,
									});
									const spaceId = (yield* repoSession.info).spaceId;
									// Run once so space daemons start, then wait for handover to close and stop sandbox
									yield* repoSession.main.run("printf 'daytona-ok\\n' > from-daytona.txt");
									yield* Effect.sleep("7 seconds");
									yield* Sandbox.stop(created.id);

									// 1. Stopped sandbox: reads must return detached and NEVER wake the sandbox
									const stoppedList = yield* callFiles<Files.ListOutput>(spaceId, "list");
									const stoppedFind = yield* callFiles<Files.FindOutput>(spaceId, "find", { query: "README" });
									const providerAfterStoppedRead = (yield* controller.refresh(created.id)).status;

									// 2. Concurrent daemon.wake calls coalesce, wake Daytona, and open browseHold
									yield* Effect.all([host.wake(spaceId), host.wake(spaceId)], { concurrency: "unbounded" });
									const heldAfterWake = yield* controller.held(created.id);
									const wokenList = yield* callFiles<Files.ListOutput>(spaceId, "list");
									const wokenRead = yield* callFiles<Files.ReadOutput>(spaceId, "read", {
										path: "from-daytona.txt",
									});
									const wokenHome = yield* callFiles<Files.ListOutput>(spaceId, "list", { path: "~" });
									const wokenFind = yield* callFiles<Files.FindOutput>(spaceId, "find", { query: "daytona" });

									// 3. sandbox.stop revokes browseHold atomically -> next read returns detached -> next wake recovers!
									yield* Sandbox.stop(created.id);
									const afterStopList = yield* callFiles<Files.ListOutput>(spaceId, "list");
									yield* host.wake(spaceId);
									const recoveredRead = yield* callFiles<Files.ReadOutput>(spaceId, "read", {
										path: ".env",
									});

									expect(stoppedList).toEqual({ ok: false, reason: "detached" });
									expect(stoppedFind).toEqual({ ok: false, reason: "detached" });
									expect(providerAfterStoppedRead).toBe("offline");
									expect(heldAfterWake).toBe(true);
									expect(wokenList.ok).toBe(true);
									const entries = wokenList.ok ? wokenList.data.entries : [];
									expect(entries.find((e) => e.name === ".env")).toEqual({
										name: ".env",
										kind: "file",
										ignored: true,
									});
									expect(entries.find((e) => e.name === "empty-dir")).toEqual({
										name: "empty-dir",
										kind: "directory",
									});
									// Live check of Daytona listFiles symlink mode ("L" vs "l")!
									const linkEntry = entries.find((e) => e.name === "readme-link.md");
									expect(linkEntry?.kind).toBe("symlink");
									expect(wokenRead.ok && wokenRead.data.content).toBe("daytona-ok\n");
									expect(wokenHome.ok && wokenHome.data.path === base).toBe(true);
									expect(
										wokenFind.ok && wokenFind.data.matches.some((m) => m.path === "from-daytona.txt"),
									).toBe(true);
									expect(afterStopList).toEqual({ ok: false, reason: "detached" });
									expect(recoveredRead.ok && recoveredRead.data.content).toBe("DAYTONA_SECRET=1\n");

									return {
										stoppedList,
										stoppedFind,
										providerAfterStoppedRead,
										heldAfterWake,
										linkEntry,
										envEntry: entries.find((e) => e.name === ".env"),
										emptyDirEntry: entries.find((e) => e.name === "empty-dir"),
										wokenRead: wokenRead.ok ? wokenRead.data.content : null,
										wokenHomePath: wokenHome.ok ? wokenHome.data.path : null,
										wokenFind: wokenFind.ok ? wokenFind.data.matches : [],
										afterStopList,
										recoveredEnv: recoveredRead.ok ? recoveredRead.data.content : null,
									};
								}),
								Sandbox.stop(created.id).pipe(
									Effect.ignore,
									Effect.andThen(Sandbox.destroy(created.id)),
									Effect.catchCause((cause) =>
										Effect.logWarning(
											`Daytona sandbox ${providerResourceId ?? created.id} cleanup failed`,
											cause,
										),
									),
								),
							);
						}),
					);

					await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
						"./__artifacts__/files.daytona.json",
					);
				}),
			TIMEOUT,
		);
	},
);
