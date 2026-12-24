import { globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function catalogVersions() {
	const text = readFileSync(resolve(repoRoot, "pnpm-workspace.yaml"), "utf8");
	const entries = new Map();
	let inCatalog = false;
	for (const line of text.split(/\r?\n/)) {
		if (/^catalog:\s*$/.test(line)) {
			inCatalog = true;
			continue;
		}
		if (!inCatalog) continue;
		if (/^\S/.test(line)) break;
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const match = /^["']?([^"':\s]+)["']?:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
		if (match) entries.set(match[1], match[2]);
	}
	return entries;
}

export function workspaceDependencies(manifest) {
	return Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })
		.filter(([, range]) => typeof range === "string" && range.startsWith("workspace:"))
		.map(([name]) => name);
}

/**
 * Every published package, each after the workspace packages it depends on, so the publish order
 * follows the `package.json` graph instead of a list kept by hand.
 */
export function publishablePackages() {
	const byName = new Map();
	// The TUI is paused: it stays in the tree but is neither built nor published.
	for (const file of globSync("packages/*/package.json", { cwd: repoRoot, exclude: ["packages/tui/**"] }).sort()) {
		const manifest = JSON.parse(readFileSync(resolve(repoRoot, file), "utf8"));
		if (manifest.private || !manifest.name?.startsWith("@codeworksh/")) continue;
		byName.set(manifest.name, { dir: resolve(repoRoot, dirname(file)), manifest });
	}

	const ordered = [];
	const visit = (name, path) => {
		const entry = byName.get(name);
		if (!entry || ordered.includes(entry)) return;
		if (path.includes(name)) throw new Error(`Workspace dependency cycle: ${[...path, name].join(" -> ")}`);
		for (const dependency of workspaceDependencies(entry.manifest)) visit(dependency, [...path, name]);
		ordered.push(entry);
	};
	for (const name of byName.keys()) visit(name, []);
	return ordered;
}

export function findPackage(name) {
	const entry = publishablePackages().find(({ manifest }) => manifest.name === name);
	if (!entry) throw new Error(`Unknown package: ${name}`);
	return entry;
}
