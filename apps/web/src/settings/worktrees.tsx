import type { WorktreeBaseRef } from "@codeworksh/contract";
import { useId } from "react";

import { cn } from "@/lib/utils";
import { asRecord, SettingsMachine, useSettingsFile, useSettingsSet, useTilde } from "../widgets/session/config";
import { Group, Page, Row, SavingInput, Section } from "./blocks";

/**
 * Application-level Worktree defaults: a UI facade over `<home>/settings.jsonc` (`worktree.*`).
 * Every option here also works via the `codework` CLI; project `.codework/settings.jsonc` can
 * override everything except `worktree.directory`.
 */
export function WorktreesSettings() {
	return (
		<SettingsMachine.Provider value={undefined}>
			<Content />
		</SettingsMachine.Provider>
	);
}

function Content() {
	const settings = useSettingsFile(undefined, "settings");
	const set = useSettingsSet(undefined, "settings");
	const shorten = useTilde();
	const cfg = asRecord(asRecord(settings?.value).worktree);
	const inherited = settings?.inherited?.worktree;

	const dirId = useId();
	const prefixId = useId();
	const includeId = useId();
	const setupId = useId();
	const archiveId = useId();

	const directory = typeof cfg.directory === "string" ? cfg.directory : "";
	const branchPrefix = typeof cfg.branchPrefix === "string" ? cfg.branchPrefix : "";
	const baseRef: WorktreeBaseRef = cfg.baseRef === "head" ? "head" : (inherited?.baseRef ?? "fresh");
	const includeValue = Array.isArray(cfg.include)
		? cfg.include.filter((item): item is string => typeof item === "string").join(", ")
		: "";
	const setup = typeof cfg.setup === "string" ? cfg.setup : "";
	const archive = typeof cfg.archive === "string" ? cfg.archive : "";

	const updateKey = (key: string, value: unknown) => {
		if (value === undefined) {
			const remaining = Object.keys(cfg).filter((k) => k !== key);
			return (remaining.length === 0 ? set(["worktree"]) : set(["worktree", key])).catch(() => undefined);
		}
		return set(["worktree", key], value).catch(() => undefined);
	};

	return (
		<Page
			title="Worktrees"
			description={
				<>
					Default git worktree settings stored in{" "}
					<code className="rounded bg-selection px-1 py-0.5 font-mono text-xs">
						{settings?.path ? shorten(settings.path) : "~/.codework/settings.jsonc"}
					</code>
					. Shared across the Desktop app and CLI.
				</>
			}
		>
			<Section
				title="Storage & Naming"
				description="Where isolated worktrees are created and how new branches are named"
			>
				<Group>
					<Row
						title="Worktrees Root Directory"
						description="Host folder for created worktrees. User-level only (cannot be overridden by project settings)."
					>
						<SavingInput
							key={`dir:${directory}`}
							id={dirId}
							label="Worktrees Root Directory"
							value={directory}
							placeholder={inherited?.directory ? shorten(inherited.directory) : "~/.codework/worktrees"}
							title={directory || inherited?.directory}
							className="h-8 w-full font-mono text-xs @min-[560px]:w-72"
							onCommit={(next) => void updateKey("directory", next === "" ? undefined : next)}
						/>
					</Row>
					<Row
						title="Branch Prefix"
						description="Prepended to new worktree branches (e.g. codework/add-search). Names containing / are kept verbatim."
					>
						<SavingInput
							key={`prefix:${branchPrefix}`}
							id={prefixId}
							label="Branch Prefix"
							value={branchPrefix}
							placeholder={inherited?.branchPrefix ?? "codework"}
							className="h-8 w-full font-mono text-xs @min-[560px]:w-48"
							onCommit={(next) => void updateKey("branchPrefix", next === "" ? undefined : next)}
						/>
					</Row>
					<Row
						title="Default Base Ref"
						description="Branch new worktrees from the repository default branch (fresh) or your current HEAD (head)."
					>
						<div className="inline-flex shrink-0 items-center rounded-md border border-edge bg-frame p-0.5">
							{(["fresh", "head"] as const).map((option) => (
								<button
									key={option}
									type="button"
									onClick={() => void updateKey("baseRef", option)}
									className={cn(
										"h-7 rounded-sm px-3 text-xs font-medium transition-colors",
										baseRef === option ? "bg-selection-strong text-ink" : "text-ink-muted hover:text-ink",
									)}
								>
									{option}
								</button>
							))}
						</div>
					</Row>
				</Group>
			</Section>

			<Section
				title="Files & Lifecycle Hooks"
				description="Copied files and shell scripts run with $CODEWORK_WORKTREE_PATH, $CODEWORK_WORKTREE_ROOT, $CODEWORK_WORKTREE_NAME, $CODEWORK_WORKTREE_BRANCH, and $CODEWORK_WORKTREE_BASE_BRANCH"
			>
				<Group>
					<Row
						title="Include Patterns"
						description="Comma-separated gitignored files copied into new worktrees (merged with project .worktreeinclude)."
					>
						<SavingInput
							key={`include:${includeValue}`}
							id={includeId}
							label="Include Patterns"
							value={includeValue}
							placeholder=".env.local, .env.*"
							className="h-8 w-full font-mono text-xs @min-[560px]:w-72"
							onCommit={(next) => {
								const list = next
									.split(",")
									.map((item) => item.trim())
									.filter(Boolean);
								void updateKey("include", list.length === 0 ? undefined : list);
							}}
						/>
					</Row>
					<Row
						title="Setup Script"
						description="Command run automatically inside a newly created worktree (e.g. installing dependencies)."
					>
						<SavingInput
							key={`setup:${setup}`}
							id={setupId}
							label="Setup Script"
							value={setup}
							placeholder="pnpm install"
							className="h-8 w-full font-mono text-xs @min-[560px]:w-72"
							onCommit={(next) => void updateKey("setup", next === "" ? undefined : next)}
						/>
					</Row>
					<Row
						title="Archive Script"
						description="Command run before a worktree is removed (e.g. cleaning up local services or caches)."
					>
						<SavingInput
							key={`archive:${archive}`}
							id={archiveId}
							label="Archive Script"
							value={archive}
							placeholder="Optional cleanup command"
							className="h-8 w-full font-mono text-xs @min-[560px]:w-72"
							onCommit={(next) => void updateKey("archive", next === "" ? undefined : next)}
						/>
					</Row>
				</Group>
			</Section>
		</Page>
	);
}
