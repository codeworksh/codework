import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDir = path.resolve(desktopDir, "../web");
const serverDir = path.resolve(desktopDir, "../server");
const outDir = path.join(desktopDir, "out");
const serverOutDir = path.join(serverDir, "dist");
const WEB_URL = "http://127.0.0.1:5173";
const startedAt = Date.now();

const children = new Set();

// Each child leads its own process group so shutdown also reaches the
// grandchildren (pnpm -> vp, start-electron -> Electron).
function run(command, args, options) {
	const child = spawn(command, args, { stdio: "inherit", detached: true, ...options });
	children.add(child);
	child.on("exit", () => children.delete(child));
	return child;
}

function stop(child) {
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {}
}

function shutdown(code) {
	for (const child of children) stop(child);
	process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

// Electron is useless without any of them, so losing one ends the session (this
// also catches Vite refusing an occupied port).
for (const [args, cwd] of [
	[["run", "dev"], webDir],
	[["exec", "vp", "pack", "--watch"], desktopDir],
	[["exec", "vp", "pack", "--watch"], serverDir],
]) {
	run("pnpm", args, { cwd }).on("exit", (code) => shutdown(code || 1));
}

// Wait for fresh bundles and a reachable web server, so Electron
// does not boot on a stale bundle and immediately restart.
const bundles = [path.join(outDir, "main.cjs"), path.join(outDir, "preload.cjs"), path.join(serverOutDir, "index.mjs")];

async function ready() {
	for (const file of bundles) {
		const built = await stat(file).catch(() => null);
		if (built === null || built.mtimeMs < startedAt) return false;
	}
	return fetch(WEB_URL).then(
		() => true,
		() => false,
	);
}
while (!(await ready())) await sleep(100);

let electron;
function startElectron() {
	// pnpm inserts a lone `--` before arguments meant for the script.
	const extra = process.argv.slice(2);
	if (extra[0] === "--") extra.shift();
	electron = run("node", ["scripts/start-electron.mjs", ...extra], {
		cwd: desktopDir,
		env: { ...process.env, CODEWORK_WEB_URL: WEB_URL },
	});
	// Quitting the app window ends the dev session; restarts are not quits.
	const current = electron;
	current.on("exit", (code) => {
		if (electron === current) shutdown(code ?? 1);
	});
}

// Main supervises the app server, so restarting Electron also restarts it.
let restartTimer;
const onRebuild = (dir) => (_event, file) => {
	if (!bundles.includes(path.join(dir, String(file)))) return;
	clearTimeout(restartTimer);
	restartTimer = setTimeout(() => {
		const previous = electron;
		if (previous === undefined) return;
		electron = undefined;
		stop(previous);
		previous.once("exit", startElectron);
	}, 100);
};
watch(outDir, onRebuild(outDir));
watch(serverOutDir, onRebuild(serverOutDir));

startElectron();
