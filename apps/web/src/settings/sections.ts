import {
	Cpu,
	GitFork,
	Server,
	type LucideIcon as Icon,
	Palette,
	PlugZap,
	Cable,
	Puzzle,
	User,
	Users,
} from "lucide-react";

export type SettingsSectionId =
	| "profile"
	| "members"
	| "providers"
	| "mcp"
	| "integrations"
	| "appearance"
	| "worktrees"
	| "machines"
	| "connect";

export interface SettingsSection {
	readonly id: SettingsSectionId;
	readonly address: `codework://settings/${SettingsSectionId}`;
	readonly label: string;
	readonly icon: Icon;
	/** Sidebar heading the section sits under. */
	readonly group: "Personal" | "Workspace" | "Connectors" | "Code" | "Application";
	/** Only shown for shared workspaces (hidden for the personal local workspace). */
	readonly sharedOnly?: boolean;
	/** Needs workspace to be resolved before showing. */
	readonly needsWorkspace?: boolean;
	/** Extra words the search matches, beyond the label. */
	readonly keywords: readonly string[];
}

const SETTINGS_SECTIONS: readonly SettingsSection[] = [
	{
		id: "profile",
		address: "codework://settings/profile",
		label: "Profile",
		icon: User,
		group: "Personal",
		needsWorkspace: true,
		keywords: ["account", "name", "email", "picture", "photo", "avatar"],
	},
	{
		id: "members",
		address: "codework://settings/members",
		label: "Members",
		icon: Users,
		group: "Workspace",
		sharedOnly: true,
		needsWorkspace: true,
		keywords: ["members", "team", "invite", "invites", "roles", "owner", "admin", "remove", "leave", "people"],
	},
	{
		id: "providers",
		address: "codework://settings/providers",
		label: "Providers",
		icon: Cpu,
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
		id: "mcp",
		address: "codework://settings/mcp",
		label: "MCP Connectors",
		icon: PlugZap,
		group: "Connectors",
		keywords: ["mcp", "connectors", "linear", "tools", "oauth", "api key", "server"],
	},
	{
		id: "integrations",
		address: "codework://settings/integrations",
		label: "Integrations",
		icon: Puzzle,
		group: "Connectors",
		keywords: ["integrations", "apps", "cli", "gmail", "github", "slack", "connectors"],
	},
	{
		id: "worktrees",
		address: "codework://settings/worktrees",
		label: "Worktrees",
		icon: GitFork,
		group: "Code",
		keywords: ["code", "worktree", "worktrees", "git", "branch", "prefix", "directory", "setup", "archive", "hooks"],
	},
	{
		id: "appearance",
		address: "codework://settings/appearance",
		label: "Appearance",
		icon: Palette,
		group: "Application",
		keywords: [
			"appearance",
			"themes",
			"theme",
			"skin",
			"colors",
			"dark",
			"light",
			"system",
			"monochrome",
			"oled",
			"grove",
			"ocean",
			"ember",
			"iris",
			"evernight",
			"catppuccin",
			"tokyo night",
		],
	},
	{
		id: "connect",
		address: "codework://settings/connect",
		label: "Desktop Control",
		icon: Cable,
		group: "Application",
		keywords: ["desktop", "control", "connect", "ui", "mcp", "bridge", "loopback", "http", "remote", "tools"],
	},
	{
		id: "machines",
		address: "codework://settings/machines",
		label: "Machines",
		icon: Server,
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
	return SETTINGS_SECTIONS.filter((section) => {
		const text = [section.label, ...section.keywords].join(" ").toLowerCase();
		return words.every((word) => text.includes(word));
	});
}
