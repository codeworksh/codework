import { Relay } from "@codeworksh/schema/relay";
import { useRegistry } from "@codeworksh/widget/view";
import { useAtomValue } from "@effect/atom-react";
import { ArrowLeft, ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { workspaceAtom } from "../kernel/relay";
import { navHistoryAtom } from "../shell/store";
import { UserMcpFile } from "../widgets/session/config";
import { Group, Section } from "./blocks";
import { DesktopConnectSettings } from "./connect";
import { ConnectorsPage } from "./connectors/page";
import { ThisMachine } from "./machines/local";
import { MachinePage } from "./machines/machine";
import { MachinesSettings } from "./machines/page";
import { THIS_MACHINE } from "./machines/shared";
import { MembersSettings } from "./members";
import { SettingsNavContext, type SettingsNavigation } from "./nav";
import { ProfileSettings } from "./profile";
import { search } from "./sections";
import { AppearanceSettings } from "./appearance";

const isMacElectron = typeof window !== "undefined" && window.desktopBridge?.platform === "darwin";

/** Parses `codework://settings/<section>[/<subpath>][?<query>]`. */
function parseSettingsAddress(address: string): {
	readonly section: string;
	readonly rest: string | undefined;
	readonly searchParams: URLSearchParams;
} {
	const [base = "codework://settings/appearance", queryString = ""] = address.split("?");
	const prefix = "codework://settings";
	const suffix = base.startsWith(prefix) ? base.slice(prefix.length).replace(/^\/+/, "") : "";
	const [rawSection = "appearance", ...restParts] = suffix === "" ? ["appearance"] : suffix.split("/");
	const section = rawSection === "themes" ? "appearance" : rawSection;
	return {
		section,
		rest: restParts.length > 0 ? restParts.join("/") : undefined,
		searchParams: new URLSearchParams(queryString),
	};
}

const navigationRow =
	"relative flex h-9 w-full items-center gap-2.5 px-2.5 text-left text-ui font-medium text-ink/75 outline-none hover:bg-selection-subtle hover:text-ink focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-selection-hover aria-[current=page]:text-ink aria-[current=page]:before:absolute aria-[current=page]:before:inset-y-2 aria-[current=page]:before:left-0 aria-[current=page]:before:w-0.5 aria-[current=page]:before:bg-ink";
const sidebarWidth = "clamp(13rem, 22vw, 18rem)";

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
			style={{ width: sidebarWidth }}
			className="flex h-full shrink-0 flex-col border-r border-edge bg-[var(--cw-desktop)] select-none"
		>
			<div className="flex shrink-0 flex-col gap-2 px-3 pt-2 pb-4">
				<button
					type="button"
					onClick={onClose}
					className="flex h-8 w-full items-center gap-2 px-1.5 text-left text-ui font-medium text-[var(--cw-ink)] outline-none hover:bg-[var(--cw-selection-subtle)] focus-visible:ring-2 focus-visible:ring-[var(--cw-ring)]"
				>
					<ArrowLeft size={16} className="shrink-0 text-[var(--cw-ink-muted)]" aria-hidden />
					<span className="truncate">Back to App</span>
				</button>
				<div className="relative">
					<Search
						size={16}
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
						className="h-9 w-full rounded-[var(--cw-radius-md)] border border-[var(--cw-edge)] bg-[var(--cw-frame)] pr-2 pl-8 text-[13px] text-[var(--cw-ink)] outline-none placeholder:text-[var(--cw-ink-muted)] focus-visible:ring-2 focus-visible:ring-[var(--cw-ring)]"
					/>
				</div>
			</div>
			<nav aria-label="Settings navigation" className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 pb-3">
				{groups.map((group) => (
					<div key={group} className="flex flex-col gap-0.5">
						<div className="px-2.5 py-1 text-xs font-medium text-[var(--cw-ink-muted)]">{group}</div>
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
										className={navigationRow}
									>
										<Icon size={16} strokeWidth={2.25} className="shrink-0" aria-hidden />
										<span className="truncate">{label}</span>
									</button>
								);
							})}
					</div>
				))}
				{pluginMatches.length > 0 && (
					<div className="flex flex-col gap-0.5">
						<div className="px-2.5 py-1 text-xs font-medium text-[var(--cw-ink-muted)]">Extensions</div>
						{pluginMatches.map((section) => {
							const active = activeSection === section.id;
							return (
								<button
									key={section.id}
									type="button"
									aria-current={active ? "page" : undefined}
									data-active={active || undefined}
									onClick={() => onSelect(`codework://settings/${section.id}`)}
									className={navigationRow}
								>
									<span className="truncate">{section.title}</span>
								</button>
							);
						})}
					</div>
				)}
				{matches.length === 0 && pluginMatches.length === 0 && (
					<p className="px-2 py-2 text-xs wrap-anywhere text-ink-muted">No settings match “{query}”</p>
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
	useLayoutEffect(() => {
		viewport.current?.scrollTo({ top: 0 });
	}, [section, rest]);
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
				description="Connect model providers using OAuth, API keys, or environment variables on your machine."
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
				emptyTitle="No integrations available yet"
				emptyDescription="Apps and command-line tools will appear here as they become available."
			/>
		);
	} else if (section === "connect") {
		content = <DesktopConnectSettings />;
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
		content = <AppearanceSettings />;
	}

	return (
		<SettingsNavContext.Provider value={navValue}>
			<div data-slot="settings-screen" className="cw-shell">
				<header
					style={{ height: "var(--cw-titlebar-height)" }}
					className="box-content flex shrink-0 items-center border-b border-edge bg-[var(--cw-desktop)] pr-3 select-none [-webkit-app-region:drag]"
				>
					<div
						style={{ width: sidebarWidth }}
						className={`flex h-full shrink-0 items-center justify-end gap-0.5 border-r border-edge pr-[var(--cw-space-2)] ${isMacElectron ? "pl-[88px]" : "pl-[var(--cw-space-3)]"}`}
					>
						<button
							type="button"
							aria-label="Back"
							title="Back"
							disabled={!canGoBack}
							onClick={onBack}
							className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] disabled:pointer-events-none disabled:opacity-35"
						>
							<ChevronLeft size={16} aria-hidden />
						</button>
						<button
							type="button"
							aria-label="Forward"
							title="Forward"
							disabled={!canGoForward}
							onClick={onForward}
							className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)] disabled:pointer-events-none disabled:opacity-35"
						>
							<ChevronRight size={16} aria-hidden />
						</button>
					</div>
					<div className="min-w-10 flex-1" />
					<button
						type="button"
						aria-label="Close settings"
						title="Close Settings"
						onClick={onClose}
						className="inline-flex size-8 items-center justify-center rounded-[var(--cw-radius-sm)] text-[var(--cw-ink-muted)] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
					>
						<X size={16} aria-hidden />
					</button>
				</header>
				<div className="cw-workspace-body">
					<SettingsSidebar activeSection={section} onSelect={onNavigate} onClose={onClose} />
					<div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
						<main
							ref={viewport}
							className="cw-pane-sheet min-h-0 min-w-0 flex-1 overflow-auto [scrollbar-gutter:stable]"
						>
							<div className="flex min-h-full flex-col">{content}</div>
						</main>
					</div>
				</div>
			</div>
		</SettingsNavContext.Provider>
	);
}
