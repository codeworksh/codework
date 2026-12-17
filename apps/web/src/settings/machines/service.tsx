import { shellQuoted } from "@codeworksh/schema/shell";
import { RotateCcw } from "lucide-react";
import { useAtomSet } from "@effect/atom-react";
import { type CliAction, type CliChannel, type LocalServerStatus, type ServerUpdate } from "@codeworksh/contract";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import { BusyLabel } from "@/components/busy";
import { CopyCommand } from "@/components/copyable";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@codeworksh/ui";
import { Button } from "@codeworksh/ui";
import { messageOf } from "@/lib/utils";
import { cleanupStoreAtom, installAtom, serviceAtom, setCliChannelAtom, updateAtom } from "../../kernel/servers";
import { SavingInput } from "../blocks";

/** The pieces of this machine's CodeWork server that its page and Setup share. */

type Tone = "success" | "warning" | "danger" | "info" | "muted";

const TONES: Record<Tone, string> = {
	success: "bg-success/15 text-success",
	warning: "bg-warning/15 text-warning",
	danger: "bg-destructive/15 text-destructive",
	info: "bg-info/15 text-info",
	muted: "bg-ink/8 text-ink-muted",
};

/** A small coloured pill: a server's state, or a fixed fact such as "Default". */
export const Badge = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
	<span className={`shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium ${TONES[tone]}`}>{children}</span>
);

/**
 * Starts, restarts or stops a server through its CLI.
 * `act` resolves to whether it worked; the app server checks the servers again either way.
 */
export function useServerAction() {
	const service = useAtomSet(serviceAtom, { mode: "promise" });
	const [running, setRunning] = useState<CliAction | null>(null);
	const [error, setError] = useState<string | null>(null);
	const act = (id: string, action: CliAction) => {
		if (running !== null) return Promise.resolve(false);
		setError(null);
		setRunning(action);
		return service({ payload: { id, action } })
			.then(
				() => true,
				(cause: unknown) => {
					setError(messageOf(cause));
					return false;
				},
			)
			.finally(() => setRunning(null));
	};
	return { running, error, act };
}

const parseSemver = (version: string) => {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(version.trim());
	if (match === null) return undefined;
	return {
		core: [Number(match[1]), Number(match[2]), Number(match[3])] as const,
		pre: match[4],
	};
};

/** Whether `candidate` is strictly newer than `current` (semver core + prerelease). */
function isNewerVersion(candidate: string, current: string): boolean {
	const a = parseSemver(candidate);
	const b = parseSemver(current);
	if (a === undefined || b === undefined) return false;
	for (let i = 0; i < 3; i++) {
		if (a.core[i]! !== b.core[i]!) return a.core[i]! > b.core[i]!;
	}
	if (a.pre === b.pre) return false;
	if (a.pre === undefined) return true;
	if (b.pre === undefined) return false;
	return a.pre.localeCompare(b.pre, "en", { numeric: true }) > 0;
}

/** Whether the installed CLI build comes from a different release channel than `channel`. */
export function isChannelMismatch(installed: string | undefined, channel: CliChannel): boolean {
	if (installed === undefined) return false;
	const isDevBuild = /-dev\./i.test(installed);
	return channel === "dev" ? !isDevBuild : isDevBuild;
}

/** Whether a CLI startup error indicates the local SQLite store has newer migrations than the CLI supports. */
export function isDatabaseNewerError(message: string | null): boolean {
	if (message === null) return false;
	return /migrations this version of codework does not support|cleanup store/i.test(message);
}

const CLI_CHANNELS: ReadonlyArray<{ readonly id: CliChannel; readonly label: string }> = [
	{ id: "dev", label: "Dev" },
	{ id: "latest", label: "Latest" },
];

const segmentedButton = (active: boolean) =>
	`relative inline-flex h-7 items-center justify-center rounded-md px-2.5 text-xs font-medium transition-[background-color,color,box-shadow,transform] duration-150 ease-(--ease-out) outline-none before:absolute before:inset-x-0 before:-inset-y-1.5 before:content-[''] focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none motion-reduce:active:scale-100 ${
		active ? "bg-frame-top text-ink shadow-xs" : "text-ink-muted hover:text-ink"
	}`;

/**
 * Segmented Dev / Latest CLI channel selector. Switching down from Dev to Latest while a CLI is already
 * installed prompts first so the user knows an older CLI may reject a newer local store.
 */
