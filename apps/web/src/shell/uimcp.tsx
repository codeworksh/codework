import type { Prefs, TerminalID } from "@codeworksh/contract";
import { uiMcpTopics } from "@codeworksh/contract";
import { type AgentStep, getUiAgent, setUiAgentAllow } from "@codeworksh/ui";
import type {
	ConfirmOptions,
	InputOptions,
	Interact,
	NotifyOptions,
	OpenWhere,
	PickOptions,
	Registry,
	StatusRecord,
	StatusScope,
} from "@codeworksh/widget/view";
import { RegistryContext as AtomRegistryContext } from "@effect/atom-react";
import { Effect, Fiber, Schedule, type Schema, Stream } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { useContext, useEffect } from "react";

import { Server } from "../kernel/rpc";
import { colorSchemeAtom, DEFAULT_SKIN, skinAtom } from "../theme";
import { terminalSyncAtom } from "../widgets/terminal/data";
import {
	activeRegionAtom,
	activeTabIdAtom,
	countPanes,
	findPane,
	MAX_SPLIT_PANES,
	prefsAtom,
	settingsAddressAtom,
	type ShellController,
	tabsListAtom,
	workspaceViewAtom,
} from "./store";

export interface HandoffProvenance {
	readonly fromSessionId: string;
	readonly fromTitle: string;
	readonly hop: number;
}

export const DRAFT_SYNC_EVENT = "codework:draft-sync";

/** Ephemeral in-memory map of messageId -> agent handoff provenance received live over `ui-mcp/handoff`. */
export const handoffProvenanceAtom = Atom.make<ReadonlyMap<string, HandoffProvenance>>(new Map()).pipe(Atom.keepAlive);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const asBoolean = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

/**
 * Headless browser-side bridge for the opt-in Desktop UI-as-MCP server.
 * Subscribes to ephemeral `ui-mcp/bridge` requests over the existing app-server WebSocket and
 * replies on `ui-mcp/reply`, keeping `@ui-sdk` `createAgent()`, `interact.*`, `shell.*`, and
 * live workspace inspection reachable without polling or SQLite event bloat.
 */
