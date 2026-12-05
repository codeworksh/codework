import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { PairingRefused, type RemoteServerStatus } from "@codeworksh/contract";
import { AsyncResult } from "effect/reactivity";
import { type ComponentProps, type FormEvent, type ReactNode, useId, useRef, useState } from "react";

import { CopyCommand } from "@/components/copyable";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { messageOf } from "@/lib/utils";
import { bindEndpointAtom, meAtom } from "../../kernel/relay";
import { Server } from "../../kernel/rpc";
import { updateAtom } from "../../kernel/servers";
import { DialogRow, quietField } from "../blocks";
import { Failure } from "./shared";

const addAtom = Server.mutation("servers.add");
const endpointProofAtom = Server.mutation("servers.endpointProof");

const ENDPOINT_ID = /^[0-9a-f]{64}$/i;
const isEndpointId = (typed: string) => ENDPOINT_ID.test(typed.trim());

const PAIR_COMMAND = "codework machine pair";

const PORT = 7433;

/** The WebSocket scheme each scheme a person may type stands for. */
const SCHEMES: Readonly<Record<string, "ws" | "wss">> = { ws: "ws", http: "ws", wss: "wss", https: "wss" };

/** An address as typed: the scheme it names, if any, then its host and port, without a path. */
const parse = (typed: string) => {
	const text = typed.trim();
	const scheme = /^([a-z]+):\/\//i.exec(text)?.[1]?.toLowerCase();
	const rest = text.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
	// A bare IPv6 address has colons of its own and no port.
	const [, host = rest, port] = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(rest) ?? [];
	return { scheme, host: host.includes(":") && !host.startsWith("[") ? `[${host}]` : host, port };
};

/**
 * TLS unless the host is an IP address, `localhost`, a `.local` name or a name without a dot:
 * certificates are issued for domain names.
 */
