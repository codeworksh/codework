import { useAtomSet } from "@effect/atom-react";
import {
	ArrowsClockwiseIcon,
	ArrowSquareOutIcon,
	ArrowUpIcon,
	CheckIcon,
	DownloadSimpleIcon,
	ExclamationMarkIcon,
} from "@phosphor-icons/react";
import { type FocusEvent, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { menuSurface } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn, messageOf } from "@/lib/utils";
import { checkServersAtom, installAtom } from "../kernel/servers";
import { SidebarUpdateCapsule } from "./update-capsule";
import { UpdateConfirmDialog } from "./update-dialog";
import { clearSavedUpdateResult, saveUpdateResult, startUpdateRun, updateRunAtom, useUpdateRun } from "./update-run";
import {
	canCheckDesktopUpdate,
	desktopReleaseNotesUrl,
	desktopUpdateTooltip,
	installDesktopUpdate,
	resolveUpdateAction,
	sanitizeUpdateError,
	useCliUpdate,
	useDesktopUpdateState,
} from "./updates";

const RING_RADIUS = 10;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const HOVER_CLOSE_DELAY_MS = 150;
const UP_TO_DATE_FEEDBACK_MS = 2_500;
const UPDATE_TOAST_ID = "desktop-update";

type PillIconState = "idle" | "checking" | "up-to-date" | "available" | "downloading" | "downloaded" | "everything";

/**
 * Rightmost circular sidebar footer update button.
 * - Idle: refresh icon that checks both Desktop App and local CodeWork CLI.
 * - Desktop only: download icon -> circular SVG progress ring -> restart + green check badge.
 * - CLI only or Desktop + CLI: up-arrow badge that opens the confirmation dialog and expands
 *   into a compact progress capsule while running.
 */
