import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { DesktopUpdateState } from "../env";
import type { CliUpdateInfo } from "./updates";

interface UpdateConfirmDialogProps {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly desktop: DesktopUpdateState | null;
	readonly desktopHasUpdate: boolean;
	readonly cli: CliUpdateInfo | null;
	readonly onConfirm: () => void;
}

/** Confirmation dialog when updating the CodeWork CLI, or Desktop App and CLI together. */
export function UpdateConfirmDialog({
	open,
	onOpenChange,
	desktop,
	desktopHasUpdate,
	cli,
	onConfirm,
}: UpdateConfirmDialogProps) {
	const cliHasUpdate = cli?.hasUpdate === true;
	const both = desktopHasUpdate && cliHasUpdate;
	const desktopTarget = desktop?.downloadedVersion ?? desktop?.availableVersion ?? null;
	const desktopDownloaded = desktop !== null && desktop.downloadedVersion !== null;

	const title = both ? "Update CodeWork?" : cliHasUpdate ? "Update CodeWork CLI?" : "Update Desktop App?";
	const confirmLabel = both ? "Update All" : "Update";

	return (
		<AlertDialog open={open} onOpenChange={onOpenChange}>
			<AlertDialogContent className="sm:max-w-md">
				<AlertDialogHeader>
					<AlertDialogTitle>{title}</AlertDialogTitle>
					<AlertDialogDescription className="text-ui">
						{both
							? desktopDownloaded
								? "Updates the CodeWork CLI, then restarts to apply the downloaded desktop app update."
								: "Updates the CodeWork CLI and downloads the new desktop app in parallel, then restarts the app."
							: cliHasUpdate
								? "Installs the newest CodeWork CLI and restarts your local server. Sessions resume automatically."
								: desktopDownloaded
									? "Restarts the app to apply the downloaded desktop app update."
									: "Downloads and installs the new desktop app version."}
					</AlertDialogDescription>
				</AlertDialogHeader>

				<div className="px-5 pb-4">
					<div className="divide-y divide-edge overflow-hidden rounded-lg border border-edge bg-desktop/60 text-xs dark:bg-frame-top/40">
						{desktopHasUpdate && desktop !== null && (
							<div className="px-3.5 py-2.5">
								<div className="flex items-baseline justify-between gap-3">
									<p className="shrink-0 font-medium text-ink">Desktop App</p>
									<p className="truncate text-2xs text-ink-muted">{both ? "Restarts last" : "Restarts app"}</p>
								</div>
								<p className="mt-1 font-mono text-2xs text-ink-muted tabular-nums [overflow-wrap:anywhere]">
									<span>v{desktop.currentVersion}</span>
									<span className="mx-1.5" aria-hidden>
										→
									</span>
									<span className="font-medium text-ink">
										{desktopTarget === null ? "latest" : `v${desktopTarget}`}
									</span>
								</p>
							</div>
						)}
						{cliHasUpdate && cli !== null && (
							<div className="px-3.5 py-2.5">
								<div className="flex items-baseline justify-between gap-3">
									<p className="shrink-0 font-medium text-ink">CodeWork CLI</p>
									<p className="truncate text-2xs text-ink-muted">{cli.serverName} · restarts server</p>
								</div>
								<p className="mt-1 font-mono text-2xs text-ink-muted tabular-nums [overflow-wrap:anywhere]">
									{cli.installedVersion !== undefined && (
										<>
											<span>v{cli.installedVersion}</span>
											<span className="mx-1.5" aria-hidden>
												→
											</span>
										</>
									)}
									<span className="font-medium text-ink">v{cli.latestVersion}</span>
								</p>
							</div>
						)}
					</div>
				</div>

				<AlertDialogFooter>
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction onClick={onConfirm}>{confirmLabel}</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
