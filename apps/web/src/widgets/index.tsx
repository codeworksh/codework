import { defineView, defineWidget, type Registry } from "@codeworksh/widget/view";
import { Cable, ChartNoAxesColumn, Cpu, Palette, PlugZap, Server, Settings } from "lucide-react";
import { lazy, Suspense } from "react";

import { openInShell } from "../shell/shell";
import { changesWidget } from "./changes";
import { filesWidget } from "./files";
import { sessionWidget } from "./session";
import { terminalWidget } from "./terminal";
import { threadsWidget } from "./threads";

const LazyMetricsPage = lazy(() => import("../metrics/page").then((m) => ({ default: m.MetricsPage })));

const metricsWidget = defineWidget({
	id: "metrics",
	views: [
		defineView({
			id: "metrics.usage",
			target: "mp",
			context: "none",
			opens: ["codework://metrics"],
			title: "Usage",
			icon: ChartNoAxesColumn,
			render: () => (
				<Suspense fallback={null}>
					<LazyMetricsPage />
				</Suspense>
			),
		}),
	],
	commands: [
		{
			id: "metrics.open",
			title: "Open Usage",
			group: "Navigation",
			icon: ChartNoAxesColumn,
			risk: "ui",
			run: () => openInShell("codework://metrics", { smart: true, focus: true }),
		},
	],
});

/** Settings is a full-page mode (not an MP tab), exposed via commands and `codework://settings/*`. */
const settingsCommandsWidget = defineWidget({
	id: "settings",
	commands: [
		{
			id: "settings.open",
			title: "Open Settings",
			group: "Settings",
			icon: Settings,
			shortcut: "mod+,",
			risk: "ui",
			run: () => openInShell("codework://settings/appearance", { smart: true, focus: true }),
		},
		{
			id: "settings.providers",
			title: "Settings: Providers",
			group: "Settings",
			icon: Cpu,
			risk: "ui",
			run: () => openInShell("codework://settings/providers"),
		},
		{
			id: "settings.mcp",
			title: "Settings: MCP Connectors",
			group: "Settings",
			icon: PlugZap,
			risk: "ui",
			run: () => openInShell("codework://settings/mcp"),
		},
		{
			id: "settings.connect",
			title: "Settings: Desktop Control",
			group: "Settings",
			icon: Cable,
			risk: "ui",
			run: () => openInShell("codework://settings/connect"),
		},
		{
			id: "settings.machines",
			title: "Settings: Machines",
			group: "Settings",
			icon: Server,
			risk: "ui",
			run: () => openInShell("codework://settings/machines"),
		},
		{
			id: "settings.appearance",
			title: "Settings: Appearance",
			group: "Settings",
			icon: Palette,
			risk: "ui",
			run: () => openInShell("codework://settings/appearance"),
		},
	],
});

/** Registers every built-in Desktop UI v2 widget bundle into the shell registry. */
export function registerBuiltins(registry: Registry): void {
	registry.register(sessionWidget);
	registry.register(changesWidget);
	registry.register(filesWidget);
	registry.register(terminalWidget);
	registry.register(threadsWidget);
	registry.register(metricsWidget);
	registry.register(settingsCommandsWidget);
}
