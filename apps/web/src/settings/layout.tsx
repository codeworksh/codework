import { Relay } from "@codeworksh/schema/relay";
import { useRegistry } from "@codeworksh/widget/view";
import { useAtomValue } from "@effect/atom-react";
import { ArrowLeftIcon, CaretLeftIcon, CaretRightIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { AsyncResult } from "effect/reactivity";
import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";

import { workspaceAtom } from "../kernel/relay";
import { openInShell } from "../shell/shell";
import { navHistoryAtom } from "../shell/store";
import { UserMcpFile } from "../widgets/session/config";
import { Group, Section } from "./blocks";
import { ConnectorsPage } from "./connectors/page";
import { ThisMachine } from "./machines/local";
import { MachinePage } from "./machines/machine";
import { MachinesSettings } from "./machines/page";
import { THIS_MACHINE } from "./machines/shared";
import { MembersSettings } from "./members";
import { ProfileSettings } from "./profile";
import { search } from "./sections";
import { ThemesSettings } from "./themes";

const isMacElectron = typeof window !== "undefined" && window.desktopBridge?.platform === "darwin";

interface SettingsNavigation {
	readonly address: string;
	readonly navigate: (address: string) => void;
}

const SettingsNavContext = createContext<SettingsNavigation | null>(null);

/** Navigates within full-page Settings in-place, falling back to `openInShell`. */
export function useSettingsNavigate(): (address: string) => void {
	const ctx = useContext(SettingsNavContext);
	return useCallback(
		(address: string) => {
			if (ctx !== null) {
				ctx.navigate(address);
			} else {
				openInShell(address, { where: "current", focus: true });
			}
		},
		[ctx],
	);
}

/** Parses `codework://settings/<section>[/<subpath>][?<query>]`. */
function parseSettingsAddress(address: string): {
	readonly section: string;
	readonly rest: string | undefined;
	readonly searchParams: URLSearchParams;
} {
	const [base = "codework://settings/themes", queryString = ""] = address.split("?");
	const prefix = "codework://settings";
	const suffix = base.startsWith(prefix) ? base.slice(prefix.length).replace(/^\/+/, "") : "";
	const [section = "themes", ...restParts] = suffix === "" ? ["themes"] : suffix.split("/");
	return {
		section,
		rest: restParts.length > 0 ? restParts.join("/") : undefined,
		searchParams: new URLSearchParams(queryString),
	};
}

function SettingsSidebar({
	activeSection,
	onSelect,
	onClose,
}: {
	readonly activeSection: string;
	readonly onSelect: (address: string) => void;
	readonly onClose: () => void;
}) {
	const [query, setQuery] = useState("");
	const current = useAtomValue(workspaceAtom);
	const workspace = AsyncResult.isSuccess(current) ? current.value : undefined;
	const workspaceId = workspace?.id;
	const isShared = workspace !== undefined && !Relay.isPersonalWorkspace(workspace);
	const registry = useRegistry();
	const pluginSections = registry.settingsSections();

	const matches = search(query).filter(
		(section) => (!section.needsWorkspace || workspaceId !== undefined) && (!section.sharedOnly || isShared),
	);
	const pluginMatches = pluginSections.filter((section) => {
		const words = query.toLowerCase().split(/\s+/).filter(Boolean);
		if (words.length === 0) return true;
		const text = section.title.toLowerCase();
		return words.every((word) => text.includes(word));
	});
	const groups = [...new Set(matches.map((section) => section.group))];

	return (
		<aside
			aria-label="Settings sections"
			style={{ width: "var(--cw-lp-width)" }}
			className="flex h-full shrink-0 flex-col border-r border-edge bg-[var(--cw-desktop)] select-none"
		>
			<div className="flex shrink-0 flex-col gap-1 px-[var(--cw-space-2)] pt-[var(--cw-space-1)] pb-[var(--cw-space-2)]">
				<button
					type="button"
					onClick={onClose}
					className="flex h-8 w-full items-center gap-2 px-1.5 text-left text-ui font-medium text-[var(--cw-ink)] outline-none hover:bg-[var(--cw-selection-subtle)] focus-visible:ring-2 focus-visible:ring-[var(--cw-ring)]"
				>
					<ArrowLeftIcon size={14} className="shrink-0 text-[var(--cw-ink-muted)]" aria-hidden />
					<span className="truncate">Back to App</span>
				</button>
				<div className="relative">
					<MagnifyingGlassIcon
						size={13}
						className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[var(--cw-ink-muted)]"
						aria-hidden
					/>
					<input
						type="search"
						placeholder="Search settings…"
						aria-label="Search settings"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						onKeyDown={(event) => {
							const first = matches[0];
							if (event.key === "Enter" && first !== undefined) onSelect(first.address);
							if (event.key === "Escape" && query !== "") {
								event.preventDefault();
								setQuery("");
							}
						}}
						className="h-7 w-full rounded-[var(--cw-radius-md)] border border-[var(--cw-edge)] bg-[var(--cw-frame)] pr-2 pl-7 text-[13px] text-[var(--cw-ink)] outline-none placeholder:text-[var(--cw-ink-muted)] focus-visible:ring-2 focus-visible:ring-[var(--cw-ring)]"
					/>
				</div>
			</div>
			<nav
				aria-label="Settings navigation"
				className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-[var(--cw-space-2)] pb-3"
			>
				{groups.map((group) => (
					<div key={group} className="flex flex-col gap-0.5">
						<div className="px-2 py-1 text-[11px] font-medium text-[var(--cw-ink-muted)]">{group}</div>
						{matches
							.filter((section) => section.group === group)
							.map(({ id, address, label, icon: Icon }) => {
								const active = activeSection === id;
								return (
									<button
										key={id}
										type="button"
										aria-current={active ? "page" : undefined}
										data-active={active || undefined}
										onClick={() => onSelect(address)}
										className="flex h-7 w-full items-center gap-2 rounded-[var(--cw-radius-sm)] px-2 text-left text-[13px] font-medium text-[var(--cw-ink-muted)] outline-none hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] focus-visible:ring-2 focus-visible:ring-[var(--cw-ring)] data-[active=true]:bg-[var(--cw-selection)] data-[active=true]:text-[var(--cw-ink)]"
									>
										<Icon size={15} className="shrink-0" aria-hidden />
										<span className="truncate">{label}</span>
									</button>
								);
							})}
					</div>
				))}
				{pluginMatches.length > 0 && (
					<div className="flex flex-col gap-0.5">
						<div className="px-2 py-1 text-[11px] font-medium text-[var(--cw-ink-muted)]">Extensions</div>
						{pluginMatches.map((section) => {
							const active = activeSection === section.id;
							return (
								<button
									key={section.id}
									type="button"
									aria-current={active ? "page" : undefined}
									data-active={active || undefined}
									onClick={() => onSelect(`codework://settings/${section.id}`)}
									className="flex h-7 w-full items-center gap-2 rounded-[var(--cw-radius-sm)] px-2 text-left text-[13px] font-medium text-[var(--cw-ink-muted)] outline-none hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] focus-visible:ring-2 focus-visible:ring-[var(--cw-ring)] data-[active=true]:bg-[var(--cw-selection)] data-[active=true]:text-[var(--cw-ink)]"
								>
									<span className="truncate">{section.title}</span>
								</button>
							);
						})}
					</div>
				)}
				{matches.length === 0 && pluginMatches.length === 0 && (
					<p className="px-2 py-2 text-xs text-[var(--cw-ink-muted)]">No Settings Match “{query}”</p>
				)}
			</nav>
		</aside>
	);
}

/**
 * Full-page Settings screen (not an MP tab): owns the full window with a draggable 40px top bar
 * (`← Back to App`), its own section sidebar, and a rounded content sheet.
 */
export function SettingsScreen({
	address,
	onNavigate,
	onBack,
	onForward,
	onClose,
}: {
	readonly address: string;
	readonly onNavigate: (address: string) => void;
	readonly onBack: () => void;
	readonly onForward: () => void;
	readonly onClose: () => void;
}) {
	const registry = useRegistry();
	const current = useAtomValue(workspaceAtom);
	const workspace = AsyncResult.isSuccess(current) ? current.value : undefined;
	const navHistory = useAtomValue(navHistoryAtom);
	const canGoBack = navHistory.index > 0;
	const canGoForward = navHistory.index >= 0 && navHistory.index < navHistory.entries.length - 1;
	const viewport = useRef<HTMLElement>(null);

	const { section, rest, searchParams } = parseSettingsAddress(address);
	const pluginSection = registry.settingsSections().find((s) => s.id === section);
	const navValue = useMemo<SettingsNavigation>(() => ({ address, navigate: onNavigate }), [address, onNavigate]);

	let content: React.ReactNode;
	if (section === "profile") {
		content = <ProfileSettings />;
	} else if (section === "members") {
		content = <MembersSettings workspaceId={workspace?.id ?? ""} />;
	} else if (section === "providers") {
		content = (
			<ConnectorsPage
				kind="provider"
				title="Providers"
				description="Connect LLM providers via OAuth, API keys, or host environment variables."
				emptyTitle="No Providers Available"
				emptyDescription="Refresh the catalog to load available LLM providers."
			/>
		);
	} else if (section === "mcp") {
		content = (
			<ConnectorsPage
				kind="mcp"
				title="MCP Connectors"
				description="Connect hosted MCP servers like Linear. Add them to a project or session from its settings."
				emptyTitle="No MCP Connectors Available"
				emptyDescription="Refresh the catalog to load available MCP connectors."
				advanced={(machineId) => (
					<Section title="Advanced">
						<Group>
							<UserMcpFile machineId={machineId} />
						</Group>
					</Section>
				)}
			/>
		);
	} else if (section === "integrations") {
		content = (
			<ConnectorsPage
				kind="integration"
				title="Integrations"
				description="Connect apps and CLI integrations to your workspace."
				emptyTitle="App and CLI Integrations Coming Next"
				emptyDescription="This catalog group will host services like Gmail, GitHub, and Slack on the same local credential vault."
			/>
		);
	} else if (section === "machines") {
		if (rest === THIS_MACHINE) {
			content = <ThisMachine />;
		} else if (rest !== undefined && rest !== "") {
			content = <MachinePage id={decodeURIComponent(rest)} />;
		} else {
			content = <MachinesSettings register={searchParams.get("register") === "true"} />;
		}
	} else if (pluginSection !== undefined) {
		content = pluginSection.render();
	} else {
		content = <ThemesSettings />;
	}

	return (
		<SettingsNavContext.Provider value={navValue}>
			<div data-slot="settings-screen" className="cw-shell">
				<header
					style={{ height: "var(--cw-titlebar-height)" }}
					className="flex shrink-0 items-center border-b border-edge bg-[var(--cw-desktop)] pr-[var(--cw-space-2)] select-none [-webkit-app-region:drag]"
				>
					<div
						style={{ width: "var(--cw-lp-width)" }}
						className={`flex h-full shrink-0 items-center justify-end gap-0.5 border-r border-edge pr-[var(--cw-space-2)] ${isMacElectron ? "pl-[88px]" : "pl-[var(--cw-space-3)]"}`}
					>
						<button
							type="button"
							aria-label="Back"
							title="Back"
							disabled={!canGoBack}
							onClick={onBack}
							className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] disabled:pointer-events-none disabled:opacity-35"
						>
							<CaretLeftIcon size={14} aria-hidden />
						</button>
						<button
							type="button"
							aria-label="Forward"
							title="Forward"
							disabled={!canGoForward}
							onClick={onForward}
							className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] disabled:pointer-events-none disabled:opacity-35"
						>
							<CaretRightIcon size={14} aria-hidden />
						</button>
					</div>
					<div className="min-w-10 flex-1" />
					<button
						type="button"
						aria-label="Close settings"
						title="Close Settings"
						onClick={onClose}
						className="inline-flex size-7 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
					>
						<XIcon size={15} aria-hidden />
					</button>
				</header>
				<div className="cw-workspace-body">
					<SettingsSidebar activeSection={section} onSelect={onNavigate} onClose={onClose} />
					<div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
						<main ref={viewport} className="cw-pane-sheet min-h-0 min-w-0 flex-1 overflow-auto">
							<div className="flex min-h-full flex-col">{content}</div>
						</main>
					</div>
				</div>
			</div>
		</SettingsNavContext.Provider>
	);
}
