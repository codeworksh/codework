import { useAtomSet } from "@effect/atom-react";
import { useId, useRef, useState } from "react";

import { BusyLabel } from "@/components/busy";
import { CopyCommand } from "@/components/copyable";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { approveAtom, relayFailure } from "../../kernel/relay";
import { quietField } from "../blocks";
import { Failure } from "./shared";

const LABEL = "text-xs font-medium text-ink-muted";
const HINT = "text-2xs text-ink-muted";

/** Registers a machine to this account with the code `codework machine register` printed on it. */
export function RegisterForm({ onRegistered }: { readonly onRegistered: (name: string) => void }) {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const approve = useAtomSet(approveAtom, { mode: "promise" });
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const fail = (text: string) => {
		setError(text);
		input.current?.focus();
		input.current?.select();
	};
	const submit = () => {
		if (busy) return;
		if (code.trim() === "") return fail("Enter the code the machine printed.");
		setBusy(true);
		setError(null);
		approve({ userCode: code.trim().toUpperCase() })
			.then(({ machine }) => {
				setCode("");
				onRegistered(machine.givenName ?? machine.localHostName);
			})
			.catch((cause: unknown) => fail(relayFailure(cause)))
			.finally(() => setBusy(false));
	};
	return (
		<form
			noValidate
			className="flex flex-col gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				submit();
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
					className={`h-8 bg-frame-top ${quietField} font-mono tracking-widest uppercase`}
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
					<BusyLabel busy={busy} idle="Register" working="Registering…" />
				</Button>
			</div>
		</form>
	);
}
