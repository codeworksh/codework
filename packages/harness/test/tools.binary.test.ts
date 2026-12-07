import { Effect } from "effect";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import * as Sandbox from "../src/sandbox/sandbox.ts";
import { SandboxInstance } from "../src/sandbox/instance.ts";
import { SandboxIO } from "../src/sandbox/io.ts";
import type { ISandboxExe } from "../src/sandbox/shell/shell.ts";
import * as Binary from "../src/tool/binary.ts";
import { tmpdir } from "./fixtures/tempdir.ts";

const TIMEOUT = 180_000;

/** The shell with `env` set, so what it finds on `PATH` and calls `$HOME` is up to the test. */
const withEnv = (shell: ISandboxExe, env: Record<string, string>): ISandboxExe => ({
	...shell,
	exec: (command, options) => shell.exec(command, { ...options, env: { ...options?.env, ...env } }),
});

/**
 * Where the tools find rg and fd: the sandbox's own `PATH` first, else a pinned,
 * checksummed download kept in a versioned folder under `<home>/bin`, never at its
 * top level, which the install script puts on the user's `PATH`. A remote sandbox
 * gets the same layout under its own `$HOME/.codework/bin`, played here by the
 * host with `HOME` moved. Each probe gets a fresh sandbox id, so no remembered
 * result carries over.
 */
describe("search binaries on the host", () => {
	it(
		"download pinned copies out of PATH's reach and prefer the host's own",
		async () => {
			await using temp = await tmpdir();
			const root = await fs.realpath(temp.path);
			const bin = `${root}/home/bin`;
			const fake = `${root}/fake`;
			await fs.mkdir(fake, { recursive: true });
			await fs.writeFile(`${fake}/rg`, "#!/bin/sh\necho 'ripgrep 0.0.0-host'\n", { mode: 0o755 });

			const result = await Effect.gen(function* () {
				const shell = yield* SandboxIO.Shell;
				const files = yield* SandboxIO.FileSystem;
				const current = yield* SandboxIO.Current;
				const ensure = (name: Binary.Name, env: Record<string, string>, kind = current.kind) =>
					Binary.ensure(
						name,
						{ ...current, kind, id: SandboxInstance.ID.make(randomUUID()) },
						withEnv(shell, env),
						files,
					).pipe(
						Effect.map((resolved) =>
							resolved._tag === "Available" ? resolved.command.replace(root, "<root>") : resolved.message,
						),
					);
				const version = (command: string) =>
					shell
						.exec(`${command.replace("<root>", root)} --version`)
						.pipe(Effect.map((r) => r.stdout.split("\n")[0]));

				const bare = { PATH: "/usr/bin:/bin" };
				// Nothing on PATH: both are downloaded.
				const downloaded = { rg: yield* ensure("rg", bare), fd: yield* ensure("fd", bare) };
				// Installed again from a fresh probe: the copy on disk is reused.
				const reused = yield* ensure("rg", bare);
				// The host has its own rg: it wins over the installed copy.
				const host = yield* ensure("rg", { PATH: `${fake}:/usr/bin:/bin` });
				// A remote sandbox keeps its copy under its own home, not the host's bin.
				const remote = yield* ensure("rg", { ...bare, HOME: `${root}/remote` }, "remote");
				return {
					downloaded,
					versions: { rg: yield* version(downloaded.rg), fd: yield* version(downloaded.fd) },
					reused,
					host,
					remote,
					bin: (yield* Effect.promise(() => fs.readdir(bin))).sort(),
				};
			}).pipe(
				Effect.provide(Sandbox.services(Sandbox.EnvNodeJSDefault.layer(), SandboxIO.host(root))),
				Effect.provideService(Binary.HostBin, bin),
				Effect.runPromise,
			);

			await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/tools.binary.json",
			);
			expect(result.downloaded).toEqual({
				rg: "<root>/home/bin/ripgrep/16.0.0/rg",
				fd: "<root>/home/bin/fd/10.5.2/fd",
			});
			expect(result.reused).toBe(result.downloaded.rg);
			expect(result.host).toBe("rg");
			expect(result.remote).toBe("<root>/remote/.codework/bin/ripgrep/16.0.0/rg");
			expect(result.bin).toEqual(["fd", "ripgrep"]);
		},
		TIMEOUT,
	);
});
