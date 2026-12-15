import { defineView, defineWidget, type Registry } from "@codeworksh/widget/view";
import { ChartBarIcon } from "@phosphor-icons/react";

import { MetricsPage } from "../metrics/page";
import { openInShell } from "../shell/shell";
import { changesWidget } from "./changes";
import { sessionWidget } from "./session";
import { threadsWidget } from "./threads";

const metricsWidget = defineWidget({
	id: "metrics",
	views: [
		defineView({
			id: "metrics.usage",
			target: "mp",
			context: "none",
			opens: ["codework://metrics"],
			title: "Usage",
			icon: ChartBarIcon,
			render: () => <MetricsPage />,
		}),
	],
	commands: [
		{
			id: "metrics.open",
			title: "Open Usage",
			group: "Navigation",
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
			group: "Navigation",
			shortcut: "Mod+,",
			risk: "ui",
			run: () => openInShell("codework://settings/themes"),
		},
		{
			id: "settings.providers",
			title: "Settings: Providers",
			group: "Settings",
			risk: "ui",
			run: () => openInShell("codework://settings/providers"),
		},
		{
			id: "settings.mcp",
			title: "Settings: MCP Connectors",
			group: "Settings",
			risk: "ui",
			run: () => openInShell("codework://settings/mcp"),
		},
		{
			id: "settings.machines",
			title: "Settings: Machines",
			group: "Settings",
			risk: "ui",
			run: () => openInShell("codework://settings/machines"),
		},
		{
			id: "settings.themes",
			title: "Settings: Themes",
			group: "Settings",
			risk: "ui",
			run: () => openInShell("codework://settings/themes"),
		},
	],
});

/** Registers every built-in Desktop UI v2 widget bundle into the shell registry. */
export function registerBuiltins(registry: Registry): void {
	registry.register(sessionWidget);
	registry.register(changesWidget);
	registry.register(threadsWidget);
	registry.register(metricsWidget);
	registry.register(settingsCommandsWidget);
}