export function SidebarUpdateButton() {
	const desktop = useDesktopUpdateState();
	const cli = useCliUpdate();
	const run = useUpdateRun();
	const setRun = useAtomSet(updateRunAtom);
	const checkServers = useAtomSet(checkServersAtom, { mode: "promise" });
	const installCli = useAtomSet(installAtom, { mode: "promise" });

	const [checking, setChecking] = useState(false);
	const [upToDate, setUpToDate] = useState(false);
	const [pending, setPending] = useState(false);
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [notesOpen, setNotesOpen] = useState(false);
	const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const upToDateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const triggerRef = useRef<HTMLButtonElement | null>(null);
	const notesContentRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		return () => {
			if (closeTimer.current !== null) clearTimeout(closeTimer.current);
			if (upToDateTimer.current !== null) clearTimeout(upToDateTimer.current);
		};
	}, []);

	if (run !== null) {
		return <SidebarUpdateCapsule run={run} desktopState={desktop} />;
	}

	const desktopAction = resolveUpdateAction(desktop);
	const desktopHasUpdate = desktopAction !== "none";
	const desktopDownloading = desktop?.status === "downloading";
	const cliHasUpdate = cli?.hasUpdate === true;
	const isChecking = checking || desktop?.status === "checking";
	const hasError = desktop?.errorContext === "download" || desktop?.errorContext === "install";

	const iconState: PillIconState = isChecking
		? "checking"
		: desktopDownloading
			? "downloading"
			: cliHasUpdate
				? "everything"
				: desktopAction === "install"
					? "downloaded"
					: desktopAction === "download"
						? "available"
						: upToDate
							? "up-to-date"
							: "idle";

	const highlighted = iconState !== "idle" && iconState !== "checking" && iconState !== "up-to-date";
	const percent = Math.max(0, Math.min(100, desktop?.downloadPercent ?? 0));
	const dashOffset = RING_CIRCUMFERENCE * (1 - percent / 100);

	const tooltipLabel = (() => {
		if (isChecking) return "Checking for updates…";
		if (desktopDownloading && desktop !== null) return desktopUpdateTooltip(desktop);
		if (cliHasUpdate && desktopHasUpdate) {
			return `Update desktop app and CodeWork CLI v${cli?.latestVersion}`;
		}
		if (cliHasUpdate) {
			return `CodeWork CLI v${cli?.latestVersion} available`;
		}
		if (desktop !== null && desktopHasUpdate) {
			return desktopUpdateTooltip(desktop);
		}
		if (iconState === "up-to-date") return "Up to date";
		return "Check for updates";
	})();

	const canInteract = !isChecking && !desktopDownloading && !pending;
	const showReleaseNotes =
		!isChecking && desktop !== null && desktopHasUpdate && desktop.releaseNotes.length > 0 && !cliHasUpdate;

	const openNotes = () => {
		if (closeTimer.current !== null) {
			clearTimeout(closeTimer.current);
			closeTimer.current = null;
		}
		setNotesOpen(true);
	};

	const scheduleCloseNotes = () => {
		if (closeTimer.current !== null) clearTimeout(closeTimer.current);
		closeTimer.current = setTimeout(() => {
			closeTimer.current = null;
			setNotesOpen(false);
		}, HOVER_CLOSE_DELAY_MS);
	};

	const handleTriggerBlur = (event: FocusEvent<HTMLButtonElement>) => {
		const next = event.relatedTarget;
		if (next instanceof Node && notesContentRef.current?.contains(next)) return;
		scheduleCloseNotes();
	};

	const handleNotesBlur = (event: FocusEvent<HTMLDivElement>) => {
		const next = event.relatedTarget;
		if (next instanceof Node && (notesContentRef.current?.contains(next) || triggerRef.current?.contains(next))) {
			return;
		}
		scheduleCloseNotes();
	};

	const onClick = async () => {
		if (!canInteract) return;
		setNotesOpen(false);

		// CLI update or combined Desktop + CLI update opens the confirmation dialog.
		if (cliHasUpdate) {
			toast.dismiss(UPDATE_TOAST_ID);
			setConfirmOpen(true);
			return;
		}

		const bridge = window.desktopBridge;
		if (desktopAction === "download" && bridge?.downloadUpdate !== undefined) {
			setPending(true);
			try {
				await bridge.downloadUpdate();
			} finally {
				setPending(false);
			}
			return;
		}

		if (desktopAction === "install" && bridge !== undefined && desktop !== null) {
			setPending(true);
			try {
				saveUpdateResult({
					desktopVersion: desktop.downloadedVersion ?? desktop.availableVersion,
					cliVersion: null,
				});
				const result = await installDesktopUpdate(bridge);
				if (result === null || !result.completed) clearSavedUpdateResult();
			} catch {
				clearSavedUpdateResult();
			} finally {
				setPending(false);
			}
			return;
		}

		// Idle manual check: check both Desktop App (when enabled) and CodeWork CLI in parallel.
		if (upToDateTimer.current !== null) {
			clearTimeout(upToDateTimer.current);
			upToDateTimer.current = null;
		}
		setUpToDate(false);
		setChecking(true);
		try {
			const shouldCheckDesktop = bridge?.checkForUpdate !== undefined && canCheckDesktopUpdate(desktop);
			const [cliResult, desktopResult] = await Promise.allSettled([
				checkServers({ payload: undefined }),
				shouldCheckDesktop && bridge?.checkForUpdate !== undefined
					? bridge.checkForUpdate()
					: Promise.resolve(null),
			]);

			const desktopRejected = desktopResult.status === "rejected";
			const desktopCheck = desktopResult.status === "fulfilled" ? desktopResult.value : null;
			const desktopChecked = desktopCheck !== null && desktopCheck.checked;
			const desktopFailed = desktopRejected || (desktopChecked && desktopCheck.state.errorContext === "check");
			const desktopErrorMessage = desktopRejected
				? messageOf(desktopResult.reason)
				: desktopCheck?.state.errorContext === "check"
					? desktopCheck.state.message
					: undefined;
			const cliFailed = cliResult.status === "rejected";

			if (desktopFailed || (!desktopChecked && cliFailed)) {
				toast.error("Could not check for updates", {
					description: sanitizeUpdateError(desktopErrorMessage, "Check your connection and try again."),
				});
				return;
			}

			const desktopFoundUpdate = desktopCheck !== null && resolveUpdateAction(desktopCheck.state) !== "none";
			if (!desktopFoundUpdate && !cliHasUpdate) {
				setUpToDate(true);
				upToDateTimer.current = setTimeout(() => {
					upToDateTimer.current = null;
					setUpToDate(false);
				}, UP_TO_DATE_FEEDBACK_MS);
			}
		} finally {
			setChecking(false);
		}
	};

	const onConfirmUpdate = () => {
		setConfirmOpen(false);
		const desktopTarget = desktop?.downloadedVersion ?? desktop?.availableVersion ?? null;
		void startUpdateRun({
			setAtom: setRun,
			bridge: window.desktopBridge,
			desktop:
				desktopHasUpdate && desktop !== null && desktopTarget !== null
					? {
							fromVersion: desktop.currentVersion,
							targetVersion: desktopTarget,
							alreadyDownloaded: desktopAction === "install",
						}
					: null,
			cli:
				cliHasUpdate && cli !== null && cli.latestVersion !== undefined
					? {
							serverId: cli.serverId,
							serverName: cli.serverName,
							fromVersion: cli.installedVersion,
							targetVersion: cli.latestVersion,
							runInstall: () => installCli({ payload: { id: cli.serverId } }),
						}
					: null,
		});
	};

	const button = (
		<button
			ref={triggerRef}
			type="button"
			aria-label={tooltipLabel}
			aria-disabled={!canInteract}
			onClick={() => void onClick()}
			onMouseEnter={showReleaseNotes ? openNotes : undefined}
			onMouseLeave={showReleaseNotes ? scheduleCloseNotes : undefined}
			onFocus={showReleaseNotes ? openNotes : undefined}
			onBlur={showReleaseNotes ? handleTriggerBlur : undefined}
			className={cn(
				"relative grid size-7 shrink-0 place-items-center rounded-full outline-none transition-[background-color,color,transform] duration-150 ease-out before:absolute before:-inset-1.5 focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default",
				canInteract && "active:scale-[0.96]",
				highlighted
					? cn(
							"bg-selection-subtle text-ink ring-1 ring-edge data-[state=open]:bg-selection-hover",
							canInteract && "hover:bg-selection-hover",
						)
					: cn("text-ink-muted", canInteract && "hover:bg-selection-subtle hover:text-ink"),
			)}
		>
			{iconState === "downloading" ? (
				<span className="relative grid size-6 place-items-center text-ink">
					<svg className="size-6 -rotate-90" viewBox="0 0 24 24" aria-hidden>
						<circle
							cx="12"
							cy="12"
							r={RING_RADIUS}
							fill="none"
							stroke="currentColor"
							strokeOpacity="0.2"
							strokeWidth="2"
						/>
						<circle
							cx="12"
							cy="12"
							r={RING_RADIUS}
							fill="none"
							stroke="var(--color-brand)"
							strokeWidth="2"
							strokeLinecap="round"
							strokeDasharray={RING_CIRCUMFERENCE}
							strokeDashoffset={dashOffset}
							className="transition-[stroke-dashoffset] duration-200 ease-out motion-reduce:transition-none"
						/>
					</svg>
					<DownloadSimpleIcon size={11} weight="bold" className="absolute" aria-hidden />
				</span>
			) : iconState === "downloaded" ? (
				<>
					<ArrowsClockwiseIcon
						size={15}
						className={`text-ink ${pending ? "animate-spin motion-reduce:animate-none" : ""}`}
						aria-hidden
					/>
					<span
						aria-hidden
						className={`pointer-events-none absolute right-0 bottom-0 grid size-3 place-items-center rounded-full text-white ring-[1.5px] ring-sidebar ${
							hasError ? "bg-destructive" : "bg-success"
						}`}
					>
						{hasError ? <ExclamationMarkIcon size={8} weight="bold" /> : <CheckIcon size={8} weight="bold" />}
					</span>
				</>
			) : iconState === "everything" ? (
				<>
					<ArrowUpIcon size={15} weight="bold" className="text-ink" aria-hidden />
					<span
						aria-hidden
						className={`pointer-events-none absolute top-0 right-0 size-2 rounded-full ring-[1.5px] ring-sidebar ${
							hasError ? "bg-destructive" : "bg-brand"
						}`}
					/>
				</>
			) : iconState === "available" ? (
				<>
					<DownloadSimpleIcon size={15} className="text-ink" aria-hidden />
					<span
						aria-hidden
						className={`pointer-events-none absolute top-0 right-0 size-2 rounded-full ring-[1.5px] ring-sidebar ${
							hasError ? "bg-destructive" : "bg-brand"
						}`}
					/>
				</>
			) : iconState === "up-to-date" ? (
				<CheckIcon size={15} className="text-success" aria-hidden />
			) : (
				<ArrowsClockwiseIcon
					size={15}
					className={iconState === "checking" ? "animate-spin motion-reduce:animate-none" : undefined}
					aria-hidden
				/>
			)}
		</button>
	);

	return (
		<>
			{showReleaseNotes && desktop !== null ? (
				<Popover open={notesOpen} onOpenChange={setNotesOpen}>
					<PopoverTrigger asChild onClick={(event) => event.preventDefault()}>
						{button}
					</PopoverTrigger>
					<PopoverContent
						ref={notesContentRef}
						side="top"
						align="end"
						sideOffset={8}
						collisionPadding={8}
						onOpenAutoFocus={(event) => event.preventDefault()}
						onCloseAutoFocus={(event) => event.preventDefault()}
						onMouseEnter={openNotes}
						onMouseLeave={scheduleCloseNotes}
						onFocus={openNotes}
						onBlur={handleNotesBlur}
						className={cn(
							menuSurface,
							"w-72 border-edge p-3 text-xs data-[side=bottom]:slide-in-from-top-1! data-[side=top]:slide-in-from-bottom-1! data-[state=closed]:zoom-out-100! data-[state=open]:zoom-in-100!",
						)}
					>
						<div className="flex items-center justify-between gap-2">
							<p className="font-medium text-ink">
								{desktopAction === "install" ? "Update Ready" : "Update Available"}
							</p>
							<span className="font-mono text-2xs text-ink-muted tabular-nums">
								v{desktop.downloadedVersion ?? desktop.availableVersion}
							</span>
						</div>
						<p className={cn("mt-0.5 text-2xs", hasError ? "text-destructive" : "text-ink-muted")}>
							{desktopUpdateTooltip(desktop)}
						</p>
						<ul className="mt-2 flex list-disc flex-col gap-1 pl-4 text-ink-muted">
							{desktop.releaseNotes.map((line, index) => (
								<li key={`${index}:${line}`} className="[overflow-wrap:anywhere]">
									{line}
								</li>
							))}
						</ul>
						<a
							href={desktopReleaseNotesUrl(desktop)}
							target="_blank"
							rel="noreferrer"
							className="relative mt-2.5 inline-flex items-center gap-1 rounded-sm text-2xs font-medium text-ink-muted outline-none transition-colors duration-150 ease-out before:absolute before:-inset-x-1 before:-inset-y-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring"
						>
							Release notes
							<ArrowSquareOutIcon size={11} aria-hidden />
						</a>
					</PopoverContent>
				</Popover>
			) : (
				<Tooltip>
					<TooltipTrigger asChild>{button}</TooltipTrigger>
					<TooltipContent side="top" align="end" sideOffset={6}>
						{tooltipLabel}
					</TooltipContent>
				</Tooltip>
			)}
			<UpdateConfirmDialog
				open={confirmOpen}
				onOpenChange={setConfirmOpen}
				desktop={desktop}
				desktopHasUpdate={desktopHasUpdate}
				cli={cli}
				onConfirm={onConfirmUpdate}
			/>
		</>
	);
}
