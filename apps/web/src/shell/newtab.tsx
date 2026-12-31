import { useBus, useViewMeta, type ViewRenderProps } from "@codeworksh/widget/view";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { ChevronDown, Folder, GitFork, Plus, X } from "lucide-react";
import { Option, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useMemo, useState } from "react";

import {
	type AlertItem,
	cleanAlertMessage,
	ComposerAlertStack,
	isUnreachableMessage,
	useDismissibleNotice,
} from "@/components/banner";
import { Composer, ComposerSubmit } from "@/components/composer";
import type { ComposerFileTarget } from "@/components/file-mention";
import { headerTrigger, MachinePicker, useStartMachine } from "@/components/machine";
import { ModelPicker, ThinkingPicker, useAvailableModel, useChoice, useModelsNotice } from "@/components/model";
import { extractPrompt, isDraftEmpty, useSpaceSkills } from "@/components/skill";
import { useWorktreeDefaultMode, WorktreeSelector, type WorktreeSelection } from "@/components/worktree";
import { cn } from "@/lib/utils";
import { machineAtom, type Place, placeAtom, placeLabel } from "../landing/place";
import { sessionAddress } from "../widgets/session/address";
import { useSent } from "../widgets/session/display";
import { handoffs } from "../widgets/session/handoff";
import { projectsAtom, spacesAtom } from "../widgets/session/projects";
import { Json, type Place as Where, topics } from "../widgets/session/schema";
import { cloneBlock, useClone, useCloneNotice } from "./clones";
import { useAddProject } from "./palette";
import { type ShellController } from "./store";

const encodeCreate = Schema.encodeSync(Json.Create);
const decodeCreated = Schema.decodeUnknownOption(Json.Created);
const emptyProjectSpacesAtom = Atom.make(AsyncResult.initial<ReadonlyArray<never>, never>());

const isDirtyCheckoutConflict = (message: string) =>
	/would be overwritten by checkout|local changes to the following files|commit your changes or stash/i.test(message);

function parseQuery(address: string): URLSearchParams {
	const idx = address.indexOf("?");
	return new URLSearchParams(idx === -1 ? "" : address.slice(idx + 1));
}

/**
 * Unified "Start New Session" MP view (`codework://newtab`).
 * Supports pre-fill query params (`project`, `model`, `thinking`, `prompt`) and replaces itself
 * right in this pane when a session is started.
 */