export function CliChannelSelector({
	channel,
	hasInstalledCli,
	labelId,
}: {
	readonly channel: CliChannel;
	readonly hasInstalledCli: boolean;
	readonly labelId?: string;
}) {
	const setCliChannel = useAtomSet(setCliChannelAtom, { mode: "promise" });
	const [saving, setSaving] = useState(false);
	const [confirmDowngrade, setConfirmDowngrade] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

	const apply = (next: CliChannel) => {
		setSaving(true);
		setError(null);
		return setCliChannel({ payload: { channel: next } })
			.then(
				() => {
					setConfirmDowngrade(false);
				},
				(cause: unknown) => {
					setError(messageOf(cause));
				},
			)
			.finally(() => setSaving(false));
	};

	const select = (next: CliChannel) => {
		if (next === channel || saving) return;
		if (channel === "dev" && next === "latest" && hasInstalledCli) {
			setError(null);
			setConfirmDowngrade(true);
			return;
		}
		void apply(next);
	};

	const onKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
		if (saving) return;
		let targetIndex: number | undefined;
		if (event.key === "ArrowRight" || event.key === "ArrowDown") {
			targetIndex = (index + 1) % CLI_CHANNELS.length;
		} else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
			targetIndex = (index - 1 + CLI_CHANNELS.length) % CLI_CHANNELS.length;
		} else if (event.key === "Home") {
			targetIndex = 0;
		} else if (event.key === "End") {
			targetIndex = CLI_CHANNELS.length - 1;
		}
		if (targetIndex === undefined) return;
		event.preventDefault();
		const target = CLI_CHANNELS[targetIndex];
		if (target === undefined) return;
		buttonRefs.current[targetIndex]?.focus();
		select(target.id);
	};

	return (
		<>
			<div className="flex shrink-0 flex-col items-start gap-1 @min-[560px]:items-end">
				<div
					role="radiogroup"
					aria-label={labelId === undefined ? "CLI Channel" : undefined}
					aria-labelledby={labelId}
					className="inline-flex items-center gap-0.5 rounded-lg bg-selection p-0.5"
				>
					{CLI_CHANNELS.map((option, index) => {
						const active = channel === option.id;
						return (
							<button
								key={option.id}
								ref={(node) => {
									buttonRefs.current[index] = node;
								}}
								type="button"
								role="radio"
								aria-checked={active}
								tabIndex={active ? 0 : -1}
								disabled={saving}
								onClick={() => select(option.id)}
								onKeyDown={(event) => onKeyDown(index, event)}
								className={segmentedButton(active)}
							>
								{option.label}
							</button>
						);
					})}
				</div>
				{error !== null && !confirmDowngrade && (
					<span role="alert" className="text-xs text-destructive">
						{error}
					</span>
				)}
			</div>
			<AlertDialog
				open={confirmDowngrade}
				onOpenChange={(open) => {
					if (open || saving) return;
					setConfirmDowngrade(false);
					setError(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle className="text-balance">Switch CLI Channel to Latest?</AlertDialogTitle>
						<AlertDialogDescription>
							Latest installs the stable CLI release. If Dev already migrated your local store, an older CLI
							won’t start until you switch back to Dev or reset the local store.
						</AlertDialogDescription>
						{error !== null && (
							<p role="alert" className="text-xs text-destructive">
								{error}
							</p>
						)}
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={saving}>Cancel</AlertDialogCancel>
						<AlertDialogAction
							disabled={saving}
							onClick={(event) => {
								event.preventDefault();
								void apply("latest");
							}}
						>
							<BusyLabel busy={saving} idle="Switch to Latest" working="Switching…" />
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}

/**
 * Recovery actions shown when starting the local CLI fails because the SQLite store has newer migrations
 * than the installed CLI supports: either switch back to Dev (non-destructive) or reset the local store.
 */
export function StoreRecoveryActions({
	serverId,
	cliChannel,
	onRecovered,
}: {
	readonly serverId: string;
	readonly cliChannel: CliChannel;
	readonly onRecovered?: () => void;
}) {
	const setCliChannel = useAtomSet(setCliChannelAtom, { mode: "promise" });
	const install = useAtomSet(installAtom, { mode: "promise" });
	const cleanupStore = useAtomSet(cleanupStoreAtom, { mode: "promise" });
	const [busy, setBusy] = useState<"dev" | "reset" | null>(null);
	const [confirmReset, setConfirmReset] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const switchToDev = () => {
		setBusy("dev");
		setError(null);
		setCliChannel({ payload: { channel: "dev" } })
			.then(() => install({ payload: { id: serverId } }))
			.then(() => onRecovered?.())
			.catch((cause: unknown) => setError(messageOf(cause)))
			.finally(() => setBusy(null));
	};

	const resetStore = () => {
		setBusy("reset");
		setError(null);
		cleanupStore({ payload: { id: serverId } })
			.then(() => {
				setConfirmReset(false);
				onRecovered?.();
			})
			.catch((cause: unknown) => setError(messageOf(cause)))
			.finally(() => setBusy(null));
	};

	return (
		<>
			<span className="flex flex-col gap-1.5 pt-1">
				<span className="flex flex-wrap items-center gap-2">
					{cliChannel !== "dev" && (
						<Button size="sm" variant="secondary" disabled={busy !== null} onClick={switchToDev}>
							<BusyLabel busy={busy === "dev"} idle="Switch Back to Dev" working="Switching…" />
						</Button>
					)}
					<Button
						size="sm"
						variant="outline"
						className="text-destructive hover:text-destructive"
						disabled={busy !== null}
						onClick={() => {
							setError(null);
							setConfirmReset(true);
						}}
					>
						Reset Local Store…
					</Button>
				</span>
				{error !== null && !confirmReset && (
					<span role="alert" className="text-xs text-destructive">
						{error}
					</span>
				)}
			</span>
			<AlertDialog
				open={confirmReset}
				onOpenChange={(open) => {
					if (open || busy === "reset") return;
					setConfirmReset(false);
					setError(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle className="text-balance">Reset Local Store?</AlertDialogTitle>
						<AlertDialogDescription>
							This deletes your local SQLite store (sessions, threads, and backups) using{" "}
							<code className="font-mono text-ink">codework cleanup store --force</code> and restarts the server.
							Your credentials, settings, and machine identity stay intact.
						</AlertDialogDescription>
						{error !== null && (
							<p role="alert" className="text-xs text-destructive">
								{error}
							</p>
						)}
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={busy === "reset"}>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={busy === "reset"}
							onClick={(event) => {
								event.preventDefault();
								resetStore();
							}}
						>
							<BusyLabel busy={busy === "reset"} idle="Reset Local Store" working="Resetting…" />
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}

/** The running server's version when one answers, else the installed CLI's, plus any available update. */
export function versionOf({ cli, latestCliVersion, server }: LocalServerStatus): {
	readonly running: string | undefined;
	readonly installed: string | undefined;
	readonly shown: string | undefined;
	readonly update: string | undefined;
} {
	const running = "version" in server ? server.version : undefined;
	const installed = cli !== null && "version" in cli ? cli.version : undefined;
	const update =
		installed !== undefined &&
		cli !== null &&
		!cli.custom &&
		latestCliVersion !== null &&
		isNewerVersion(latestCliVersion, installed)
			? latestCliVersion
			: undefined;
	return { running, installed, shown: running ?? installed, update };
}

/** A server's state in a few words, as its row in the list reads it. */
export function stateOf({ cli, server }: LocalServerStatus): { tone: Tone; text: string } {
	if (server._tag === "Running") return { tone: "success", text: "Running" };
	if (server._tag === "Incompatible") return { tone: "danger", text: "Incompatible Version" };
	if (cli === null) return { tone: "warning", text: "Not Installed" };
	if ("failure" in cli) return { tone: "danger", text: "Won’t Start" };
	switch (server._tag) {
		case "Unreachable":
			return { tone: "warning", text: "Not Answering" };
		case "Stopped":
			return { tone: "muted", text: "Stopped" };
	}
}

/** Saves part of a server's settings; resolves to the failure's message, or nothing once saved. */
export function useConfigure(id: string) {
	const update = useAtomSet(updateAtom, { mode: "promise" });
	return (patch: Omit<ServerUpdate, "id">) =>
		update({ payload: { id, ...patch } }).then(
			() => undefined,
			(cause: unknown) => messageOf(cause),
		);
}

interface SettingInputProps {
	/** For a visible label that points at the field. */
	id?: string;
	/** The field's name for screen readers, when the title is more than text. */
	label: string;
	value: string;
	placeholder: string;
	/** Whether a set value can go back to the default; an added server's home has none. */
	resettable?: boolean;
	/** What hovering shows, empty for nothing; by default the value, else the default its placeholder names. */
	hover?: string | undefined;
	onSave: (value: string) => Promise<string | undefined>;
}

/** A setting's field with its Reset, and the error from saving it until the next save. */
export function SettingInput({
	id,
	label,
	value,
	placeholder,
	resettable = true,
	hover = value || placeholder,
	onSave,
}: SettingInputProps) {
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>(undefined);
	const save = (next: string) => {
		setSaving(true);
		setError(undefined);
		void onSave(next).then((failure) => {
			setError(failure);
			setSaving(false);
		});
	};
	return (
		<>
			<span className="flex items-center gap-2">
				<SavingInput
					id={id}
					label={label}
					value={value}
					placeholder={placeholder}
					// Paths run longer than the field; the whole one shows on hover.
					title={hover}
					className="font-mono text-xs md:text-xs"
					onCommit={save}
				/>
				{resettable && value !== "" && (
					<Button
						type="button"
						size="icon-xs"
						variant="ghost"
						aria-label={`Reset ${label} to default`}
						title="Reset to Default"
						disabled={saving}
						onClick={() => save("")}
					>
						<RotateCcw aria-hidden />
					</Button>
				)}
			</span>
			{error !== undefined && (
				<span role="alert" className="text-xs wrap-anywhere text-destructive">
					{error}
				</span>
			)}
		</>
	);
}

/** Runs the install command for the user, then starts or restarts this server; the status shows the result. */
export function Install({
	id,
	cliChannel,
	idle = "Install CodeWork",
	working = "Installing…",
	variant,
}: {
	readonly id: string;
	readonly cliChannel?: CliChannel;
	readonly idle?: string;
	readonly working?: string;
	readonly variant?: "default" | "secondary";
}) {
	const install = useAtomSet(installAtom, { mode: "promise" });
	const [installing, setInstalling] = useState(false);
	const [error, setError] = useState<string | null>(null);
	return (
		<span className="flex flex-col items-start gap-1">
			<Button
				size="sm"
				variant={variant}
				disabled={installing}
				onClick={() => {
					setInstalling(true);
					setError(null);
					install({ payload: { id } })
						.catch((cause: unknown) => setError(messageOf(cause)))
						.finally(() => setInstalling(false));
				}}
			>
				<BusyLabel busy={installing} idle={idle} working={working} />
			</Button>
			{error !== null && (
				<span role="alert" className="text-xs wrap-anywhere text-destructive">
					{error}
				</span>
			)}
			{cliChannel !== undefined && isDatabaseNewerError(error) && (
				<StoreRecoveryActions serverId={id} cliChannel={cliChannel} onRecovered={() => setError(null)} />
			)}
		</span>
	);
}

/** A home-relative path as people write it. */
export const tilde = (path: string) => path.replace(/^\/(Users|home)\/[^/]+/, "~");

/**
 * The command that starts this server, as the app runs it: its variables, binary, home and arguments.
 * One line, cut short where it runs out, what the user changed in ink; the copy is the whole command.
 * Secrets never reach the app, so the copy reads them from the shell.
 */
export function LaunchCommand({ status }: { readonly status: LocalServerStatus }) {
	const { cli, home, args, env } = status;
	const parts = [
		...env.map(({ name, value, sensitive }) => ({
			shown: `${name}=${sensitive ? "••••" : shellQuoted(value ?? "")}`,
			copied: `${name}=${sensitive ? `"$${name}"` : shellQuoted(value ?? "")}`,
			changed: true,
		})),
		{
			shown: `${cli?.custom ? shellQuoted(tilde(cli.path)) : "codework"} service start`,
			copied: `${cli?.custom ? shellQuoted(cli.path) : "codework"} service start`,
			changed: cli?.custom === true,
		},
		...(home.custom
			? [
					{
						shown: `--home ${shellQuoted(tilde(home.path))}`,
						copied: `--home ${shellQuoted(home.path)}`,
						changed: true,
					},
				]
			: []),
		...(args === "" ? [] : [{ shown: args, copied: args, changed: true }]),
	];
	return (
		<CopyCommand
			command={parts.map((part) => part.copied).join(" ")}
			shown={parts.map((part, i) => (
				<span key={i} className={part.changed ? "text-ink" : "text-ink-secondary"}>
					{i > 0 && " "}
					{part.shown}
				</span>
			))}
		/>
	);
}
