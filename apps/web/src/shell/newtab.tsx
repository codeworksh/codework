import { useBus, useRegistry, useShell, useViewMeta, type ViewRenderProps } from "@codeworksh/widget/view";
import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { CaretDownIcon, FolderIcon, PlusIcon } from "@phosphor-icons/react";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo, useState } from "react";

import { NoticeSlot } from "@/components/banner";
import { Composer, ComposerSubmit } from "@/components/composer";
import { headerTrigger, MachinePicker, useStartMachine } from "@/components/machine";
import { ModelPicker, ThinkingPicker, useAvailableModel, useChoice, useModelsNotice } from "@/components/model";
import { machineAtom, placeAtom, placeLabel } from "../landing/place";
import { sessionAddress } from "../widgets/session/address";
import { useSent } from "../widgets/session/display";
import { handoffs } from "../widgets/session/handoff";
import { projectsAtom } from "../widgets/session/projects";
import { Json, type Place as Where, topics } from "../widgets/session/schema";
import { cloneBlock, useClone, useCloneNotice } from "./clones";
import { useAddProject } from "./palette";
import { activeTabIdAtom, type ShellController } from "./store";

const encodeCreate = Schema.encodeSync(Json.Create);
const decodeCreated = Schema.decodeUnknownOption(Json.Created);

function parseQuery(address: string): URLSearchParams {
	const idx = address.indexOf("?");
	return new URLSearchParams(idx === -1 ? "" : address.slice(idx + 1));
}

/**
 * Unified "Start New Session" MP view (`codework://newtab`).
 * Supports pre-fill query params (`project`, `model`, `thinking`, `prompt`) and replaces itself
 * right in this pane when a session is started, or lets the user jump to an existing session or view.
 */
