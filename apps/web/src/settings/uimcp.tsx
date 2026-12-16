import type { UiMcpStatus } from "@codeworksh/contract";
import { Button, Switch, toast } from "@codeworksh/ui";
import { RegistryContext } from "@effect/atom-react";
import { ArrowsClockwiseIcon, CopyIcon } from "@phosphor-icons/react";
import { Effect } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { useContext, useEffect, useState } from "react";

import { Server } from "../kernel/rpc";
import { Group, Row, Section } from "./blocks";

export function DesktopUiMcpSection() {
	const atomRegistry = useContext(RegistryContext);
	const [status, setStatus] = useState<UiMcpStatus | null>(null);
	const [busy, setBusy] = useState(false);

	const runRpc = <A, E>(use: (client: typeof Server.Service) => Effect.Effect<A, E>) =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* AtomRegistry.mount(atomRegistry, Server.runtime);
					const context = yield* AtomRegistry.getResult(atomRegistry, Server.runtime);
					return yield* Server.use(use).pipe(Effect.provide(context));
				}),
			),
		);

	useEffect(() => {
		let active = true;
		void Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* AtomRegistry.mount(atomRegistry, Server.runtime);
					const context = yield* AtomRegistry.getResult(atomRegistry, Server.runtime);
					return yield* Server.use((client) => client("uiMcp.status", undefined)).pipe(Effect.provide(context));
				}),
			),
		)
			.then((next) => {
				if (active) setStatus(next);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [atomRegistry]);

	const toggleEnabled = (enabled: boolean) => {
		setBusy(true);
		void runRpc((client) => client("uiMcp.setEnabled", { enabled }))
			.then((next) => {
				setStatus(next);
				toast.success(enabled ? "Desktop UI MCP enabled" : "Desktop UI MCP disabled");
			})
			.catch((error: unknown) => {
				toast.error(error instanceof Error ? error.message : "Failed to update Desktop UI MCP.");
			})
			.finally(() => setBusy(false));
	};

	const rotateToken = () => {
		setBusy(true);
		void runRpc((client) => client("uiMcp.rotateToken", undefined))
			.then((next) => {
				setStatus(next);
				toast.success("Rotated Desktop UI MCP bearer token");
			})
			.catch((error: unknown) => {
				toast.error(error instanceof Error ? error.message : "Failed to rotate token.");
			})
			.finally(() => setBusy(false));
	};

	const copyText = (label: string, value: string | null) => {
		if (value === null) return;
		void navigator.clipboard
			.writeText(value)
			.then(() => toast.success(`Copied ${label}`))
			.catch(() => toast.error(`Could not copy ${label}`));
	};

	return (
		<Section
			title="Desktop UI MCP"
			description="Opt-in local loopback MCP server exposing desktop UI resources (ui://*) and interaction verbs. Local sessions only."
		>
			<Group>
				<Row
					title="Enable Desktop UI MCP"
					description={
						status?.running
							? `Listening on ${status.url}${status.clientConnected ? " · Window connected" : " · Waiting for window"}`
							: "Disabled by default. Starts a dedicated 127.0.0.1 loopback MCP server with its own bearer token."
					}
				>
					<Switch
						aria-label="Enable Desktop UI MCP"
						checked={status?.enabled ?? false}
						disabled={busy || status === null}
						onCheckedChange={(checked) => toggleEnabled(checked)}
					/>
				</Row>
				{status?.running && status.url !== null && (
					<Row title="Loopback Endpoint" description={status.url}>
						<Button size="sm" variant="secondary" onClick={() => copyText("endpoint URL", status.url)}>
							<CopyIcon size={13} aria-hidden />
							<span>Copy URL</span>
						</Button>
					</Row>
				)}
				{status?.running && status.token !== null && (
					<Row
						title="Bearer Token"
						description="Dedicated token for the UI MCP server (separate from the app server RPC credential)."
					>
						<div className="flex items-center gap-2" data-agent-secret="true">
							<Button size="sm" variant="secondary" onClick={() => copyText("bearer token", status.token)}>
								<CopyIcon size={13} aria-hidden />
								<span>Copy Token</span>
							</Button>
							<Button size="sm" variant="ghost" disabled={busy} onClick={rotateToken}>
								<ArrowsClockwiseIcon size={13} aria-hidden />
								<span>Rotate</span>
							</Button>
						</div>
					</Row>
				)}
			</Group>
		</Section>
	);
}
