import type { WorktreeBaseRef, WorktreeDefaultMode } from "@codeworksh/contract";
import { useId } from "react";

import { WorktreeBasePicker, WorktreeDefaultModePicker, worktreeInputClass as inputClass } from "@/components/worktree";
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
	const defaultDirectory = inherited?.directory ? shorten(inherited.directory) : "~/.codework/worktrees";
	const branchPrefix = typeof cfg.branchPrefix === "string" ? cfg.branchPrefix : "";
	const baseRef: WorktreeBaseRef =
		cfg.baseRef === "current" || cfg.baseRef === "default" ? cfg.baseRef : (inherited?.baseRef ?? "default");
	const defaultMode: WorktreeDefaultMode =
		cfg.defaultMode === "worktree" || cfg.defaultMode === "local"
			? cfg.defaultMode
			: (inherited?.defaultMode ?? "local");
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
					Git worktree defaults for Desktop and the CLI. Saved in{" "}
					<code title={settings?.path} className="rounded bg-selection px-1 py-0.5 font-mono text-xs">
						settings.jsonc
					</code>
					.
				</>
			}
		>
			<Section title="Storage & Naming" description="Choose where to store worktrees and how to name new branches.">
				<Group>
					<Row
						htmlFor={dirId}
						title="Worktrees Root Directory"
						description="Shared by all projects on this machine."
					>
						<SavingInput
							key={`dir:${directory}`}
							id={dirId}
							label="Worktrees Root Directory"
							value={directory}
							placeholder={
								defaultDirectory.length > 29
									? `…/${defaultDirectory.split("/").slice(-2).join("/")}`
									: defaultDirectory
							}
							title={directory || inherited?.directory}
							className={`${inputClass} text-ellipsis`}
							onCommit={(next) => void updateKey("directory", next === "" ? undefined : next)}
						/>
					</Row>
					<Row
						htmlFor={prefixId}
						title="Branch Prefix"
						description="Added to branch names unless they contain a slash."
					>
						<SavingInput
							key={`prefix:${branchPrefix}`}
							id={prefixId}
							label="Branch Prefix"
							value={branchPrefix}
							placeholder={inherited?.branchPrefix ?? "codework"}
							className={inputClass}
							onCommit={(next) => void updateKey("branchPrefix", next === "" ? undefined : next)}
						/>
					</Row>
					<Row title="Default Mode" description="Start new sessions in the current checkout or a new worktree.">
						<WorktreeDefaultModePicker
							value={defaultMode}
							onChange={(next) => void updateKey("defaultMode", next)}
						/>
					</Row>
					<Row
						title="Default Base"
						description="Default Branch uses the repository default. Current Branch uses your active checkout."
					>
						<WorktreeBasePicker value={baseRef} onChange={(next) => void updateKey("baseRef", next)} />
					</Row>
				</Group>
			</Section>

			<Section
				title="Files & Lifecycle Hooks"
				description="Scripts can use $CODEWORK_WORKTREE_* variables for paths and branch names."
			>
				<Group>
					<Row
						htmlFor={includeId}
						title="Include Patterns"
						description="Copy ignored files matching these comma-separated patterns and the project’s .worktreeinclude."
					>
						<SavingInput
							key={`include:${includeValue}`}
							id={includeId}
							label="Include Patterns"
							value={includeValue}
							placeholder=".env.local, config/*.json"
							className={inputClass}
							onCommit={(next) => {
								const list = next
									.split(",")
									.map((item) => item.trim())
									.filter(Boolean);
								void updateKey("include", list.length === 0 ? undefined : list);
							}}
						/>
					</Row>
					<Row htmlFor={setupId} title="Setup Script" description="Runs inside each new worktree.">
						<SavingInput
							key={`setup:${setup}`}
							id={setupId}
							label="Setup Script"
							value={setup}
							placeholder="pnpm install"
							className={inputClass}
							onCommit={(next) => void updateKey("setup", next === "" ? undefined : next)}
						/>
					</Row>
					<Row htmlFor={archiveId} title="Archive Script" description="Runs before a worktree is removed.">
						<SavingInput
							key={`archive:${archive}`}
							id={archiveId}
							label="Archive Script"
							value={archive}
							placeholder="pnpm run cleanup"
							className={inputClass}
							onCommit={(next) => void updateKey("archive", next === "" ? undefined : next)}
						/>
					</Row>
				</Group>
			</Section>
		</Page>
	);
}