export function NewTabView({
	paneId,
	address,
	compact,
	controller,
}: ViewRenderProps & { readonly controller: ShellController }) {
	useViewMeta({ title: "New Session" });
	const bus = useBus();
	const projectsResult = useAtomValue(projectsAtom);
	const inFlight = useSent();

	const qs = useMemo(() => parseQuery(address), [address]);
	const [query, setQuery] = useState(() => qs.get("prompt") ?? "");
	const setPicked = useAtomSet(machineAtom);
	const setGlobalPlace = useAtomSet(placeAtom);
	const { machines, machine, machineId } = useStartMachine();
	const [localPlace, setLocalPlace] = useState<Place>({ kind: "none" });
	const [choice, setChoice] = useChoice();
	const [worktreeOverride, setWorktreeOverride] = useState<WorktreeSelection>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const addProject = useAddProject((next) => {
		setLocalPlace(next);
	});

	// Apply explicit pre-fill query params (`?project=…`, `?model=…`, `?thinking=…`) when present;
	// a plain `New Session` tab intentionally starts with no project attached.
	useEffect(() => {
		const projectParam = qs.get("project");
		if (projectParam && machine !== undefined) {
			const projects = AsyncResult.isSuccess(projectsResult) ? projectsResult.value : [];
			const found = projects.find((p) => p.path === projectParam || p.name === projectParam);
			const resolvedName = found?.name ?? projectParam.split("/").filter(Boolean).at(-1);
			const next: Place = {
				kind: "folder",
				path: found?.path ?? projectParam,
				...(resolvedName !== undefined ? { name: resolvedName } : {}),
				machineId: found?.machine.id ?? machine.id,
			};
			setLocalPlace(next);
			setGlobalPlace(next);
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
	}, [qs, machine?.id]);

	// Mark this pane's owning tab dirty while composer has unsaved text so LRU never evicts it (even after switching tabs).
	useEffect(() => {
		controller.markPaneDirty(paneId, !isDraftEmpty(query));
		return () => controller.markPaneDirty(paneId, false);
	}, [paneId, controller, query]);

	const place: Place =
		localPlace.kind === "folder" && machine !== undefined && localPlace.machineId === machine.id
			? localPlace
			: { kind: "none" };

	const { thinkingLevel: thinking } = choice;
	const hostDir = place.kind === "folder" ? place.path : undefined;
	const projectId = useMemo(() => {
		if (place.kind !== "folder" || !AsyncResult.isSuccess(projectsResult)) return undefined;
		return projectsResult.value.find((p) => p.path === place.path && p.machine.id === place.machineId)?.id;
	}, [place, projectsResult]);
	const defaultWorktreeMode = useWorktreeDefaultMode(machineId, projectId);
	const worktree: WorktreeSelection = worktreeOverride ?? { mode: defaultWorktreeMode ?? "local" };
	useEffect(() => {
		setWorktreeOverride(undefined);
		setError(undefined);
	}, [hostDir, machineId]);
	const skills = useSpaceSkills(place.kind === "folder" ? place.machineId : undefined, projectId);
	const projectSpacesAtom = useMemo(
		() =>
			place.kind === "folder" && projectId !== undefined
				? spacesAtom(`${place.machineId}/${projectId}`)
				: emptyProjectSpacesAtom,
		[place, projectId],
	);
	const projectSpacesResult = useAtomValue(projectSpacesAtom);
	const filesTarget = useMemo<ComposerFileTarget | undefined>(() => {
		if (place.kind !== "folder" || !AsyncResult.isSuccess(projectSpacesResult)) return undefined;
		const spaces = projectSpacesResult.value;
		if (spaces.length === 0) return undefined;
		const wantedDir = worktree.mode === "worktree" ? (worktree.existingDirectory ?? place.path) : place.path;
		const space =
			spaces.find((s) => s.location === wantedDir) ?? spaces.find((s) => s.kind === "primary") ?? spaces[0];
		if (space === undefined) return undefined;
		return {
			machineId: place.machineId,
			spaceId: space.id,
			directory: space.location,
			spaceRoot: space.location,
		};
	}, [place, projectSpacesResult, worktree]);
	const model = useAvailableModel(hostDir, choice.model, machineId);
	const notice = useDismissibleNotice(`models:${machineId}:${hostDir}`, useModelsNotice(hostDir, machineId));
	const cloneNotice = useDismissibleNotice(`clone:${machineId}:${hostDir}`, useCloneNotice(hostDir, machineId));
	const blocked = cloneBlock(useClone(hostDir, machineId));

	const canSend = place.kind !== "none" && !isDraftEmpty(query) && !pending && blocked === undefined;

	const send = async (override?: WorktreeSelection) => {
		if (!canSend || place.kind !== "folder") return;
		const extracted = extractPrompt(query);
		if (extracted.text === "") return;
		const selection = override ?? worktree;
		const useExisting = selection.mode === "worktree" && selection.existingDirectory !== undefined;
		const where: Where = {
			_tag: "Folder",
			path: useExisting ? selection.existingDirectory! : place.path,
		};
		const createWorktree =
			selection.mode === "worktree" && !useExisting
				? {
						...(selection.baseRef === undefined ? {} : { baseRef: selection.baseRef }),
						...(selection.branch === undefined || selection.branch.trim() === ""
							? {}
							: { branch: selection.branch.trim() }),
						...(selection.startFromRemote === true ? { startFromRemote: true } : {}),
					}
				: undefined;
		setPending(true);
		const prompt = {
			id: crypto.randomUUID(),
			text: extracted.text,
			...(extracted.skills.length === 0 ? {} : { skills: extracted.skills }),
			createdAt: Date.now(),
		};
		const created = await bus
			.request({
				topic: topics.create,
				payload: encodeCreate({
					place: where,
					...(useExisting ? { hostDir: place.path } : {}),
					...(selection.mode === "local" && selection.branch !== undefined ? { branch: selection.branch } : {}),
					...(selection.mode === "local" && selection.baseRef !== undefined ? { baseRef: selection.baseRef } : {}),
					...(createWorktree === undefined ? {} : { worktree: createWorktree }),
					...(machineId === undefined ? {} : { machineId }),
					messageId: prompt.id,
					text: prompt.text,
					...(extracted.skills.length === 0 ? {} : { skills: extracted.skills }),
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
		controller.replacePaneById(paneId, nextAddr, { title });
	};

	const alerts: AlertItem[] = [];
	if (notice !== undefined) alerts.push(notice);
	if (cloneNotice !== undefined) alerts.push(cloneNotice);
	if (error !== undefined) {
		const unreachable = isUnreachableMessage(error);
		const targetBranch = worktree.mode === "local" ? worktree.branch : undefined;
		const offerWorktree = !unreachable && targetBranch !== undefined && isDirtyCheckoutConflict(error);
		alerts.push({
			id: "create-error",
			title: unreachable ? "Not Sent" : "Could Not Start Session",
			description: unreachable ? error : cleanAlertMessage(error),
			tone: unreachable ? "warning" : "error",
			...(offerWorktree
				? {
						actions: [
							{
								label: "Create Worktree",
								icon: GitFork,
								disabled: pending,
								onClick: () => {
									const next: WorktreeSelection = { mode: "worktree", baseRef: targetBranch };
									setWorktreeOverride(next);
									setError(undefined);
									void send(next);
								},
							},
						],
					}
				: {}),
			onDismiss: () => setError(undefined),
		});
	}

	return (
		<div className="flex h-full min-h-0 flex-col overflow-y-auto overscroll-none px-[var(--cw-space-4)] py-[var(--cw-space-6)] select-none">
			<div className="mx-auto flex w-full max-w-conversation flex-1 flex-col justify-center gap-3">
				<div className="flex flex-col gap-1.5">
					<h1 className={cn("font-[550] tracking-tight text-balance text-ink", compact ? "text-lg" : "text-2xl")}>
						What should we work on?
					</h1>

					{/* Machine & Project selector row (bleeds -ml-2 so icon aligns flush with heading & composer left edge) */}
					<div className="-ml-2 flex min-h-8 min-w-0 items-center gap-1 [--machine-ready:var(--cw-success)] [&>button]:h-8 [&>button]:shrink [&_button:focus-visible]:ring-1 [&_button:focus-visible]:ring-inset [&_button:focus-visible]:ring-ink/35 [&>button]:text-ink-muted [&>button:hover]:text-ink [&>button[data-open]]:text-ink">
						{machine === undefined ? (
							<div className="h-8 w-32" aria-hidden />
						) : (
							<MachinePicker
								machines={machines}
								value={machine}
								onChange={(next) => {
									setPicked(next.isDefault ? undefined : next.id);
									if (next.id !== machine.id) {
										setLocalPlace({ kind: "none" });
										setGlobalPlace({ kind: "none" });
									}
								}}
							/>
						)}
						<div className="flex min-w-0 items-center">
							<button
								type="button"
								aria-haspopup="dialog"
								title={place.kind === "folder" ? place.path : undefined}
								onClick={addProject}
								className={cn(headerTrigger, "h-8 max-w-80 shrink")}
							>
								{place.kind === "none" ? (
									<Plus className="size-3.5 shrink-0" aria-hidden />
								) : (
									<Folder className="size-3.5 shrink-0" aria-hidden />
								)}
								<span className="truncate">{placeLabel(place)}</span>
								{place.kind !== "none" && (
									<ChevronDown className="size-3 shrink-0 text-ink-muted" aria-hidden />
								)}
							</button>
							{place.kind === "folder" && (
								<button
									type="button"
									aria-label={`Detach ${placeLabel(place)}`}
									title="Detach project"
									onClick={() => {
										setLocalPlace({ kind: "none" });
										setGlobalPlace({ kind: "none" });
									}}
									className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-ink-muted transition-[scale,background-color,color] duration-150 ease-out hover:bg-selection hover:text-ink outline-none motion-safe:active:scale-[0.97]"
								>
									<X size={12} aria-hidden />
								</button>
							)}
						</div>
					</div>
				</div>

				{/* Composer */}
				<div className="relative w-full">
					<ComposerAlertStack items={alerts} />
					<Composer
						className="cw-new-session-composer"
						autoFocus
						value={query}
						onChange={setQuery}
						skills={skills}
						filesTarget={filesTarget}
						onSubmit={() => void send()}
						placeholder="Ask anything, @ files, $ skills, / commands"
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
						tray={
							place.kind === "folder" ? (
								<WorktreeSelector
									directory={place.path}
									machineId={machineId}
									projectId={projectId}
									value={worktree}
									onChange={(next) => {
										setWorktreeOverride(next);
										setError(undefined);
									}}
									variant="tray"
									side="bottom"
								/>
							) : (
								<div className="h-7 w-full" aria-hidden />
							)
						}
					/>
				</div>
			</div>
		</div>
	);
}
