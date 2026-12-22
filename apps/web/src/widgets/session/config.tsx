import type { SettingsFile } from "@codeworksh/contract";
import { Input, Textarea } from "@codeworksh/ui";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Cause, Option, Predicate } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { createContext, type ReactNode, useContext, useId, useState } from "react";

import { ModelPicker, ThinkingPicker } from "@/components/model";
import { infoAtom } from "../../kernel/host-info";
import { Server } from "../../kernel/rpc";
import { codeworkKey } from "../../kernel/servers";
import { tilde } from "../../shell/paths";
import { failed } from "../threads/common";

type File = "settings" | "mcp";

/** Settings reads refresh after every write; so does what they feed, such as the model list. */
const keys = ["settings", ...codeworkKey];

/**
 * The machine whose files these are: a project's settings live on the machine the project is on, and
 * so do the user settings its sessions read there. None is the default machine.
 */
export const SettingsMachine = createContext<string | undefined>(undefined);

const on = (machineId: string | undefined) => (machineId === undefined ? {} : { machineId });

/** One file, keyed `[machineId, projectId, file]`; no project id is the user's file. */
const fileKey = (machineId: string | undefined, projectId: string | undefined, file: File) =>
	JSON.stringify([machineId ?? null, projectId ?? null, file]);
const fileAtom = Atom.family((key: string) => {
	const [machineId, projectId, file] = JSON.parse(key) as [string | null, string | null, File];
	return Server.query(
		"settings.read",
		{ ...on(machineId ?? undefined), ...(projectId === null ? {} : { projectId }), file },
		{ reactivityKeys: keys },
	);
});
const setAtom = Server.mutation("settings.set");
const writeAtom = Server.mutation("settings.write");

export const useSettingsFile = (projectId: string | undefined, file: File) => {
	const result = useAtomValue(fileAtom(fileKey(useContext(SettingsMachine), projectId, file)));
	return AsyncResult.isSuccess(result) ? result.value : undefined;
};
const useFile = useSettingsFile;

/** Sets one value in a user or project file; a refusal is a toast, and the page keeps showing the file. */
export const useSettingsSet = (projectId: string | undefined, file: File) => {
	const set = useAtomSet(setAtom, { mode: "promise" });
	const machineId = useContext(SettingsMachine);
	return (at: readonly [string | number, ...Array<string | number>], value?: unknown) =>
		set({
			payload: {
				...on(machineId),
				...(projectId === undefined ? {} : { projectId }),
				file,
				at,
				...(value === undefined ? {} : { value }),
			},
			reactivityKeys: keys,
		}).catch((error: unknown) => {
			failed(error);
			throw error;
		});
};
const useSet = (projectId: string, file: File) => useSettingsSet(projectId, file);

export const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
	Predicate.isObject(value) && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const record = asRecord;

/** A section heading as Linear sets one, a step quieter: medium weight, in line with its rows' text. */
export function Section(props: {
	readonly title: string;
	/** How many things the section lists, after its title; nothing when none. */
	readonly count?: number;
	/** One quiet line under the title. */
	readonly description?: ReactNode;
	/** A quiet link at the heading's end, to where the section's things are made. */
	readonly action?: ReactNode;
	readonly children: ReactNode;
}) {
	const { title, children } = props;
	const heading = (
		<div className="flex min-w-0 flex-col gap-0.5">
			<h2 className="flex min-w-0 items-center px-4 text-[14px]/5 font-medium text-ink">
				<span className="truncate">{title}</span>
				{props.count !== undefined && props.count > 0 && (
					<span className="shrink-0 whitespace-pre text-ink-muted tabular-nums"> · {props.count}</span>
				)}
			</h2>
			{props.description !== undefined && (
				<p className="px-4 text-xs text-pretty text-ink-muted">{props.description}</p>
			)}
		</div>
	);
	return (
		<section className="flex flex-col gap-2.5">
			{props.action === undefined ? (
				heading
			) : (
				<div className="flex items-center justify-between gap-4 pr-2">
					{heading}
					{props.action}
				</div>
			)}
			<div className="flex flex-col divide-y divide-edge/60 overflow-hidden rounded-lg border border-edge/60">
				{children}
			</div>
		</section>
	);
}

