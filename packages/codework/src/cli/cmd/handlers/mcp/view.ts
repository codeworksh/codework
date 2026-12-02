import { type McpAccount, type McpLayerView, type McpRow, McpView } from "@codeworksh/schema/mcp";
import { Effect, Option } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Client from "../../../../server/client.ts";
import { reportFailure } from "../../../error.ts";
import { writeJson, writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";
import { plainly, resolveTarget } from "./layer.ts";

const account = (one: McpAccount) =>
	`${one.uid}${one.account === undefined ? "" : ` <${one.account}>`}${one.isDefault ? " (Default)" : ""}${one.expired ? " (expired)" : ""}`;

const LOCKS = { file: "configured via mcp.json", project: "off in Project Settings" } as const;

/** Where a row comes from, as This Session or Project Settings sees it. */
const source = (row: McpRow, layer: "project" | "session") => {
	if (row.from !== "added") return `${row.from} mcp.json`;
	if (row.own) return "attached here";
	return layer === "session" ? "attached in Project Settings" : "attached";
};

const section = (title: string, view: McpLayerView, layer: "project" | "session") => {
	const lines = [title];
	if (view.rows.length === 0) lines.push("  No MCP servers.");
	const width = Math.max(0, ...view.rows.map((row) => row.slot.length));
	for (const row of view.rows) {
		const facts = [source(row, layer), ...(row.changed ? ["changed here"] : [])];
		const title = row.title === row.slot ? "" : `  ${row.title}`;
		lines.push(`  ${row.on ? "on " : "off"}  ${row.slot.padEnd(width)}${title}  (${facts.join(", ")})`);
		const detail = (line: string) => lines.push(`         ${line}`);
		if (row.locked !== undefined) detail(`locked: ${LOCKS[row.locked]}`);
		if (row.detail !== undefined) detail(row.detail);
		if (row.connector !== undefined) {
			const current = row.accounts.find((one) => one.uid === row.connection);
			const shown = current === undefined ? (row.connection ?? "none") : account(current);
			detail(`account: ${shown}, ${(row.state ?? "not_connected").replace("_", " ")}`);
			const others = row.accounts.filter((one) => one.uid !== row.connection);
			if (others.length > 0) detail(`other accounts: ${others.map(account).join(", ")}`);
		}
	}
	const offered = view.addable.filter((one) => one.taken === undefined);
	if (offered.length > 0) {
		lines.push("  Attachable:");
		for (const one of offered)
			lines.push(`    ${one.connector}  ${one.title}  (${one.accounts.map(account).join(", ")})`);
	}
	return lines.join("\n");
};

export default Runtime.handler(
	Cmd.commands.mcp.commands.view,
	Effect.fn("CLI.mcp.view")(function* (input) {
		const program = Effect.gen(function* () {
			const rpc = yield* Client.make;
			const target = yield* resolveTarget(input);
			const view = yield* plainly(rpc["mcp.view"](target.payload));
			if (input.json) return yield* writeJson(McpView, view);
			const parts = [section(`Project Settings (${view.projectId})`, view.project, "project")];
			if (view.session !== undefined) parts.push(section(target.label(view), view.session, "session"));
			for (const error of view.errors) parts.push(`config error: ${error}`);
			yield* writeOut(`${parts.join("\n\n")}\n`);
		});
		return yield* program.pipe(Service.connect(Option.getOrUndefined(input.server)), Effect.catch(reportFailure));
	}),
);