const defaultScheme = (host: string) =>
	/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[") || host.endsWith(".local") || !host.includes(".")
		? "ws"
		: "wss";

/**
 * The URL for an address as typed; empty for none. A typed scheme wins; otherwise {@link defaultScheme}.
 * Without a port, plain is on the default port and TLS on 443.
 */
export const urlOf = (typed: string) => {
	const { scheme, host, port } = parse(typed);
	if (host === "") return "";
	const ws = scheme === undefined ? defaultScheme(host) : SCHEMES[scheme];
	if (ws === undefined) return "";
	const at = port ?? (ws === "ws" ? String(PORT) : undefined);
	return `${ws}://${host}${at === undefined ? "" : `:${at}`}/rpc/v1`;
};

/** Whether a URL reaches its machine without TLS (Iroh-only connections are always encrypted). */
export const isPlain = (url: string | null) => url !== null && url.startsWith("ws:");

export const NOT_ENCRYPTED = "This connection is not encrypted";

/** Where a paired machine is, as `host:port`, with its scheme when it is not the one the host defaults to. */
export const addressOf = (url: string | null) => {
	if (url === null) return "";
	if (!URL.canParse(url)) return url;
	const { protocol, host } = new URL(url);
	return urlOf(host).startsWith(protocol) ? host : `${protocol}//${host}`;
};

/** A pairing code as typed: any case, with or without its dash. */
const plainCode = (typed: string) =>
	typed
		.toUpperCase()
		.replace(/[^0-9A-Z]/g, "")
		.slice(0, 10);

/** `XXXXX-XXXXX`, as far as it has been typed. */
const formatCode = (typed: string) => {
	const plain = plainCode(typed);
	return plain.length > 5 ? `${plain.slice(0, 5)}-${plain.slice(5)}` : plain;
};

type Field = "address" | "code";

/**
 * A pairing form's fields and failures. A failure sits under its own field, which takes focus with its
 * text selected; changing that field clears it.
 */
function usePairForm() {
	const id = useId();
	const address = useRef<HTMLInputElement>(null);
	const code = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<{ readonly field: Field; readonly text: string } | null>(null);
	const errorId = (field: Field) => `${id}-${field}-error`;

	const fail = (field: Field, text: string) => {
		setFailure({ field, text });
		const input = (field === "address" ? address : code).current;
		input?.focus();
		input?.select();
	};
	return {
		busy,
		address,
		/**
		 * Validates first: `check` answers a failure to show, or null to go on and pair. A refused code
		 * fails under the code; anything else under `other`.
		 */
		submit:
			<A,>({
				check,
				pair,
				done,
				other,
			}: {
				check: () => { field: Field; text: string } | null;
				pair: () => Promise<A>;
				done: (value: A) => void;
				other: Field;
			}) =>
			(event: FormEvent) => {
				event.preventDefault();
				if (busy) return;
				const invalid = check();
				if (invalid !== null) return fail(invalid.field, invalid.text);
				setBusy(true);
				setFailure(null);
				pair().then(
					(value) => {
						setBusy(false);
						done(value);
					},
					(cause: unknown) => {
						setBusy(false);
						fail(cause instanceof PairingRefused ? "code" : other, messageOf(cause));
					},
				);
			},
		/** The props a field needs for its failure, and to stay put while pairing. */
		field: (field: Field) => ({
			id: `${id}-${field}`,
			ref: field === "address" ? address : code,
			"aria-invalid": failure?.field === field ? true : undefined,
			"aria-describedby": failure?.field === field ? errorId(field) : undefined,
			autoComplete: "off",
			spellCheck: false,
			readOnly: busy,
		}),
		/** The field's failure, shown under it. */
		error: (field: Field) => failure?.field === field && <Failure id={errorId(field)}>{failure.text}</Failure>,
		clear: (field: Field) => {
			if (failure?.field === field) setFailure(null);
		},
	};
}

const checkCode = (code: string) =>
	plainCode(code).length === 10
		? null
		: { field: "code" as const, text: "The pairing code is 10 letters and digits." };

/** A pairing code field, formatted as it is typed. */
function CodeInput({
	value,
	onChange,
	className,
	...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange"> & {
	value: string;
	onChange: (code: string) => void;
}) {
	return (
		<Input
			{...props}
			value={value}
			placeholder="XXXXX-XXXXX"
			maxLength={11}
			className={`${quietField} font-mono tracking-widest uppercase ${className ?? ""}`}
			onChange={(event) => onChange(formatCode(event.target.value))}
		/>
	);
}

/** The line under a field for its failure or warning, held while empty so nothing below moves. */
const Message = ({ children }: { readonly children: ReactNode }) => <div className="min-h-4">{children}</div>;

/** Pairs a new machine by direct address or Iroh endpoint ID; nothing is stored until its code is accepted. */
export function PairDialog({ onClose, onPaired }: { onClose: () => void; onPaired: (id: string) => void }) {
	const add = useAtomSet(addAtom, { mode: "promise" });
	const getProof = useAtomSet(endpointProofAtom, { mode: "promise" });
	const bindEndpoint = useAtomSet(bindEndpointAtom, { mode: "promise" });
	const me = useAtomValue(meAtom);
	const accountId = AsyncResult.isSuccess(me) ? me.value.account.id : null;
	const form = usePairForm();
	const [address, setAddress] = useState("");
	const [code, setCode] = useState("");
	const byEndpoint = isEndpointId(address);
	const submit = form.submit({
		check: () =>
			!byEndpoint && urlOf(address) === ""
				? { field: "address", text: "Enter the machine’s address or 64-character endpoint ID." }
				: checkCode(code),
		pair: async () => {
			if (byEndpoint) {
				const endpointId = address.trim().toLowerCase();
				if (accountId !== null) {
					await getProof({ payload: { accountId, extraVouch: [endpointId] } })
						.then(({ jws, vouches }) => bindEndpoint({ jws, vouch: vouches }))
						.catch(() => undefined);
				}
				return add({ payload: { kind: "remote", irohEndpointId: endpointId, code } });
			}
			return add({ payload: { kind: "remote", url: urlOf(address), code } });
		},
		done: onPaired,
		other: "address",
	});
	return (
		<Dialog open onOpenChange={(next) => !next && !form.busy && onClose()}>
			<DialogContent
				className="gap-5 text-sm sm:max-w-2xl"
				onOpenAutoFocus={(event) => {
					// The first field, not the copy button before it.
					event.preventDefault();
					form.address.current?.focus();
				}}
			>
				<DialogHeader>
					<DialogTitle>Pair a Machine</DialogTitle>
					<DialogDescription>Only this computer reaches it.</DialogDescription>
				</DialogHeader>
				<form noValidate onSubmit={submit} className="flex min-w-0 flex-col gap-5">
					<div className="flex flex-col divide-y divide-edge rounded-xl border border-edge">
						<DialogRow
							top
							title="Run on the Machine"
							description="It prints a code and endpoint ID, valid 10 minutes"
						>
							<CopyCommand command={PAIR_COMMAND} />
						</DialogRow>
						<DialogRow
							top
							title="Address or Endpoint ID"
							description="Direct address (host:port) or endpoint ID from codework machine pair"
							htmlFor={form.field("address").id}
						>
							<Input
								{...form.field("address")}
								value={address}
								placeholder="host:port or endpoint ID"
								className={`${quietField} font-mono text-xs md:text-xs`}
								onChange={(event) => {
									setAddress(event.target.value);
									form.clear("address");
								}}
							/>
							<Message>
								{form.error("address") ||
									(!byEndpoint && isPlain(urlOf(address)) && (
										<p className="text-xs text-warning">{NOT_ENCRYPTED}</p>
									))}
							</Message>
						</DialogRow>
						<DialogRow
							top
							title="Pairing Code"
							description="The code that command printed"
							htmlFor={form.field("code").id}
						>
							<CodeInput
								{...form.field("code")}
								value={code}
								onChange={(next) => {
									setCode(next);
									form.clear("code");
								}}
							/>
							<Message>{form.error("code")}</Message>
						</DialogRow>
					</div>
					<DialogFooter>
						<Button type="button" variant="ghost" disabled={form.busy} onClick={onClose}>
							Cancel
						</Button>
						<Button type="submit" disabled={form.busy}>
							{form.busy ? "Pairing…" : "Pair Machine"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** Pairs a machine again, at its address, with a new code; set in from the left, under a notice's title. */
export function PairAgain({ server, autoFocus = false }: { server: RemoteServerStatus; autoFocus?: boolean }) {
	const update = useAtomSet(updateAtom, { mode: "promise" });
	const form = usePairForm();
	const [code, setCode] = useState("");
	const submit = form.submit({
		check: () => checkCode(code),
		pair: () => update({ payload: { id: server.id, code } }),
		done: () => setCode(""),
		other: "code",
	});
	return (
		<div className="flex flex-col gap-3 py-3.5 pr-4 pl-11">
			<span className="text-xs font-book text-ink-muted">
				Run this on {server.name}, then enter the code it prints. Valid 10 minutes.
			</span>
			<CopyCommand command={PAIR_COMMAND} />
			<form noValidate onSubmit={submit} className="flex min-w-0 flex-col gap-1.5">
				<div className="flex min-w-0 items-center gap-2">
					<label htmlFor={form.field("code").id} className="sr-only">
						Pairing Code
					</label>
					<CodeInput
						{...form.field("code")}
						autoFocus={autoFocus}
						value={code}
						className="flex-1"
						onChange={(next) => {
							setCode(next);
							form.clear("code");
						}}
					/>
					<Button type="submit" size="sm" className="min-w-24" disabled={form.busy}>
						{form.busy ? "Pairing…" : "Pair Again"}
					</Button>
				</div>
				{form.error("code")}
			</form>
		</div>
	);
}
