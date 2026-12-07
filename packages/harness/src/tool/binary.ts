import { Context, Deferred, Duration, Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient, type HttpClientResponse } from "effect/http";
import type { SandboxFileSystem } from "../sandbox/fs/filesystem.ts";
import type { SandboxIO } from "../sandbox/io.ts";
import { type ISandboxExe, quote, quoteArgv } from "../sandbox/shell/shell.ts";
import { posix } from "../util/posix.ts";

/**
 * The search binaries a tool runs inside the mounted sandbox, found or installed
 * on first use. A sandbox is an environment we do not control: what it has, it
 * has. When a binary is missing and cannot be installed, the tool tells the model
 * so instead of falling back to another engine.
 *
 * - `virtual` mounts run just-bash, whose `rg` is built in and which has no `fd`.
 *   Nothing is probed there: just-bash's `which` answers for commands it lacks.
 * - `local` and `remote` mounts are probed once per sandbox: the sandbox's own
 *   `PATH` first, then a copy installed earlier. A missing binary is downloaded on
 *   the host at its pinned version, checked against its pinned SHA-256, and
 *   installed in a folder of its own that no `PATH` lists: on the host (`local`)
 *   under {@link HostBin} as `<bin>/<folder>/<version>/<name>`; in a `remote`
 *   sandbox under its own cache, `${XDG_CACHE_HOME:-$HOME/.cache}/codework/bin`,
 *   which has nothing to do with the host's home. A remote needs no network of
 *   its own.
 *
 * `<home>/bin` is on the user's `PATH` when the install script put `codework`
 * there, so nothing is ever written at its top level: a downloaded `rg` would
 * shadow the user's own in their shell.
 *
 * Only an available binary is remembered, for the life of the process: the probe
 * is one command, and a remembered "missing" would go stale the moment it is
 * installed.
 */

export type Name = "rg" | "fd";

/** `<home>/bin` on the host, under which binaries for `local` mounts are installed. */
export class HostBin extends Context.Service<HostBin, string>()("@codeworksh/harness/tool/binary/HostBin") {}

export type Resolved =
	| { readonly _tag: "Available"; readonly command: string }
	| { readonly _tag: "Unavailable"; readonly message: string };

type Platform = `${"darwin" | "linux"}-${"x86_64" | "aarch64"}`;

interface Spec {
	readonly label: string;
	readonly repo: string;
	/** The folder under the bin directory that holds one folder per version. */
	readonly folder: string;
	readonly version: string;
	readonly tag: string;
	/** Names tried on `PATH`, before the installed copy. */
	readonly commands: ReadonlyArray<string>;
	readonly asset: (platform: Platform) => string;
	/** The SHA-256 of each platform's release archive, as GitHub reports the asset's digest. */
	readonly sha256: Record<Platform, string>;
}

const target = (platform: Platform) => {
	const [os, arch] = platform.split("-");
	return `${arch}-${os === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`;
};

const specs: Record<Name, Spec> = {
	rg: {
		label: "ripgrep (rg)",
		repo: "BurntSushi/ripgrep",
		folder: "ripgrep",
		version: "16.0.0",
		tag: "16.0.0",
		commands: ["rg"],
		asset: (platform) => `ripgrep-16.0.0-${target(platform)}.tar.gz`,
		sha256: {
			"darwin-aarch64": "5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1",
			"darwin-x86_64": "aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa",
			"linux-aarch64": "374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110",
			"linux-x86_64": "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0",
		},
	},
	fd: {
		label: "fd",
		repo: "sharkdp/fd",
		folder: "fd",
		version: "10.5.2",
		tag: "v10.5.2",
		commands: ["fd", "fdfind"],
		asset: (platform) => `fd-v10.5.2-${target(platform)}.tar.gz`,
		sha256: {
			"darwin-aarch64": "81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162",
			"darwin-x86_64": "0f02e6000a8c896cd254cf4dccc7da1e604e77a32c6783609eed5e4cb07785e3",
			"linux-aarch64": "63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a",
			"linux-x86_64": "7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694",
		},
	},
};

const DOWNLOAD_TIMEOUT = Duration.seconds(120);

/** Why a missing binary could not be installed; the model reads the message. */
class InstallError extends Schema.TaggedError<InstallError>()("InstallError", { message: Schema.String }) {}

const installError = (message: string) => new InstallError({ message });