/**
 * One setting: its name in regular weight, so the section heading above stays the step up, and a
 * muted line under it. The control sits at the end.
 */
export function Row(props: {
	readonly title: ReactNode;
	readonly description?: ReactNode;
	/** The description is a path, cut from its start: the last parts tell folders apart. */
	readonly path?: boolean;
	/** Let descriptions wrap and stack the field below them in a narrow pane. */
	readonly wrap?: boolean;
	/** The id of the field this row sets: its name becomes that field's label. */
	readonly htmlFor?: string;
	readonly children?: ReactNode;
}) {
	const Title = props.htmlFor === undefined ? "span" : "label";
	return (
		<div
			className={`flex min-h-15 px-4 py-3 ${props.wrap ? "flex-col gap-2 @min-[560px]:flex-row @min-[560px]:items-center @min-[560px]:gap-4" : "items-center gap-4"}`}
		>
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<Title htmlFor={props.htmlFor} className="flex min-w-0 items-center gap-2 truncate">
					{props.title}
				</Title>
				{props.description !== undefined && (
					<span
						className={`min-w-0 text-xs text-ink-muted ${props.wrap ? "text-pretty wrap-anywhere" : "truncate"} ${props.path === true ? "text-left [direction:rtl]" : ""}`}
					>
						{props.description}
					</span>
				)}
			</div>
			{props.children}
		</div>
	);
}

/** A category beside a row's name: where a server comes from, which checkout a folder is. */
export function Tag({ children }: { readonly children: string }) {
	return (
		<span className="inline-flex h-4.5 shrink-0 items-center rounded-sm bg-ink/6 px-1.5 text-2xs text-ink-muted">
			{children}
		</span>
	);
}

/** `path` with its machine's home folder as `~`, once that machine's server has said where home is. */
export const useTilde = () => {
	const info = useAtomValue(infoAtom(useContext(SettingsMachine) ?? ""));
	const home = AsyncResult.isSuccess(info) ? info.value.home : undefined;
	return (path: string) => tilde(path, home);
};

/** The model new sessions in this project start on, and how often a failed request is tried again. */
export function General({ projectId, hostDir }: { readonly projectId: string; readonly hostDir: string }) {
	const machineId = useContext(SettingsMachine);
	const settings = useFile(projectId, "settings");
	const set = useSet(projectId, "settings");
	const retry = record(record(settings?.value).retry);
	const retries = retry.maxRetries;
	const retriesId = useId();
	return (
		<Section title="General">
			<Row title="Default Model" description="New sessions start on it">
				<div className="flex shrink-0 items-center gap-1">
					<ModelPicker
						hostDir={hostDir}
						machineId={machineId}
						value={undefined}
						onChange={(model) =>
							void set(["model", "provider"], model.provider).then(() => set(["model", "id"], model.id))
						}
					/>
					<ThinkingPicker
						hostDir={hostDir}
						machineId={machineId}
						model={undefined}
						value={undefined}
						onChange={(level) => void set(["model", "thinkingLevel"], level)}
					/>
				</div>
			</Row>
			<Row title="Retries" description="Attempts after a failed request" htmlFor={retriesId}>
				<Count
					// Keyed, so a saved value replaces what was typed.
					key={String(retries)}
					id={retriesId}
					value={typeof retries === "number" ? retries : undefined}
					inherited={settings?.inherited?.retry.maxRetries}
					onCommit={(next) =>
						// Clearing the last retry key takes the empty `retry` block with it.
						void (
							next === undefined && Object.keys(retry).every((key) => key === "maxRetries")
								? set(["retry"])
								: set(["retry", "maxRetries"], next)
						).catch(() => undefined)
					}
				/>
			</Row>
		</Section>
	);
}