export function UiMcpBridge({
	controller,
	interact,
	registry,
}: {
	readonly controller: ShellController;
	readonly interact: Interact;
	readonly registry: Registry;
}) {
	const atomRegistry = useContext(AtomRegistryContext);

	useEffect(() => {
		setUiAgentAllow(async (step) => {
			if (step.confirm === undefined) return true;
			const result = await interact.confirm({
				title: step.confirm,
				description: `Agent requested ${step.action} on ${step.label ?? step.component}.`,
				confirm: "Allow",
				cancel: "Deny",
				danger: true,
			});
			return result.ok && result.value === true;
		});
		return () => {
			setUiAgentAllow(() => true);
		};
	}, [interact]);

	useEffect(() => {
		const handleBridgeRequest = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
			try {
				switch (method) {
					case "workspace.read": {
						const tabs = atomRegistry.get(tabsListAtom);
						const activeTabId = atomRegistry.get(activeTabIdAtom) ?? tabs[0]?.id ?? null;
						const prefs = atomRegistry.get(prefsAtom);
						const settingsAddress = atomRegistry.get(settingsAddressAtom);
						const workspaceView = atomRegistry.get(workspaceViewAtom);
						return {
							ok: true,
							value: {
								activeTabId,
								activeRegion: atomRegistry.get(activeRegionAtom),
								lpOpened: prefs.lpOpened,
								lpWidth: prefs.lpWidth,
								settingsOpen: settingsAddress !== null,
								settingsAddress,
								workspaceView,
								tabs,
							},
						};
					}

					case "pane.focused": {
						const tabs = atomRegistry.get(tabsListAtom);
						const activeTabId = atomRegistry.get(activeTabIdAtom);
						const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
						const pane = activeTab === undefined ? undefined : findPane(activeTab.layout, activeTab.focused);
						return {
							ok: true,
							value:
								pane === undefined
									? null
									: {
											tabId: activeTab!.id,
											paneId: pane.id,
											kind: pane.kind,
											address: pane.address,
											title: pane.title ?? null,
											maximized: pane.maximized ?? null,
											zoomed: activeTab!.zoomed ?? null,
											rp: pane.rp,
											bp: pane.bp,
										},
						};
					}

					case "snapshot": {
						const controls = getUiAgent().snapshot();
						return { ok: true, value: controls };
					}

					case "query": {
						const text = asString(params.text);
						const within = asString(params.within);
						const kind = asString(params.kind);
						const closed = asBoolean(params.closed);
						const result = await getUiAgent().query({
							...(text === undefined ? {} : { text }),
							...(within === undefined ? {} : { within }),
							...(kind === undefined ? {} : { kind }),
							...(closed === undefined ? {} : { closed }),
							...(typeof params.from === "number" ? { from: params.from } : {}),
						});
						if (!Array.isArray(result) && "error" in result) {
							return { ok: false, why: "failed", detail: result.error };
						}
						return { ok: true, value: result };
					}

					case "act": {
						const steps = Array.isArray(params.steps) ? (params.steps as Array<AgentStep>) : [];
						const outcome = await getUiAgent().act({ steps });
						return outcome.ok
							? outcome
							: {
									...outcome,
									why: "failed",
									detail: outcome.error?.message ?? "UI action failed.",
								};
					}

					case "commands.list": {
						const list = registry.commands().map((cmd) => ({
							id: cmd.id,
							title: cmd.title,
							...(cmd.group === undefined ? {} : { group: cmd.group }),
							...(cmd.shortcut === undefined ? {} : { shortcut: cmd.shortcut }),
							risk: cmd.risk ?? "ui",
						}));
						return { ok: true, value: list };
					}

					case "command.run": {
						const id = asString(params.id);
						const args = isRecord(params.args) ? params.args : undefined;
						if (id === undefined) return { ok: false, why: "failed", detail: "Missing command id." };
						const command = registry.commands().find((c) => c.id === id);
						if (command === undefined) {
							return { ok: false, why: "failed", detail: `Unknown command: ${id}` };
						}
						const result = await command.run(args);
						return { ok: true, id, ...(result === undefined ? {} : { result }) };
					}

					case "open": {
						const address = asString(params.address);
						if (address === undefined) return { ok: false, why: "failed", detail: "Missing address." };
						const where = asString(params.where) as OpenWhere | undefined;
						const focus = asBoolean(params.focus) ?? false;
						if (where === "split-right" || where === "split-down") {
							const tabs = atomRegistry.get(tabsListAtom);
							const activeTab = tabs.find((t) => t.id === atomRegistry.get(activeTabIdAtom)) ?? tabs[0];
							if (activeTab !== undefined && countPanes(activeTab.layout) >= MAX_SPLIT_PANES) {
								return {
									ok: false,
									why: "failed",
									detail: `Split pane limit (${MAX_SPLIT_PANES}) reached.`,
								};
							}
						}
						controller.openAddress(address, {
							...(where === undefined ? {} : { where }),
							focus,
						});
						const activeTabId = atomRegistry.get(activeTabIdAtom) ?? null;
						return { ok: true, address, where: where ?? "smart", focus, activeTabId };
					}

					case "status": {
						const scope = params.scope as StatusScope;
						const id = asString(params.id) ?? "status";
						const state = asString(params.state) as StatusRecord["state"];
						const statusKind = asString(params.kind) as StatusRecord["kind"];
						const msg = asString(params.msg);
						if (state === "clear") {
							controller.api.status.clear(scope, id);
						} else {
							controller.api.status.set({
								scope,
								id,
								state,
								...(statusKind === undefined ? {} : { kind: statusKind }),
								...(msg === undefined ? {} : { msg }),
								...(typeof params.progress === "number" ? { progress: params.progress } : {}),
							});
						}
						return { ok: true, scope, id, state };
					}

					case "interact.input":
						return await interact.input(params as unknown as InputOptions);

					case "interact.pick":
						return await interact.pick(params as unknown as PickOptions);

					case "interact.confirm":
						return await interact.confirm(params as unknown as ConfirmOptions);

					case "interact.notify": {
						interact.notify(params as unknown as NotifyOptions);
						return { ok: true };
					}

					case "prefs.apply": {
						const next = params.prefs as Prefs | undefined;
						if (next !== undefined) {
							controller.applyPrefs(next);
							if (atomRegistry.get(colorSchemeAtom) !== next.theme) {
								atomRegistry.set(colorSchemeAtom, next.theme);
							}
							const nextSkin = next.skin ?? DEFAULT_SKIN;
							if (atomRegistry.get(skinAtom) !== nextSkin) {
								atomRegistry.set(skinAtom, nextSkin);
							}
						}
						return { ok: true };
					}

					case "draft.sync": {
						const key = asString(params.key);
						const text = asString(params.text);
						if (key !== undefined && text !== undefined) {
							try {
								if (text === "") localStorage.removeItem(`codework:draft:${key}`);
								else localStorage.setItem(`codework:draft:${key}`, text);
							} catch {
								// Ignore storage errors in restricted contexts.
							}
							window.dispatchEvent(new CustomEvent(DRAFT_SYNC_EVENT, { detail: { key, text } }));
						}
						return { ok: true };
					}

					case "terminal.sync": {
						const terminalId = asString(params.terminalId) as TerminalID | undefined;
						const prev = atomRegistry.get(terminalSyncAtom);
						atomRegistry.set(terminalSyncAtom, {
							seq: prev.seq + 1,
							...(terminalId === undefined ? {} : { terminalId }),
						});
						return { ok: true };
					}

					default:
						return { ok: false, why: "failed", detail: `Unknown bridge method: ${method}` };
				}
			} catch (error) {
				return {
					ok: false,
					why: "failed",
					detail: error instanceof Error ? error.message : String(error),
				};
			}
		};

		const fiber = Effect.runFork(
			Effect.scoped(
				Effect.gen(function* () {
					yield* AtomRegistry.mount(atomRegistry, Server.runtime);
					const context = yield* AtomRegistry.getResult(atomRegistry, Server.runtime);
					yield* Server.use((client) =>
						Stream.suspend(() =>
							client("event.subscribe", {
								topics: [uiMcpTopics.bridge, uiMcpTopics.handoff],
							}),
						).pipe(
							Stream.runForEach((item) =>
								Effect.sync(() => {
									if ("_tag" in item) return;
									if (item.topic === uiMcpTopics.handoff && isRecord(item.payload)) {
										const messageId = asString(item.payload.messageId);
										const fromSessionId = asString(item.payload.fromSessionId);
										const fromTitle = asString(item.payload.fromTitle);
										const hop = typeof item.payload.hop === "number" ? item.payload.hop : 1;
										if (messageId !== undefined && fromSessionId !== undefined) {
											const next = new Map(atomRegistry.get(handoffProvenanceAtom));
											next.set(messageId, {
												fromSessionId,
												fromTitle: fromTitle ?? fromSessionId,
												hop,
											});
											atomRegistry.set(handoffProvenanceAtom, next);
										}
										return;
									}
									if (item.topic !== uiMcpTopics.bridge || !isRecord(item.payload)) return;
									const method = asString(item.payload.method);
									const params = isRecord(item.payload.params) ? item.payload.params : {};
									if (method === undefined) return;
									void handleBridgeRequest(method, params).then((reply) => {
										const safePayload = JSON.parse(JSON.stringify(reply ?? null)) as Schema.Json;
										void Effect.runPromise(
											Effect.scoped(
												Server.use((rpc) =>
													rpc("event.publish", {
														topic: uiMcpTopics.reply,
														source: "web",
														cause: item.id,
														ephemeral: true,
														payload: safePayload,
													}),
												).pipe(Effect.provide(context)),
											),
										).catch((err) => {
											console.error("[ui-mcp] failed to publish bridge reply:", err);
										});
									});
								}),
							),
							Effect.retry(Schedule.spaced("1 second")),
						),
					).pipe(Effect.provide(context));
				}),
			),
		);

		return () => {
			Effect.runFork(Fiber.interrupt(fiber));
		};
	}, [atomRegistry, controller, interact, registry]);

	return null;
}