export function NewTabView({
	paneId,
	address,
	compact,
	controller,
}: ViewRenderProps & { readonly controller: ShellController }) {
	useViewMeta({ title: "New Tab" });
	const bus = useBus();
	const shell = useShell();
	const registry = useRegistry();
	const activeTabId = useAtomValue(activeTabIdAtom);
	const projectsResult = useAtomValue(projectsAtom);
	const inFlight = useSent();

	const qs = useMemo(() => parseQuery(address), [address]);
	const [query, setQuery] = useState(() => qs.get("prompt") ?? "");
	const setPicked = useAtomSet(machineAtom);
	const [chosen, setPlace] = useAtom(placeAtom);
	const { machines, machine, machineId } = useStartMachine();
	const [choice, setChoice] = useChoice();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const [filter, setFilter] = useState("");
	const addProject = useAddProject();

	// Apply pre-fill query params once on mount if provided.
	useEffect(() => {
		const projectParam = qs.get("project");
		if (projectParam && machine !== undefined) {
			const projects = AsyncResult.isSuccess(projectsResult) ? projectsResult.value : [];
			const found = projects.find((p) => p.path === projectParam || p.name === projectParam);
			const resolvedName = found?.name ?? projectParam.split("/").filter(Boolean).at(-1);
			setPlace({
				kind: "folder",
				path: found?.path ?? projectParam,
				...(resolvedName !== undefined ? { name: resolvedName } : {}),
				machineId: found?.machine.id ?? machine.id,
			});
		}
		const modelParam = qs.get("model");
		if (modelParam && modelParam.includes("/")) {
			const slash = modelParam.indexOf("/");
			const provider = modelParam.slice(0, slash);
			const id = modelParam.slice(slash + 1);
			if (provider && id) setChoice({ ...choice, model: { provider, id } });
		}
		const thinkingParam = qs.get("thinking");
		if (
			thinkingParam === "off" ||
			thinkingParam === "low" ||
			thinkingParam === "medium" ||
			thinkingParam === "high"
		) {
			setChoice({ ...choice, thinkingLevel: thinkingParam });
		}
	}, [qs]);

	// Mark tab dirty while composer has unsaved text so LRU never evicts it.
	useEffect(() => {
		if (activeTabId === undefined) return;
		controller.markTabDirty(activeTabId, query.trim().length > 0);
		return () => controller.markTabDirty(activeTabId, false);
	}, [activeTabId, controller, query]);

	// Default to the first available project on this machine if no folder is picked yet.
	const projects = AsyncResult.isSuccess(projectsResult) ? projectsResult.value : [];
	const fallbackProject = useMemo(
		() => projects.find((p) => p.onHost && (machine === undefined || p.machine.id === machine.id)),
		[projects, machine],
	);
	const place =
		chosen.kind === "folder" && machine !== undefined && chosen.machineId === machine.id
			? chosen
			: fallbackProject !== undefined
				? ({
						kind: "folder",
						path: fallbackProject.path,
						name: fallbackProject.name,
						machineId: fallbackProject.machine.id,
					} as const)
				: ({ kind: "none" } as const);

	const { thinkingLevel: thinking } = choice;
	const hostDir = place.kind === "folder" ? place.path : undefined;
	const model = useAvailableModel(hostDir, choice.model, machineId);
	const notice = useModelsNotice(hostDir, machineId);
	const cloneNotice = useCloneNotice(hostDir, machineId);
	const blocked = cloneBlock(useClone(hostDir, machineId));

	const canSend = place.kind !== "none" && query.trim() !== "" && !pending && blocked === undefined;

	const send = async () => {
		if (!canSend || place.kind !== "folder") return;
		const where: Where = { _tag: "Folder", path: place.path };
		setPending(true);
		setError(undefined);
		const prompt = { id: crypto.randomUUID(), text: query.trim(), createdAt: Date.now() };
		const created = await bus
			.request({
				topic: topics.create,
				payload: encodeCreate({
					place: where,
					...(machineId === undefined ? {} : { machineId }),
					messageId: prompt.id,
					text: prompt.text,
					...(model === undefined ? {} : { model }),
					...(thinking === undefined ? {} : { thinkingLevel: thinking }),
				}),
			})
			.then((reply) => Option.getOrUndefined(decodeCreated(reply.payload)))
			.catch(() => undefined);
		setPending(false);
		if (created?._tag !== "Created") {
			setError(created?.message ?? "The CodeWork server is not reachable.");
			return;
		}
		inFlight.prompt(created.sessionId, prompt.id);
		handoffs.set(created.sessionId, prompt);
		const nextAddr = sessionAddress(created.sessionId);
		const title = `${placeLabel(place)} / ${prompt.text.slice(0, 48)}`;
		if (activeTabId !== undefined) {
			controller.replacePaneAddress(activeTabId, paneId, nextAddr, { title });
		} else {
			shell.open(nextAddr, { where: "tab", focus: true });
		}
	};

	const recentSessions = useMemo(() => {
		const needle = filter.trim().toLowerCase();
		const rows: Array<{ readonly id: string; readonly title: string; readonly project: string }> = [];
		for (const project of projects) {
			for (const session of project.sessions) {
				const full = `${project.name} / ${session.title}`;
				if (needle === "" || full.toLowerCase().includes(needle)) {
					rows.push({ id: session.id, title: session.title, project: project.name });
				}
			}
		}
		return rows.slice(0, 6);
	}, [projects, filter]);

	const quickViews = registry.navItems("views");

	return (
		<div className="flex h-full min-h-0 flex-col overflow-y-auto overscroll-none px-[var(--cw-space-4)] py-[var(--cw-space-6)] select-none">
			<div className="mx-auto flex w-full max-w-conversation flex-1 flex-col justify-center gap-4">
				<div className="px-1">
					<h1
						className={
							compact
								? "text-[16px] font-medium text-[var(--cw-ink)]"
								: "text-[20px] font-medium text-[var(--cw-ink)]"
						}
					>
						What should we work on?
					</h1>
				</div>

				{/* Machine & Project selector row */}
				<div className="flex h-7 min-w-0 items-center gap-1 px-0.5">
					{machine === undefined ? (
						<div className="h-7 w-32" aria-hidden />
					) : (
						<MachinePicker
							machines={machines}
							value={machine}
							onChange={(next) => {
								setPicked(next.isDefault ? undefined : next.id);
								if (next.id !== machine.id) setPlace({ kind: "none" });
							}}
						/>
					)}
					<button
						type="button"
						title={place.kind === "folder" ? place.path : undefined}
						onClick={addProject}
						className={headerTrigger}
					>
						<FolderIcon className="size-3.5 shrink-0" aria-hidden />
						<span className="truncate">{placeLabel(place)}</span>
						{place.kind === "none" ? (
							<PlusIcon className="size-3 shrink-0 text-ink-muted" aria-hidden />
						) : (
							<CaretDownIcon className="size-3 shrink-0 text-ink-muted" aria-hidden />
						)}
					</button>
					{error !== undefined && <span className="ml-auto truncate text-2xs text-destructive">{error}</span>}
				</div>

				{/* Composer */}
				<div className="relative w-full">
					<Composer
						autoFocus
						value={query}
						onChange={setQuery}
						onSubmit={() => void send()}
						placeholder="Describe a task or ask a question…"
						controls={
							<>
								<ModelPicker
									hostDir={hostDir}
									machineId={machineId}
									value={model}
									onChange={(next) => setChoice({ ...choice, model: next })}
								/>
								<ThinkingPicker
									hostDir={hostDir}
									machineId={machineId}
									model={model}
									value={thinking}
									onChange={(level) => setChoice({ ...choice, thinkingLevel: level })}
								/>
							</>
						}
						actions={
							<ComposerSubmit
								label="Start session"
								disabled={!canSend}
								{...(blocked === undefined ? {} : { title: blocked })}
							/>
						}
					/>
					<NoticeSlot notice={cloneNotice ?? notice} />
				</div>

				{/* Quick jump to existing sessions or views right into this pane */}
				{(recentSessions.length > 0 || quickViews.length > 0) && (
					<div className="mt-2 flex flex-col gap-2 px-1">
						<div className="flex items-center justify-between gap-2">
							<span className="text-[11px] font-medium text-[var(--cw-ink-muted)]">Jump to Recent or View</span>
							{projects.length > 0 && (
								<input
									type="search"
									value={filter}
									onChange={(e) => setFilter(e.target.value)}
									placeholder="Filter sessions…"
									aria-label="Filter recent sessions"
									className="h-6 w-44 rounded-[var(--cw-radius-sm)] border border-[var(--cw-edge)] bg-[var(--cw-frame-top)] px-2 text-[11.5px] text-[var(--cw-ink)] placeholder:text-[var(--cw-ink-muted)] outline-none focus-visible:border-[var(--cw-edge-focus)]"
								/>
							)}
						</div>

						{quickViews.length > 0 && (
							<div className="flex flex-wrap gap-1.5">
								{quickViews.map((item) => {
									const Icon = item.icon;
									return (
										<button
											key={item.id}
											type="button"
											onClick={() => {
												if (item.opens && activeTabId !== undefined) {
													controller.replacePaneAddress(activeTabId, paneId, item.opens, {
														title: item.title,
													});
												} else if (item.onSelect) {
													item.onSelect();
												}
											}}
											className="inline-flex h-7 items-center gap-1.5 rounded-[var(--cw-radius-md)] border border-[var(--cw-edge)] bg-[var(--cw-selection-subtle)] px-2.5 text-[12px] font-medium text-[var(--cw-ink-secondary)] hover:bg-[var(--cw-selection-hover)] hover:text-[var(--cw-ink)]"
										>
											<Icon size={13} aria-hidden />
											<span>{item.title}</span>
										</button>
									);
								})}
							</div>
						)}

						{recentSessions.length > 0 && (
							<div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
								{recentSessions.map((item) => (
									<button
										key={item.id}
										type="button"
										onClick={() => {
											const addr = sessionAddress(item.id);
											if (activeTabId !== undefined) {
												controller.replacePaneAddress(activeTabId, paneId, addr, {
													title: `${item.project} / ${item.title}`,
												});
											} else {
												shell.open(addr, { where: "tab", focus: true });
											}
										}}
										className="flex h-7 items-center gap-1.5 rounded-[var(--cw-radius-sm)] px-2 text-left text-[12px] text-[var(--cw-ink-secondary)] hover:bg-[var(--cw-selection-subtle)] hover:text-[var(--cw-ink)]"
									>
										<span className="max-w-[90px] shrink-0 truncate text-[var(--cw-ink-muted)]">
											{item.project}
										</span>
										<span className="shrink-0 opacity-40">/</span>
										<span className="min-w-0 flex-1 truncate">{item.title}</span>
									</button>
								))}
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
