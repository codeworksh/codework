// Minimal stdio MCP server that streams a large JSON-RPC response in small chunks (including multi-byte UTF-8 and CRLF).
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: msg.params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "chunked-fixture", version: "1.0.0" },
				},
			})}\n`,
		);
		return;
	}
	if (msg.method === "tools/list") {
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { tools: [{ name: "large", inputSchema: { type: "object" } }] },
			})}\n`,
		);
		return;
	}
	if (msg.method === "tools/call" && msg.params?.name === "large") {
		const size = Number(msg.params?.arguments?.bytes ?? 2 * 1024 * 1024);
		// Include multi-byte UTF-8 characters so chunk boundaries split across UTF-8 sequences.
		const unit = "héllo-🚀-";
		const payload = unit.repeat(Math.ceil(size / Buffer.byteLength(unit))).slice(0, size);
		const frame = Buffer.from(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { content: [{ type: "text", text: payload }] },
			})}\r\n`,
			"utf8",
		);
		const chunkSize = 4096;
		let offset = 0;
		const writeNext = () => {
			while (offset < frame.length) {
				const slice = frame.subarray(offset, Math.min(offset + chunkSize, frame.length));
				offset += slice.length;
				if (!process.stdout.write(slice)) {
					process.stdout.once("drain", writeNext);
					return;
				}
			}
		};
		writeNext();
	}
});
