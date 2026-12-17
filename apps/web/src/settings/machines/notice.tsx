import type { RemoteServerStatus } from "@codeworksh/contract";
import { Clock, Unlink, ShieldAlert } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { Button } from "@codeworksh/ui";
import { PairAgain } from "./pair";

const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;

/** How far this computer's clock is from the Machine's, for a skew of the Machine's minus this one's. */
const apart = (skew: number) => {
	const minutes = Math.round(Math.abs(skew) / 60_000);
	const amount =
		minutes < 120
			? unit(minutes, "Minute")
			: minutes < 2880
				? unit(Math.round(minutes / 60), "Hour")
				: unit(Math.round(minutes / 1440), "Day");
	return `${amount} ${skew > 0 ? "Behind" : "Ahead"}`;
};

/**
 * What keeps a paired machine from connecting, in one card above its details: not paired, another
 * Machine Key at its address, or clocks apart. Pairing again opens inside the card when it can help.
 */
export function Notice({ server }: { readonly server: RemoteServerStatus }) {
	// Each new problem starts folded, not open from the last one.
	const problem = server.paired ? (server.mismatch?.kind ?? null) : "unpaired";
	return problem === null ? null : <Card key={problem} server={server} />;
}

function Card({ server }: { readonly server: RemoteServerStatus }) {
	const [open, setOpen] = useState(false);
	const openerRef = useRef<HTMLButtonElement>(null);
	const { mismatch } = server;
	const content: { icon: ReactNode; title: string; fact: string; keys?: ReactNode } | null = !server.paired
		? {
				icon: <Unlink size={16} strokeWidth={2.25} className="text-ink-muted" />,
				title: "Not Paired",
				fact: "The machine no longer knows this computer",
			}
		: mismatch?.kind === "machine"
			? {
					icon: <ShieldAlert size={16} className="text-warning" />,
					title: "Different Machine",
					fact:
						mismatch.fingerprint === null
							? "This address does not answer as the paired machine. Nothing is sent to it"
							: "This address answers with another machine key. Nothing is sent to it",
					keys: mismatch.fingerprint !== null && (
						<dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-xs">
							{server.fingerprint !== null && (
								<>
									<dt className="font-sans text-ink-muted">Paired</dt>
									<dd className="min-w-0 truncate text-ink-muted" title={server.fingerprint}>
										{server.fingerprint}
									</dd>
								</>
							)}
							<dt className="font-sans text-ink-muted">Now</dt>
							<dd className="min-w-0 truncate text-warning" title={mismatch.fingerprint}>
								{mismatch.fingerprint}
							</dd>
						</dl>
					),
				}
			: mismatch?.kind === "clock"
				? {
						icon: <Clock size={16} className="text-warning" />,
						title: `Clock Is ${apart(mismatch.skew)}`,
						fact: "Clocks must agree within 5 minutes. Turn on automatic time on both computers",
					}
				: mismatch?.kind === "insecure"
					? {
							icon: <ShieldAlert size={16} className="text-warning" />,
							title: "Encrypted Connection Required",
							fact:
								mismatch.reason === "public_peer"
									? "This machine refuses plain HTTP/WebSocket from public IP addresses. Clear the Address to connect over Iroh, use wss:// behind a trusted TLS proxy, or start the server with --allow-insecure-http"
									: "This machine refuses plain HTTP/WebSocket from remote addresses. Clear the Address to connect over Iroh, use wss:// behind a TLS proxy (such as tailscale serve, Caddy, or NGINX), or start the server with --allow-insecure-http",
						}
					: null;
	if (content === null) return null;
	// Pairing again takes the key the address answers with; it can't mend clocks or plain-HTTP refusal.
	const canPair = mismatch?.kind !== "clock" && mismatch?.kind !== "insecure";
	return (
		<div
			role="status"
			className="-mb-4 flex flex-col overflow-hidden rounded-lg border border-edge bg-frame-top shadow-(--cw-card-shadow)"
		>
			<div className="flex items-start gap-3 px-4 py-3.5">
				<span className="mt-0.5 shrink-0" aria-hidden>
					{content.icon}
				</span>
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<span className="font-medium tabular-nums">{content.title}</span>
					<span className="text-xs font-book text-pretty text-ink-muted">{content.fact}</span>
					{content.keys}
				</div>
				{canPair && !open && (
					<Button
						ref={openerRef}
						type="button"
						size="sm"
						variant="secondary"
						className="shrink-0"
						onClick={() => setOpen(true)}
					>
						Pair Again…
					</Button>
				)}
			</div>
			{canPair && open && (
				<div
					data-escape-scope=""
					onKeyDown={(event) => {
						if (event.key !== "Escape" || event.defaultPrevented) return;
						event.preventDefault();
						event.stopPropagation();
						setOpen(false);
						requestAnimationFrame(() => openerRef.current?.focus({ preventScroll: true }));
					}}
					className="border-t border-edge motion-safe:animate-in motion-safe:duration-150 motion-safe:ease-(--ease-out) motion-safe:fade-in"
				>
					<PairAgain server={server} autoFocus />
				</div>
			)}
		</div>
	);
}
