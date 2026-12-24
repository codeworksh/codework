// `vp run package <canary|dev|latest> [electron-builder args]`: builds the web app, the app server
// and this app, then packages them for the channel under the run's version, e.g. `--mac --arm64 --dir`.
// In CI the version carries the run id; locally a dry-run id stands in.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { releaseId, releaseVersion } from "../../../scripts/version.mjs";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopDir, "../..");

const [channel, ...builderArgs] = process.argv.slice(2);
if (!["canary", "dev", "latest"].includes(channel)) {
	console.error("Usage: vp run package <canary|dev|latest> [electron-builder args]");
	process.exit(1);
}

// On Windows pnpm is a .cmd shim, which Node runs only through a shell.
const run = (command, args, cwd, env = process.env) => {
	const result = spawnSync(command, args, { cwd, env, stdio: "inherit", shell: process.platform === "win32" });
	if (result.status !== 0) process.exit(result.status ?? 1);
};

// One arch per run: the one asked for, else this machine's (Node names them as the file names do).
const arch = builderArgs.includes("--arm64") ? "arm64" : builderArgs.includes("--x64") ? "x64" : process.arch;

const { version: base } = JSON.parse(readFileSync(path.join(desktopDir, "package.json"), "utf8"));
const version = releaseVersion(base, channel, releaseId(channel, { dryRun: !process.env.CI }));

// Stage optional native addons (currently @number0/iroh + this platform's prebuilt binary) beside
// apps/server/dist/index.mjs so electron-builder copies them into Resources/server/node_modules
// and signs the .node binary on macOS.
const unused = /\.(map|d\.[cm]?ts|md|zip)$/;
function stageNativeAddons(serverDir) {
	const entry = path.join(serverDir, "node_modules/@number0/iroh");
	if (!existsSync(entry)) return;
	const found = new Map();
	const visit = (directory) => {
		const { name, dependencies, optionalDependencies } = JSON.parse(
			readFileSync(path.join(directory, "package.json"), "utf8"),
		);
		if (found.has(name)) return;
		found.set(name, directory);
		const modules = name.startsWith("@") ? path.dirname(path.dirname(directory)) : path.dirname(directory);
		for (const dependency of Object.keys({ ...dependencies, ...optionalDependencies })) {
			const linked = path.join(modules, dependency);
			if (existsSync(linked)) visit(realpathSync(linked));
		}
	};
	visit(realpathSync(entry));
	const target = path.join(serverDir, "dist/node_modules");
	mkdirSync(target, { recursive: true });
	for (const [name, directory] of found) {
		cpSync(directory, path.join(target, name), {
			recursive: true,
			filter: (file) => file === directory || (path.basename(file) !== "node_modules" && !unused.test(file)),
		});
	}
}

// Packaged builds target production Relay and production Clerk by default. Passing them in the child env
// prevents a developer's `.env.local` (which overrides `.env.production` in Vite) from leaking dev values.
const prodEnvPath = path.join(repoRoot, ".env.production");
const prodEnv = existsSync(prodEnvPath) ? parseEnv(readFileSync(prodEnvPath, "utf8")) : {};
const publishableKey =
	process.env.CLERK_PUBLISHABLE_KEY ?? prodEnv.CLERK_PUBLISHABLE_KEY ?? prodEnv.VITE_CLERK_PUBLISHABLE_KEY;
const webEnv = {
	...process.env,
	CODEWORK_RELAY_URL: process.env.CODEWORK_RELAY_URL ?? prodEnv.CODEWORK_RELAY_URL ?? "https://relay.codework.sh",
	...(publishableKey ? { CLERK_PUBLISHABLE_KEY: publishableKey } : {}),
};

run("vp", ["build"], path.resolve(desktopDir, "../web"), webEnv);
const serverDir = path.resolve(desktopDir, "../server");
run("vp", ["pack"], serverDir);
stageNativeAddons(serverDir);
run("vp", ["pack"], desktopDir);
run(process.execPath, [path.join(repoRoot, "scripts/verify-desktop-bundles.mjs")], repoRoot);
run(
	"pnpm",
	[
		"exec",
		"electron-builder",
		"--config",
		"electron.config.ts",
		`-c.extraMetadata.version=${version}`,
		"--publish",
		"never",
		...builderArgs,
	],
	desktopDir,
	{ ...process.env, CODEWORK_CHANNEL: channel, CODEWORK_ARCH: arch },
);
