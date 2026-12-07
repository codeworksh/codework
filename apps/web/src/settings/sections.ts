import {
	CpuIcon,
	DesktopTowerIcon,
	type Icon,
	PaletteIcon,
	PlugsConnectedIcon,
	PuzzlePieceIcon,
	UserIcon,
	UsersIcon,
} from "@phosphor-icons/react";

/** Whether a path is a settings page: the app's own, or the account's and workspace's under a workspace. */
export const isSettingsPath = (pathname: string) =>
	pathname.startsWith("/settings") || /^\/workspaces\/[^/]+\/settings(\/|$)/.test(pathname);

export interface SettingsSection {
	readonly to:
		| "/workspaces/$workspaceId/settings/account/profile"
		| "/workspaces/$workspaceId/settings/members"
		| "/settings/providers"
		| "/settings/mcp"
		| "/settings/integrations"
		| "/settings/themes"
		| "/settings/machines";
	readonly label: string;
	readonly icon: Icon;
	/** Sidebar heading the section sits under. */
	readonly group: "Personal" | "Workspace" | "Connectors" | "Application";
	/** Only shown for shared workspaces (hidden for the personal local workspace). */
	readonly sharedOnly?: boolean;
	/** Extra words the search matches, beyond the label. */
	readonly keywords: readonly string[];
}

const sections: readonly SettingsSection[] = [
	{
		to: "/workspaces/$workspaceId/settings/account/profile",
		label: "Profile",
		icon: UserIcon,
		group: "Personal",
		keywords: ["account", "name", "email", "picture", "photo", "avatar"],
	},
	{
		to: "/workspaces/$workspaceId/settings/members",
		label: "Members",
		icon: UsersIcon,
		group: "Workspace",
		sharedOnly: true,
		keywords: ["members", "team", "invite", "invites", "roles", "owner", "admin", "remove", "leave", "people"],
	},
	{
		to: "/settings/providers",
		label: "Providers",
		icon: CpuIcon,
		group: "Connectors",
		keywords: [
			"providers",
			"models",
			"llm",
			"anthropic",
			"openai",
			"codex",
			"copilot",
			"openrouter",
			"api key",
			"oauth",
		],
	},
	{
		to: "/settings/mcp",
		label: "MCP Connectors",
		icon: PlugsConnectedIcon,
		group: "Connectors",
		keywords: ["mcp", "connectors", "linear", "tools", "oauth", "api key", "server"],
	},
	{
		to: "/settings/integrations",
		label: "Integrations",
		icon: PuzzlePieceIcon,
		group: "Connectors",
		keywords: ["integrations", "apps", "cli", "gmail", "github", "slack", "connectors"],
	},
	{
		to: "/settings/themes",
		label: "Themes",
		icon: PaletteIcon,
		group: "Application",
		keywords: ["appearance", "colors", "dark", "light"],
	},
	{
		to: "/settings/machines",
		label: "Machines",
		icon: DesktopTowerIcon,
		group: "Application",
		keywords: [
			"machines",
			"pair",
			"paired",
			"remote",
			"code",
			"ssh",
			"address",
			"label",
			"link",
			"linked",
			"unlink",
			"register",
			"registered",
			"share",
			"shared",
			"remove",
			"workspace",
			"connect",
			"online",
			"offline",
			"rename",
			"name",
			"relay",
			"harness",
			"computer",
			"setup",
			"set up",
			"install",
			"cli",
			"server",
			"start",
			"stop",
			"restart",
			"executable",
			"home",
			"arguments",
			"environment",
			"variables",
			"provider",
			"providers",
			"version",
			"rpc",
			"health",
			"interval",
			"check",
		],
	},
];

/** Sections whose label or keywords contain every word of the query, in sidebar order. */
export function search(query: string): readonly SettingsSection[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return sections.filter((section) => {
		const text = [section.label, ...section.keywords].join(" ").toLowerCase();
		return words.every((word) => text.includes(word));
	});
}
