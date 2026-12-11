/* @effect-diagnostics preferSchemaOverJson:off -- `--json` prints the report as it is built. */
import { Database, Event, type EventList, Mcp, McpConfig, McpLayers } from "@codeworksh/harness/effect";
import { emptyLayer, type McpConnectionState } from "@codeworksh/schema/mcp";
import { Effect, Layer, Option, References } from "effect";
import * as ConnectorService from "../../../../connector/service.ts";
import * as Runtime from "../../../../framework/runtime.ts";
import { reportFailure } from "../../../error.ts";
import { writeOut } from "../../../output.ts";
import { Cmd } from "../../cmd.ts";
import { configured, describe, MARKS } from "./shared.ts";

interface Report {
	readonly name: string;
	readonly level: "user" | "project";
	readonly file: string;
	readonly enabled: boolean;
	readonly exposure: string;
	readonly transport: string;
	/** For a connector server: the stored connection it runs on, and whether that one is usable. */
	readonly connection?: string;
	readonly connectionState?: McpConnectionState;
	readonly state: Mcp.State;
	readonly tools: ReadonlyArray<string>;
	/** Tools it listed that were left out because the MCP SDK rejects them. */
	readonly skipped?: EventList.McpSkipped;
	/** Tools whose exposure differs from the server's, from `toolExposure`. */
	readonly toolExposure?: Record<string, string>;
	/** Whether the server offers resources. They are not listed: listing every one can take long. */
	readonly resources?: true;
	readonly error?: string;
}

/** Why a connector server does not start: the account the files and the vault leave it, or none. */
const unusableConnection = (
	connector: string,
	connection: string | undefined,
	state: McpConnectionState | undefined,
) => {
	switch (state) {
		case "turned_off":
			return `connection ${connection} is turned off; turn it on, or make another ${connector} connection the Default`;
		case "no_default":
			return `no Default ${connector} connection; make one the Default`;
		default:
			return `no ${connector} connection; create one with: codework connector create ${connector}`;
	}
};

export default Runtime.handler(
	Cmd.commands.mcp.commands.list,
	Effect.fn("CLI.mcp.list")(function* ({ json }) {
		const program = Effect.gen(function* () {
			const { home, hostCwd, root, user, servers, errors } = yield* configured();
			const shared = yield* Cmd.spec;
			// Connector servers run on the home's connection vault, as a run's would; without one, no vault is opened.
			const vault = servers.some((server) => McpConfig.connectorOf(server.config) !== undefined)
				? Option.some(ConnectorService.layer(Option.isNone(shared.home) ? {} : { home: shared.home.value }))
				: Option.none();
			const check = Effect.gen(function* () {
				const broker = yield* Effect.serviceOption(ConnectorService.Service);
				const input: McpLayers.Input = {
					servers,
					project: emptyLayer,
					session: undefined,
					connections: Option.isNone(broker)
						? []
						: yield* broker.value.mcpConnections().pipe(Effect.orElseSucceed(() => [])),
				};
				const resolved = McpLayers.resolve(input).servers;
				// Every connect problem is in the report; the service's own logs would only repeat it.
				const statuses = yield* Mcp.check({
					servers: resolved.map((server) => [server.name, server.config] as const),
					directory: hostCwd,
					hostDir: root ?? hostCwd,
				}).pipe(
					// Status events need an event service; nothing reads them here, so it keeps them in memory.
					Effect.provide(
						Mcp.layer({ hostCwd, home, broker: Option.getOrUndefined(broker) }).pipe(
							Layer.provide(Event.layer.pipe(Layer.provide(Database.layer(":memory:")))),
						),
					),
					Effect.provideService(References.MinimumLogLevel, "None"),
				);
				return { input, statuses };
			});
			const { input, statuses } = yield* Option.match(vault, {
				onNone: () => check,
				onSome: (layer) => check.pipe(Effect.provide(layer)),
			});
			const reports = servers.map((server): Report => {
				const { config } = server;
				const status = statuses.find((one) => one.server === server.name);
				const exposure = config.exposure ?? "direct";
				const tools = status?.tools ?? [];
				const overrides = tools.filter((tool) => tool.exposure !== exposure);
				const state = status?.state ?? "disabled";
				const connector = McpConfig.connectorOf(config);
				const connection = connector === undefined ? undefined : McpLayers.accountAt(input, "session", connector);
				const connectionState =
					connector === undefined ? undefined : McpLayers.stateOf(input, connector, connection);
				const enabled = config.enabled !== false;
				const unusable =
					connector !== undefined && enabled && connectionState !== "connected" && connectionState !== "expired"
						? unusableConnection(connector, connection, connectionState)
						: undefined;
				const error = unusable ?? (state !== "connected" ? status?.error : undefined);
				return {
					name: server.name,
					level: server.from,
					file: server.file,
					enabled,
					exposure,
					transport:
						"connector" in config
							? `connector ${config.connector}`
							: "url" in config
								? config.url
								: [config.command, ...(config.args ?? [])].join(" "),
					...(connection === undefined ? {} : { connection }),
					...(connectionState === undefined ? {} : { connectionState }),
					state,
					tools: tools.map((tool) => tool.name),
					...(status?.skipped === undefined ? {} : { skipped: status.skipped }),
					...(overrides.length === 0
						? {}
						: { toolExposure: Object.fromEntries(overrides.map((tool) => [tool.name, tool.exposure])) }),
					...(status?.resources ? { resources: true as const } : {}),
					...(error === undefined ? {} : { error }),
				};
			});
			const failed = errors.length > 0 || reports.some((report) => report.enabled && report.state !== "connected");
			if (failed)
				yield* Effect.sync(() => {
					process.exitCode = 1;
				});

			if (json) return yield* writeOut(`${JSON.stringify({ servers: reports, errors }, null, 2)}\n`);
			const lines: string[] = [];
			if (reports.length === 0 && errors.length === 0)
				lines.push(`No MCP servers configured. Add them to ${user} or .codework/mcp.json.`);
			const width = Math.max(0, ...reports.map((report) => report.name.length));
			for (const report of reports) {
				lines.push(
					`${MARKS[report.state]} ${report.name.padEnd(width)}  ${describe(report.state, report.tools.length, report.skipped)} (${report.exposure}, ${report.level})`,
				);
				const detail = (line: string) => lines.push(`    ${line}`);
				detail(report.transport);
				if (report.connectionState !== undefined)
					detail(`connection: ${report.connection ?? "none"} (${report.connectionState.replace("_", " ")})`);
				if (report.tools.length > 0)
					detail(
						`tools: ${report.tools
							.map((tool) => {
								const exposure = report.toolExposure?.[tool];
								return exposure === undefined ? tool : `${tool} [${exposure}]`;
							})
							.join(", ")}`,
					);
				if (report.resources) detail("offers resources");
				if (report.error !== undefined) for (const line of report.error.split("\n")) detail(line);
			}
			for (const error of errors) lines.push(`config error: ${error}`);
			yield* writeOut(`${lines.join("\n")}\n`);
		});
		return yield* program.pipe(Effect.catch(reportFailure));
	}),
);
