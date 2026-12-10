// Merges per-architecture Windows electron-updater manifests (`<channel>-win-x64.yml` and
// `<channel>-win-arm64.yml`) into a single `<channel>.yml` whose `files:` list carries both
// installers, then removes the temporary per-arch files.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const [channel, assetsDir] = process.argv.slice(2);
if (!["canary", "dev", "latest"].includes(channel) || !assetsDir) {
	console.error("Usage: node scripts/merge-update-manifests.mjs <canary|dev|latest> <assets dir>");
	process.exit(1);
}

function parseManifest(raw, filePath) {
	const version = /^version:\s*(.+)$/m.exec(raw)?.[1]?.trim();
	const releaseDate = /^releaseDate:\s*(.+)$/m.exec(raw)?.[1]?.trim();
	const topPath = /^path:\s*(.+)$/m.exec(raw)?.[1]?.trim();
	const topSha512 = /^sha512:\s*(.+)$/m.exec(raw)?.[1]?.trim();
	if (!version || !releaseDate || !topPath || !topSha512) {
		throw new Error(`Invalid update manifest ${filePath}`);
	}
	const filesMatch = /^files:\n((?:  .*\n?)+)/m.exec(raw);
	if (!filesMatch) throw new Error(`Missing files section in ${filePath}`);
	const entries = [];
	let current = null;
	for (const line of filesMatch[1].split("\n")) {
		if (!line.trim()) continue;
		const itemStart = /^  -\s+(\w+):\s*(.+)$/.exec(line);
		if (itemStart) {
			if (current) entries.push(current);
			current = { lines: [line], url: itemStart[1] === "url" ? itemStart[2].trim() : "" };
			continue;
		}
		const prop = /^    (\w+):\s*(.+)$/.exec(line);
		if (prop && current) {
			current.lines.push(line);
			if (prop[1] === "url") current.url = prop[2].trim();
		}
	}
	if (current) entries.push(current);
	if (entries.length === 0) throw new Error(`No file entries in ${filePath}`);
	return { version, releaseDate, path: topPath, sha512: topSha512, entries };
}

const x64Path = resolve(assetsDir, `${channel}-win-x64.yml`);
const arm64Path = resolve(assetsDir, `${channel}-win-arm64.yml`);
const outPath = resolve(assetsDir, `${channel}.yml`);

const hasX64 = existsSync(x64Path);
const hasArm64 = existsSync(arm64Path);
if (!hasX64 || !hasArm64) {
	throw new Error(
		`Expected both Windows update manifests (${channel}-win-x64.yml and ${channel}-win-arm64.yml) in ${assetsDir}`,
	);
}

const x64 = parseManifest(readFileSync(x64Path, "utf8"), x64Path);
const arm64 = parseManifest(readFileSync(arm64Path, "utf8"), arm64Path);
if (x64.version !== arm64.version) {
	throw new Error(`Windows manifest version mismatch: x64=${x64.version}, arm64=${arm64.version}`);
}

const seen = new Set();
const mergedEntries = [];
for (const entry of [...x64.entries, ...arm64.entries]) {
	if (seen.has(entry.url)) continue;
	seen.add(entry.url);
	mergedEntries.push(entry);
}

const output = [
	`version: ${x64.version}`,
	"files:",
	...mergedEntries.flatMap((entry) => entry.lines),
	`path: ${x64.path}`,
	`sha512: ${x64.sha512}`,
	`releaseDate: ${x64.releaseDate}`,
	"",
].join("\n");

writeFileSync(outPath, output, "utf8");
rmSync(x64Path);
rmSync(arm64Path);