/** What a count setting accepts, as the settings schema checks it: a whole number, 0 or more. */
const count = /^\d+$/;

/**
 * A count the project sets, saved on Enter or leaving it. Empty means the project sets none: the value
 * it then inherits shows as the placeholder. A typo is held and flagged until it is fixed, not saved.
 */
function Count(props: {
	readonly id: string;
	readonly value: number | undefined;
	readonly inherited: number | undefined;
	readonly onCommit: (value: number | undefined) => void;
}) {
	const saved = props.value === undefined ? "" : String(props.value);
	const [draft, setDraft] = useState(saved);
	const [invalid, setInvalid] = useState(false);
	const valid = (text: string) => text === "" || count.test(text);
	const commit = () => {
		const trimmed = draft.trim();
		if (!valid(trimmed)) return setInvalid(true);
		const next = trimmed === "" ? undefined : Number(trimmed);
		if (next === props.value) return setDraft(saved);
		props.onCommit(next);
	};
	return (
		<div className="flex shrink-0 items-center gap-2">
			{invalid && (
				<span id={`${props.id}-error`} className="text-xs text-destructive">
					Whole number, 0 or more
				</span>
			)}
			<Input
				id={props.id}
				// Text, not `number`: a number field reads "1e" as empty, which here means "remove the setting".
				type="text"
				inputMode="numeric"
				pattern="[0-9]*"
				autoComplete="off"
				spellCheck={false}
				placeholder={props.inherited === undefined ? undefined : String(props.inherited)}
				aria-invalid={invalid}
				aria-describedby={invalid ? `${props.id}-error` : undefined}
				value={draft}
				onChange={(event) => {
					setDraft(event.target.value);
					// Once flagged, the flag clears the moment the value is fixed.
					if (invalid && valid(event.target.value.trim())) setInvalid(false);
				}}
				onBlur={commit}
				onKeyDown={(event) => {
					if (event.key === "Enter") event.currentTarget.blur();
					if (event.key === "Escape") {
						// Puts the saved value back; the settings stay open.
						event.preventDefault();
						setDraft(saved);
						setInvalid(false);
					}
				}}
				className="h-7 w-20 px-2 text-right text-xs tabular-nums sm:h-7"
			/>
		</div>
	);
}

export function Files({ projectId, hostDir }: { readonly projectId: string; readonly hostDir: string }) {
	return (
		<Section title="Advanced">
			<FileRow projectId={projectId} hostDir={hostDir} file="settings" />
			<FileRow projectId={projectId} hostDir={hostDir} file="mcp" />
		</Section>
	);
}

/** Your own mcp.json, which every project's sessions read under theirs, on `machineId`. */
export function UserMcpFile({ machineId }: { readonly machineId: string | undefined }) {
	return (
		<SettingsMachine.Provider value={machineId}>
			<FileRow file="mcp" />
		</SettingsMachine.Provider>
	);
}

const nameOf = (path: string) => path.split("/").at(-1) ?? path;

/** What each file holds, as its row says it. */
const purposes: Record<File, string> = { settings: "Default model, plugins and retries", mcp: "MCP servers" };

/** A settings file: a project's with `projectId` (under `hostDir`), else the user's. */
function FileRow(props: { readonly projectId?: string; readonly hostDir?: string; readonly file: File }) {
	const { projectId, file } = props;
	const current = useFile(projectId, file);
	const shorten = useTilde();
	const [open, setOpen] = useState(false);
	if (current === undefined) return null;
	// A file above the host directory belongs to an outer project, and that is worth seeing before editing.
	const outside = props.hostDir !== undefined && !current.path.startsWith(`${props.hostDir}/`);
	return (
		<div className="flex flex-col">
			<Row
				title={<span title={current.path}>{nameOf(current.path)}</span>}
				path={current.error === undefined && outside}
				description={
					current.error !== undefined ? (
						<span className="text-destructive">{current.error}</span>
					) : outside ? (
						<bdi title={current.path}>{shorten(current.path)}</bdi>
					) : (
						purposes[file]
					)
				}
			>
				{!open && (
					<button
						type="button"
						onClick={() => setOpen(true)}
						className="h-7 shrink-0 rounded-md border border-edge/60 px-2.5 text-xs outline-none transition-[background-color,scale] duration-150 ease-out hover:bg-ink/6 focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97]"
					>
						Edit
					</button>
				)}
			</Row>
			{open && <Editor projectId={projectId} file={file} current={current} onClose={() => setOpen(false)} />}
		</div>
	);
}

