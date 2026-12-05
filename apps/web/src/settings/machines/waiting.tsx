import type { Relay } from "@codeworksh/schema/relay";
import { useAtomRefresh, useAtomSet } from "@effect/atom-react";
import { CaretRightIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";

import { BusyLabel } from "@/components/busy";
import { Collapse } from "@/components/collapse";
import { CopyCommand } from "@/components/copyable";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { approveAtom, machinesAtom, machinesKey, relayFailure } from "../../kernel/relay";
import { Group, Section } from "../blocks";
import { Done } from "../controls";

/** Register a remote machine with Relay by running `codework machine register` on it and entering its code. */
export function Waiting({ workspace }: { readonly workspace: Relay.Workspace }) {
	const refreshMachines = useAtomRefresh(machinesAtom(machinesKey(workspace)));
	return (
		<Section title="Register a Machine" description="Run this on a machine, then approve its code here">
			<Group>
				<div className="flex flex-col gap-2 px-4 py-3.5">
					<CopyCommand command="codework machine register" />
					<ManualCode onAdded={refreshMachines} />
				</div>
			</Group>
		</Section>
	);
}

/** Enter the code printed by `codework machine register` to approve and register that machine under this account. */
function ManualCode({ onAdded }: { readonly onAdded: () => void }) {
	const input = useRef<HTMLInputElement>(null);
	const approve = useAtomSet(approveAtom, { mode: "promise" });
	const [open, setOpen] = useState(false);
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [added, setAdded] = useState<string | null>(null);
	const submit = () => {
		if (busy) return;
		if (code.trim() === "") {
			setError("Enter the code the machine shows.");
			return;
		}
		setBusy(true);
		setError(null);
		approve({ userCode: code.trim().toUpperCase() })
			.then(({ machine }) => {
				setAdded(machine.givenName ?? machine.localHostName);
				setCode("");
				onAdded();
			})
			.catch((cause: unknown) => setError(relayFailure(cause)))
			.finally(() => {
				setBusy(false);
				input.current?.focus();
			});
	};
	return (
		<div className="flex flex-col gap-2">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((shown) => !shown)}
				className="relative flex w-fit items-center gap-1 rounded-md text-xs text-ink-muted outline-none before:absolute before:-inset-x-2 before:-inset-y-2.5 before:content-[''] hover:text-ink focus-visible:ring-2 focus-visible:ring-ring"
			>
				<CaretRightIcon
					size={10}
					weight="bold"
					className={`transition-transform duration-150 ease-out motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
					aria-hidden
				/>
				Enter a Code
			</button>
			<Collapse open={open} onOpened={() => input.current?.focus({ preventScroll: true })}>
				<form
					className="flex items-start gap-2 pt-2"
					onSubmit={(event) => {
						event.preventDefault();
						submit();
					}}
				>
					<div className="flex min-w-0 flex-1 flex-col gap-1.5">
						<Input
							ref={input}
							value={code}
							placeholder="ABCD-EFGH"
							aria-label="Code from codework machine register"
							aria-invalid={error !== null}
							autoComplete="off"
							spellCheck={false}
							className="font-mono tracking-widest uppercase"
							readOnly={busy}
							onChange={(event) => {
								setCode(event.target.value);
								setError(null);
							}}
						/>
						{error !== null && <p className="text-xs text-destructive">{error}</p>}
						{added !== null && error === null && <Done key={added}>Approved {added}</Done>}
					</div>
					<Button type="submit" size="sm" className="min-w-20" disabled={busy}>
						<BusyLabel busy={busy} idle="Approve" working="Approving…" />
					</Button>
				</form>
			</Collapse>
		</div>
	);
}
