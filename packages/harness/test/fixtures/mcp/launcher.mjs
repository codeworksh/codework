// Launcher fixtures for process-group and close-deadline cleanup tests.
// MCP_LAUNCHER=wrapper: spawns a child server (holding stdout) + an idle helper in the same process group, then exits immediately.
// MCP_LAUNCHER=exited: spawns an idle helper (stdio: ignore) in the same process group, answers initialize, then exits on its own.
// MCP_LAUNCHER=escaping: answers initialize, spawns a detached helper holding stdout/stderr open outside the process group, and exits on stdin EOF.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const mode = process.env.MCP_LAUNCHER ?? "wrapper";

if (mode === "wrapper") {
	const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	const childCode = `
		const readline = require("node:readline");
		const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
		rl.on("line", (line) => {
			const msg = JSON.parse(line);
			if (msg.method === "initialize") {
				process.stdout.write(JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: msg.params.protocolVersion,
						capabilities: {},
						serverInfo: { name: "wrapped-fixture", version: "1.0.0" },
						instructions: JSON.stringify({ child: process.pid, helper: ${helper.pid} }),
					},
				}) + "\\n");
			}
		});
		// Ignore stdin close so only the process-group signal stops the child.
		setInterval(() => {}, 1000);
	`;
	const child = spawn(process.execPath, ["-e", childCode], { stdio: "inherit" });
	child.unref();
	helper.unref();
	// Wrapper exits immediately while its child server and helper keep running in its process group.
	process.exit(0);
}

if (mode === "exited") {
	const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	helper.unref();
	const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
	lines.on("line", (line) => {
		const msg = JSON.parse(line);
		if (msg.method !== "initialize") return;
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: msg.params.protocolVersion,
					capabilities: {},
					serverInfo: { name: "exited-fixture", version: "1.0.0" },
					instructions: JSON.stringify({ server: process.pid, helper: helper.pid }),
				},
			})}\n`,
		);
		// Exit on its own shortly after handshake while helper keeps running in its process group.
		setTimeout(() => process.exit(0), 50);
	});
}

if (mode === "escaping") {
	// Escaping helper runs in its own session/process group and holds stdout & stderr open.
	const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		detached: true,
		stdio: ["ignore", "inherit", "inherit"],
	});
	helper.unref();
	const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
	lines.on("line", (line) => {
		const msg = JSON.parse(line);
		if (msg.method !== "initialize") return;
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: msg.params.protocolVersion,
					capabilities: {},
					serverInfo: { name: "escaping-fixture", version: "1.0.0" },
					instructions: JSON.stringify({ server: process.pid, helper: helper.pid }),
				},
			})}\n`,
		);
	});
	process.stdin.on("end", () => process.exit(0));
}