/** The file as text. Saved only if nobody changed it meanwhile; a refusal keeps what was typed. */
function Editor(props: {
	readonly projectId: string | undefined;
	readonly file: File;
	readonly current: SettingsFile;
	readonly onClose: () => void;
}) {
	const write = useAtomSet(writeAtom, { mode: "promiseExit" });
	const machineId = useContext(SettingsMachine);
	const refresh = useAtomRefresh(fileAtom(fileKey(machineId, props.projectId, props.file)));
	// The text and the version it was started from, so a reload can start over.
	const [base, setBase] = useState(props.current);
	const [draft, setDraft] = useState(props.current.source);
	const [problem, setProblem] = useState<{ readonly message: string; readonly conflict: boolean }>();
	const [saving, setSaving] = useState(false);
	// A reload waits for the file read again, then starts over from it.
	const [reloading, setReloading] = useState(false);
	if (reloading && props.current.version !== base.version) {
		setReloading(false);
		setBase(props.current);
		setDraft(props.current.source);
		setProblem(undefined);
	}
	const save = async () => {
		setSaving(true);
		const exit = await write({
			payload: {
				...on(machineId),
				...(props.projectId === undefined ? {} : { projectId: props.projectId }),
				file: props.file,
				source: draft,
				version: base.version,
			},
			reactivityKeys: keys,
		});
		setSaving(false);
		if (exit._tag === "Success") return props.onClose();
		const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
		if (error?._tag === "Server.SettingsConflict")
			return setProblem({ message: "Changed on disk since you opened it.", conflict: true });
		setProblem({ message: error !== undefined && "message" in error ? error.message : "Not Saved", conflict: false });
	};
	return (
		<div className="flex flex-col gap-2 border-t border-edge/60 p-4">
			<Textarea
				aria-label={nameOf(props.current.path)}
				value={draft}
				spellCheck={false}
				autoFocus
				onChange={(event) => setDraft(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
						event.preventDefault();
						void save();
					}
					if (event.key === "Escape") {
						// The editor closes, not the settings page.
						event.preventDefault();
						props.onClose();
					}
				}}
				placeholder="{}"
				className="min-h-64 p-3 font-mono text-xs/5 [tab-size:2]"
			/>
			<div className="flex items-center gap-2">
				<span className="min-w-0 flex-1 truncate text-xs text-destructive" title={problem?.message}>
					{problem?.message}
				</span>
				{problem?.conflict === true && (
					<FooterButton
						onClick={() => {
							setReloading(true);
							refresh();
						}}
					>
						Reload
					</FooterButton>
				)}
				<FooterButton onClick={props.onClose}>Cancel</FooterButton>
				<FooterButton primary disabled={saving || draft === base.source} onClick={() => void save()}>
					Save
				</FooterButton>
			</div>
		</div>
	);
}

function FooterButton(props: {
	readonly children: string;
	readonly onClick: () => void;
	readonly primary?: boolean;
	readonly disabled?: boolean;
}) {
	return (
		<button
			type="button"
			disabled={props.disabled}
			onClick={props.onClick}
			className={`h-7 shrink-0 rounded-md px-2.5 text-xs outline-none transition-[background-color,scale,opacity] duration-150 ease-out focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 ${
				props.primary === true
					? "bg-primary text-primary-foreground hover:bg-primary/90"
					: "border border-edge/60 hover:bg-ink/6"
			}`}
		>
			{props.children}
		</button>
	);
}