const available = new Map<string, Deferred.Deferred<Resolved>>();
const keyOf = (sandbox: SandboxIO.Identity, name: Name) => `${sandbox.id}\0${name}`;

const run = (shell: ISandboxExe, command: string) =>
	shell.exec(command).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "", exitCode: 127 })));

const works = (shell: ISandboxExe, command: string) =>
	Effect.map(run(shell, `${quote(command)} --version`), (result) => result.exitCode === 0);

/** A GET whose `read` of the response, body included, finishes within `timeout`. */
const get = <A>(
	url: string,
	timeout: Duration.Input,
	read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, unknown>,
) =>
	HttpClient.get(url).pipe(
		Effect.flatMap(read),
		Effect.timeout(timeout),
		Effect.mapError((cause) =>
			Schema.is(InstallError)(cause)
				? cause
				: installError(`${url}: ${cause instanceof Error ? cause.message : String(cause)}`),
		),
		Effect.provide(FetchHttpClient.layer),
	);

const sha256 = (bytes: Uint8Array<ArrayBuffer>) =>
	Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
		Effect.map((digest) => Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")),
	);

const platformOf = (shell: ISandboxExe) =>
	Effect.gen(function* () {
		const [os, arch] = (yield* run(shell, "uname -sm")).stdout.trim().toLowerCase().split(/\s+/);
		const mappedOs = os === "darwin" || os === "linux" ? os : undefined;
		const mappedArch =
			arch === "x86_64" || arch === "amd64"
				? "x86_64"
				: arch === "aarch64" || arch === "arm64"
					? "aarch64"
					: undefined;
		if (mappedOs === undefined || mappedArch === undefined)
			return yield* installError(`Unsupported platform: ${os ?? "unknown"}/${arch ?? "unknown"}`);
		return `${mappedOs}-${mappedArch}` satisfies Platform;
	});

/** Unpacks with the sandbox's own `tar`; the archive layout varies by release. */
const unpack = [
	"set -e",
	'dir=$1; archive=$2; name=$3; tmp="$dir/.extract-$name-$$"',
	'trap \'rm -rf "$tmp" "$archive"\' EXIT',
	'mkdir -p "$tmp"',
	'tar -xzf "$archive" -C "$tmp"',
	'found=$(find "$tmp" -type f -name "$name" | head -n 1)',
	'[ -n "$found" ] || { echo "binary $name not found in archive" >&2; exit 1; }',
	'mv "$found" "$dir/$name"',
	'chmod 755 "$dir/$name"',
].join("\n");

const install = (name: Name, shell: ISandboxExe, fs: SandboxFileSystem.Interface, dir: string) =>
	Effect.gen(function* () {
		const spec = specs[name];
		const platform = yield* platformOf(shell);
		const asset = spec.asset(platform);
		const url = `https://github.com/${spec.repo}/releases/download/${spec.tag}/${asset}`;
		const bytes = new Uint8Array(
			yield* get(url, DOWNLOAD_TIMEOUT, (response) =>
				response.status === 200
					? response.arrayBuffer
					: Effect.fail(installError(`Download failed with HTTP ${response.status}: ${url}`)),
			),
		);
		const digest = yield* sha256(bytes);
		if (digest !== spec.sha256[platform])
			return yield* installError(`Checksum mismatch for ${asset}: expected ${spec.sha256[platform]}, got ${digest}`);
		const created = yield* run(shell, `mkdir -p ${quote(dir)}`);
		if (created.exitCode !== 0) return yield* installError(`Cannot create ${dir}: ${created.stderr.trim()}`);
		const archive = posix.join(dir, `.${asset}`);
		yield* fs
			.writeFile(archive, bytes)
			.pipe(
				Effect.mapError((error) =>
					installError(
						`Cannot write ${archive}: ${error.cause instanceof Error ? error.cause.message : error.message}`,
					),
				),
			);
		const result = yield* run(shell, `sh -c ${quote(unpack)} _ ${quoteArgv([dir, archive, name])}`);
		if (result.exitCode !== 0)
			return yield* installError(`Failed to unpack ${asset}: ${(result.stderr || result.stdout).trim()}`);
		return posix.join(dir, name);
	});

/**
 * Where `kind` keeps `name` at its pinned version. A remote has no CodeWork home,
 * so its copy goes in the sandbox's own cache.
 */
