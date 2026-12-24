#!/usr/bin/env node
// Runs CI's unused-code check as one cached Knip pass across every workspace.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const selfPath = fileURLToPath(import.meta.url);

// Files that affect how imports resolve or what Knip scans beyond the importing source file.
const RESOLUTION_FILE =
	/(^|\/)(package\.json|tsconfig[^/]*\.json|knip\.jsonc?|\.gitignore|pnpm-lock\.yaml|pnpm-workspace\.yaml)$|^patches\//;

function hashFile(file) {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch {
		return "missing";
	}
}

function fingerprint(cwd) {
	let files;
	try {
		files = execFileSync("git", ["ls-files", "--cached", "--others", "--deleted", "--exclude-standard", "-z"], {
			cwd,
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
		});
	} catch {
		return undefined;
	}

	const tracked = files
		.split("\0")
		.filter((file) => RESOLUTION_FILE.test(file))
		.map((file) => join(cwd, file));
	const inputs = [...tracked, join(cwd, "node_modules/.pnpm/lock.yaml"), selfPath];
	const hash = createHash("sha256").update(files).update("\n");
	for (const file of inputs) {
		hash.update(file).update("\0").update(hashFile(file)).update("\n");
	}
	return hash.digest("hex");
}

const cacheDir = join(repoRoot, "node_modules/.cache/knip-check");
const current = fingerprint(repoRoot);
if (current !== undefined) {
	const stamp = join(cacheDir, "fingerprint");
	let previous = "";
	try {
		previous = readFileSync(stamp, "utf8");
	} catch {
		// Cache miss.
	}
	if (previous !== current) {
		rmSync(cacheDir, { recursive: true, force: true });
		mkdirSync(cacheDir, { recursive: true });
		writeFileSync(stamp, current);
	}
}

const knipCli = join(dirname(fileURLToPath(import.meta.resolve("knip"))), "cli.js");
const args = [
	knipCli,
	"--include",
	"files,dependencies,unlisted,binaries,exports,nsExports,duplicates",
	"--no-config-hints",
	...(current !== undefined ? ["--cache", "--cache-location", cacheDir] : []),
	...process.argv.slice(2),
];

const result = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: "inherit" });
process.exit(result.status ?? 1);
