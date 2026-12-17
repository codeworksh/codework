import { RotateCw, RotateCcw, Minus, Plus } from "lucide-react";
import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { DEFAULT_SERVER_HEALTH } from "@codeworksh/contract";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useState } from "react";

import { Button, Skeleton } from "@codeworksh/ui";
import { messageOf } from "@/lib/utils";
import { Server } from "../../kernel/rpc";
import { serversAtom } from "../../kernel/servers";
import { Row, SavingInput } from "../blocks";
import { FieldError } from "../controls";

const checkAtom = Server.mutation("servers.check");
const healthKey = ["health"];
const healthAtom = Server.query("servers.health", undefined, { reactivityKeys: healthKey });
const setHealthAtom = Server.mutation("servers.setHealth");

/** Checks every machine now; the statuses show when it last happened. */
export function CheckAgain() {
	const [check, runCheck] = useAtom(checkAtom);
	const servers = useAtomValue(serversAtom);
	const checking = check.waiting;
	return (
		<Button
			size="sm"
			variant="ghost"
			title="Check Again"
			aria-label="Check every machine again"
			disabled={checking}
			className="text-ink-muted"
			onClick={() => runCheck({ payload: undefined })}
		>
			<RotateCw className={`size-3.5 ${checking ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden />
			<span className="hidden tabular-nums @min-[560px]:inline">
				{checking ? "Checking…" : <Checked at={AsyncResult.isSuccess(servers) ? servers.value : undefined} />}
			</span>
		</Button>
	);
}

const STEP = 30;

/** How often every machine is checked again in the background, in seconds; 0 turns it off. */
export function HealthInterval() {
	const result = useAtomValue(healthAtom);
	const save = useAtomSet(setHealthAtom, { mode: "promise" });
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const interval = AsyncResult.isSuccess(result) ? result.value.interval : undefined;
	const set = (seconds: number) => {
		if (saving) return;
		setError(null);
		setSaving(true);
		save({ payload: { interval: seconds }, reactivityKeys: healthKey })
			.catch((cause: unknown) => setError(messageOf(cause)))
			.finally(() => setSaving(false));
	};
	const commit = (typed: string) => {
		const seconds = Number(typed);
		if (!Number.isInteger(seconds) || seconds < 0) return setError("Use whole seconds, or 0 to turn it off");
		set(seconds);
	};
	return (
		<Row
			title={
				<span className="inline-flex items-center gap-1.5">
					Health Check Interval
					{/* Always there and only shown off the default, so the row never changes height. */}
					<Button
						type="button"
						size="icon-xs"
						variant="ghost"
						aria-label="Reset health check interval to default"
						title="Reset to Default"
						disabled={saving || interval === undefined || interval === DEFAULT_SERVER_HEALTH.interval}
						className="-my-1 disabled:invisible"
						onClick={() => set(DEFAULT_SERVER_HEALTH.interval)}
					>
						<RotateCcw aria-hidden />
					</Button>
				</span>
			}
			description={
				error !== null ? (
					<FieldError>{error}</FieldError>
				) : (
					"Checks CLI versions and response times. Set to 0 to turn off checks"
				)
			}
		>
			{interval === undefined ? (
				<Skeleton aria-hidden className="h-9 w-44 shrink-0" />
			) : (
				<div className="flex shrink-0 items-center gap-2">
					{/* One control: the buttons share the field's border, so − 300 + reads as a single stepper. */}
					<div className="flex h-9 items-stretch rounded-lg border border-edge transition-[color,box-shadow] duration-150 ease-(--ease-out) has-[input:focus-visible]:border-ring has-[input:focus-visible]:ring-[3px] has-[input:focus-visible]:ring-ring/50">
						<Button
							type="button"
							size="icon"
							variant="ghost"
							aria-label="Decrease health check interval"
							disabled={saving || interval === 0}
							className="h-full w-8 rounded-none rounded-l-md text-ink-muted hover:text-ink focus-visible:ring-inset [&_svg]:size-3.5"
							onClick={() => set(Math.max(0, interval - STEP))}
						>
							<Minus aria-hidden />
						</Button>
						<SavingInput
							value={String(interval)}
							label="Health check interval in seconds"
							className="h-full w-14 rounded-none border-0 border-x border-edge bg-transparent px-1 text-center tabular-nums shadow-none focus-visible:border-edge focus-visible:ring-0 sm:h-full dark:bg-transparent"
							onCommit={commit}
						/>
						<Button
							type="button"
							size="icon"
							variant="ghost"
							aria-label="Increase health check interval"
							disabled={saving}
							className="h-full w-8 rounded-none rounded-r-md text-ink-muted hover:text-ink focus-visible:ring-inset [&_svg]:size-3.5"
							onClick={() => set(interval + STEP)}
						>
							<Plus aria-hidden />
						</Button>
					</div>
					<span className="text-xs text-ink-muted">seconds</span>
				</div>
			)}
		</Row>
	);
}

/** "Checked 2m ago", counted from when this status arrived and kept current while it shows. */
function Checked({ at }: { at: object | undefined }) {
	const [since, setSince] = useState(() => Date.now());
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		setSince(Date.now());
		setNow(Date.now());
	}, [at]);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);
	const minutes = Math.floor((now - since) / 60_000);
	if (minutes < 1) return "Checked Just Now";
	return minutes < 60 ? `Checked ${minutes}m Ago` : `Checked ${Math.floor(minutes / 60)}h Ago`;
}