const binDir = (name: Name, sandbox: SandboxIO.Identity, shell: ISandboxExe) =>
	Effect.gen(function* () {
		const { folder, version } = specs[name];
		if (sandbox.kind === "local") return posix.join(yield* HostBin, folder, version);
		const cache = (yield* run(shell, 'printf %s "${XDG_CACHE_HOME:-${HOME:+$HOME/.cache}}"')).stdout.trim();
		return posix.join(cache || "/tmp", "codework", "bin", folder, version);
	});

const resolve = (name: Name, sandbox: SandboxIO.Identity, shell: ISandboxExe, fs: SandboxFileSystem.Interface) =>
	Effect.gen(function* () {
		const dir = yield* binDir(name, sandbox, shell);
		for (const command of [...specs[name].commands, posix.join(dir, name)]) {
			if (yield* works(shell, command)) return { _tag: "Available", command } as const;
		}
		const installed = yield* install(name, shell, fs, dir).pipe(Effect.result);
		if (installed._tag === "Success" && (yield* works(shell, installed.success)))
			return { _tag: "Available", command: installed.success } as const;
		const reason = installed._tag === "Failure" ? `: ${installed.failure.message}` : "";
		return {
			_tag: "Unavailable",
			message: `${specs[name].label} is not available in this sandbox and could not be installed${reason}`,
		} as const;
	});

const virtual = (name: Name): Resolved =>
	name === "rg"
		? { _tag: "Available", command: "rg" }
		: { _tag: "Unavailable", message: `${specs[name].label} is not available in this sandbox` };

/**
 * The shared probe for `name` in this sandbox, started when none is remembered.
 * It runs detached, so cancelling the call that started it cannot cancel it for
 * the others waiting on it; an unavailable result is not remembered, so the next
 * call tries again.
 */
const probe = (name: Name, sandbox: SandboxIO.Identity, shell: ISandboxExe, fs: SandboxFileSystem.Interface) =>
	Effect.gen(function* () {
		const key = keyOf(sandbox, name);
		const existing = available.get(key);
		if (existing !== undefined) return existing;
		const deferred = Deferred.makeUnsafe<Resolved>();
		available.set(key, deferred);
		yield* resolve(name, sandbox, shell, fs).pipe(
			Effect.onExit((exit) =>
				Effect.sync(() => {
					if ((exit._tag === "Failure" || exit.value._tag === "Unavailable") && available.get(key) === deferred)
						available.delete(key);
				}),
			),
			Effect.onExit((exit) => Deferred.done(deferred, exit)),
			Effect.forkDetach,
		);
		return deferred;
	});

/** The command to run `name` with in this sandbox. */
export const ensure = (
	name: Name,
	sandbox: SandboxIO.Identity,
	shell: ISandboxExe,
	fs: SandboxFileSystem.Interface,
): Effect.Effect<Resolved, never, HostBin> =>
	sandbox.kind === "virtual"
		? Effect.succeed(virtual(name))
		: Effect.flatMap(probe(name, sandbox, shell, fs), Deferred.await);

export interface Unavailable {
	readonly _tag: "Unavailable";
	readonly message: string;
}

/**
 * Run `use` with the command for `name`. When the run reports the binary gone
 * (`exitCode` 127, e.g. a sandbox reset to a fresh image), the remembered probe is
 * dropped and the run is tried once more with a fresh one. Only the probe that
 * gave the stale command is dropped, so concurrent retries share one new probe.
 */
export const withCommand = <A extends { readonly exitCode: number }, E, R>(
	name: Name,
	sandbox: SandboxIO.Identity,
	shell: ISandboxExe,
	fs: SandboxFileSystem.Interface,
	use: (command: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A | Unavailable, E, R | HostBin> =>
	Effect.gen(function* () {
		if (sandbox.kind === "virtual") {
			const resolved = virtual(name);
			return resolved._tag === "Unavailable" ? resolved : yield* use(resolved.command);
		}
		for (let attempt = 0; ; attempt++) {
			const deferred = yield* probe(name, sandbox, shell, fs);
			const resolved = yield* Deferred.await(deferred);
			if (resolved._tag === "Unavailable") return resolved;
			const result = yield* use(resolved.command);
			if (result.exitCode !== 127 || attempt > 0) return result;
			const key = keyOf(sandbox, name);
			if (available.get(key) === deferred) available.delete(key);
		}
	});
