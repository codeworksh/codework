import type { Relay } from "@codeworksh/schema/relay";
import { useAtomSet } from "@effect/atom-react";
import { ShieldAlert } from "lucide-react";
import { useId, useRef, useState } from "react";

import { BusyLabel } from "@/components/busy";
import { CopyCommand } from "@/components/copyable";
import { Button } from "@codeworksh/ui";
import { Input } from "@codeworksh/ui";
import { approveAtom, inspectAtom, relayFailure } from "../../kernel/relay";
import { Failure, osName } from "./shared";

const LABEL = "text-xs font-medium text-ink-muted";
const HINT = "text-2xs text-ink-muted";

const formatCode = (code: string) => {
	const letters = code.toUpperCase().replace(/[^A-Z]/g, "");
	return letters.length === 8 ? `${letters.slice(0, 4)}-${letters.slice(4)}` : code.trim().toUpperCase();
};

interface Inspected {
	readonly userCode: string;
	readonly pending: Relay.PendingRegistration;
}

/**
 * Registers a machine to this account with the code `codework machine register` printed on it.
 * Two-step flow: inspect the pending machine's identity and origin first, then confirm with its
 * pinned `keyId` (or decline to abort).
 */
export function RegisterForm({ onRegistered }: { readonly onRegistered: (name: string) => void }) {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const inspect = useAtomSet(inspectAtom, { mode: "promise" });
	const approve = useAtomSet(approveAtom, { mode: "promise" });
	const [code, setCode] = useState("");
	const [inspected, setInspected] = useState<Inspected | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const fail = (text: string) => {
		setError(text);
		input.current?.focus();
		input.current?.select();
	};
	const lookup = () => {
		if (busy) return;
		const normalized = code.trim().toUpperCase();
		if (normalized === "") return fail("Enter the code the machine printed.");
		setBusy(true);
		setError(null);
		inspect({ userCode: normalized })
			.then((pending) => setInspected({ userCode: formatCode(normalized), pending }))
			.catch((cause: unknown) => fail(relayFailure(cause)))
			.finally(() => setBusy(false));
	};
	const confirm = () => {
		if (busy || inspected === null) return;
		setBusy(true);
		setError(null);
		approve({ userCode: inspected.userCode, keyId: inspected.pending.keyId })
			.then(({ machine }) => {
				setCode("");
				setInspected(null);
				onRegistered(machine.givenName ?? machine.localHostName);
			})
			.catch((cause: unknown) => setError(relayFailure(cause)))
			.finally(() => setBusy(false));
	};
	const cancel = () => {
		if (busy) return;
		setInspected(null);
		setError(null);
		requestAnimationFrame(() => {
			input.current?.focus();
			input.current?.select();
		});
	};

	if (inspected !== null) {
		const { pending } = inspected;
		const { machine } = pending;
		const displayName = machine.givenName ?? machine.localHostName;
		return (
			<form
				noValidate
				data-escape-scope=""
				className="flex flex-col gap-4"
				onKeyDown={(event) => {
					if (event.key === "Escape" && !busy) {
						event.preventDefault();
						event.stopPropagation();
						cancel();
					}
				}}
				onSubmit={(event) => {
					event.preventDefault();
					confirm();
				}}
			>
				<div className="flex flex-col gap-1">
					<span className={LABEL}>Verify Machine Identity</span>
					<p className="text-xs font-book text-ink-muted">
						Confirm these details match the machine running{" "}
						<code className="font-mono">codework machine register</code> before approving
					</p>
				</div>
				{pending.replaces && (
					<div
						role="status"
						className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2.5 text-xs text-warning"
					>
						<ShieldAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
						<span>
							This replaces an existing machine with the same ID. Its identity key will be swapped while
							workspace links stay intact
						</span>
					</div>
				)}
				<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-lg border border-edge bg-frame-top px-3.5 py-3 text-xs">
					<dt className="font-medium text-ink-muted">Host</dt>
					<dd className="min-w-0 font-medium wrap-anywhere text-ink">
						{displayName}
						{machine.givenName !== null && machine.givenName !== machine.localHostName && (
							<span className="ml-1.5 font-normal text-ink-muted">({machine.localHostName})</span>
						)}
					</dd>
					<dt className="font-medium text-ink-muted">System</dt>
					<dd className="min-w-0 truncate text-ink tabular-nums">
						{osName(machine.os)} · {machine.arch} · v{machine.version}
					</dd>
					<dt className="font-medium text-ink-muted">Requesting IP</dt>
					<dd className="min-w-0 font-mono text-ink tabular-nums">{pending.requestIp ?? "Unavailable"}</dd>
					<dt className="font-medium text-ink-muted">Machine ID</dt>
					<dd className="min-w-0 font-mono break-all text-ink select-all">{machine.id}</dd>
					<dt className="font-medium text-ink-muted">Key Fingerprint</dt>
					<dd className="min-w-0 font-mono break-all text-ink select-all">{pending.fingerprint}</dd>
					<dt className="font-medium text-ink-muted">Endpoint ID</dt>
					<dd className="min-w-0 font-mono break-all text-ink-muted select-all">{pending.endpointId}</dd>
				</dl>
				{error !== null && <Failure id={`${id}-confirm-error`}>{error}</Failure>}
				<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
					<span className={HINT}>Code {inspected.userCode}</span>
					<div className="flex items-center gap-2">
						<Button type="button" size="sm" variant="outline" disabled={busy} onClick={cancel}>
							Cancel
						</Button>
						<Button type="submit" size="sm" className="min-w-28" disabled={busy}>
							<BusyLabel busy={busy} idle="Approve" working="Approving…" />
						</Button>
					</div>
				</div>
			</form>
		);
	}

	return (
		<form
			noValidate
			className="flex flex-col gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				lookup();
			}}
		>
			<div className="flex flex-col gap-1.5">
				<span className={LABEL}>Run on the Machine</span>
				<CopyCommand command="codework machine register" />
			</div>
			<div className="flex flex-col gap-1.5">
				<label htmlFor={`${id}-code`} className={LABEL}>
					Code
				</label>
				<Input
					ref={input}
					id={`${id}-code`}
					data-autofocus
					value={code}
					placeholder="ABCD-EFGH"
					aria-invalid={error !== null || undefined}
					aria-describedby={error !== null ? `${id}-error` : undefined}
					autoComplete="off"
					spellCheck={false}
					readOnly={busy}
					className="h-8 bg-frame-top font-mono tracking-widest uppercase"
					onChange={(event) => {
						setCode(event.target.value);
						setError(null);
					}}
				/>
				{error !== null && <Failure id={`${id}-error`}>{error}</Failure>}
			</div>
			<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
				<span className={HINT}>It works from any computer you sign in on</span>
				<Button type="submit" size="sm" className="min-w-24" disabled={busy}>
					<BusyLabel busy={busy} idle="Continue" working="Checking…" />
				</Button>
			</div>
		</form>
	);
}
