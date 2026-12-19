import {
	Command,
	CommandEmpty,
	CommandInput,
	CommandItem,
	CommandList,
	Menu,
	MenuContent,
	MenuItem,
	MenuTrigger,
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@codeworksh/ui";
import { Brain, Check, ChevronDown, Cpu, FileSearch, Search } from "lucide-react";
import { type ModelProvider, ThinkingLevel } from "@codeworksh/widget/codework";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Cause, Option, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { useRef, useState } from "react";

import { Server } from "../kernel/rpc";
import { codeworkKey, problemAtom } from "../kernel/servers";
import { connectorsMachineAtom } from "../settings/connectors/atoms";
import { openInShell } from "../shell/shell";
import type { Notice } from "./banner";
import { OpenMachineSettings } from "./offline";
import { ProviderIcon } from "./provider";

export interface ModelRef {
	readonly provider: string;
	readonly id: string;
}

/** The start page's last model and reasoning picks; absent ones leave it to settings. */
const Choice = Schema.Struct({
	model: Schema.optionalKey(Schema.Struct({ provider: Schema.String, id: Schema.String })),
	thinkingLevel: Schema.optionalKey(ThinkingLevel),
});
export type Choice = typeof Choice.Type;
const decodeChoice = Schema.decodeUnknownOption(Schema.fromJsonString(Choice));
const choiceKey = "codework.landing.choice";

function savedChoice(): Choice {
	try {
		return Option.getOrElse(decodeChoice(localStorage.getItem(choiceKey)), () => ({}));
	} catch {
		// Storage can be unavailable; settings decide.
		return {};
	}
}

/** The picks, kept in this window's storage so the start page reopens on them, after a restart too. */
export function useChoice() {
	const [choice, setChoice] = useState<Choice>(savedChoice);
	const update = (next: Choice) => {
		setChoice(next);
		try {
			localStorage.setItem(choiceKey, JSON.stringify(next));
		} catch {
			// The picks still apply until the page closes.
		}
	};
	return [choice, update] as const;
}

/**
 * The models a session in `hostDir` on `machineId` can use: each machine has its own providers and
 * credentials, and each folder its own, since its settings may add some. Keyed as one string.
 */
const modelsAtom = Atom.family((key: string) => {
	const [machineId, hostDir] = JSON.parse(key) as [string | null, string | null];
	return Server.query(
		"models.list",
		{ ...(machineId === null ? {} : { machineId }), ...(hostDir === null ? {} : { hostDir }) },
		{ reactivityKeys: codeworkKey },
	);
});
const modelsOf = (hostDir: string | undefined, machineId: string | undefined) =>
	modelsAtom(JSON.stringify([machineId ?? null, hostDir ?? null]));

/**
 * A broken settings file, as the composer's notice; it names the file, which the reader fixes. Any
 * other failure is the server's, which the pickers' place already points to.
 */
export function useModelsNotice(hostDir: string | undefined, machineId?: string): Notice | undefined {
	const result = useAtomValue(modelsOf(hostDir, machineId));
	const error = AsyncResult.isFailure(result) ? Option.getOrUndefined(Cause.findErrorOption(result.cause)) : undefined;
	if (error?._tag !== "Server.ModelsError" || error.source !== "settings") return undefined;
	// The desktop reveals this computer's files only; another machine's file is fixed there.
	const reveal = machineId === undefined ? window.desktopBridge?.reveal : undefined;
	return {
		title: "Settings Error",
		description: error.message,
		tone: "error",
		...(reveal === undefined
			? {}
			: { actions: [{ label: "Reveal", icon: FileSearch, onClick: () => void reveal(error.path) }] }),
	};
}

// The composer toolbar pills share `bg-selection` and its hover.
const trigger =
	"group flex h-8 min-w-0 items-center gap-1.5 rounded-md bg-selection-subtle px-2 text-xs text-ink transition-[scale,background-color,color] duration-150 ease-(--ease-out) outline-none hover:bg-selection-hover focus-visible:ring-2 focus-visible:ring-ring enabled:active:scale-[0.96] data-open:bg-selection-hover disabled:cursor-default disabled:opacity-50 disabled:hover:bg-selection";

/** A model's name and its provider's, when the list has it. */
const lookup = <P extends ModelProvider>(providers: ReadonlyArray<P>, ref: ModelRef) => {
	const provider = providers.find((candidate) => candidate.id === ref.provider);
	const model = provider?.models.find((candidate) => candidate.id === ref.id);
	return provider === undefined || model === undefined ? undefined : { provider, model };
};

/** Strips redundant provider prefixes (e.g. OpenRouter's `DeepSeek: DeepSeek V4.1` or `deepseek/...`). */
function modelOnlyName(raw: string): string {
	const afterColon = raw.replace(/^[^:]+:\s+/, "").trim();
	if (afterColon !== "") {
		const slash = afterColon.indexOf("/");
		return slash === -1 ? afterColon : afterColon.slice(slash + 1);
	}
	return raw;
}

/** Resolves any `ModelRef` (or the settings default when absent) to its model-only display name (no provider prefix). */
export function useModelNameResolver(
	hostDir: string | undefined,
	machineId?: string,
): (value: ModelRef | undefined) => string | undefined {
	const result = useAtomValue(modelsOf(hostDir, machineId));
	const list = AsyncResult.isSuccess(result) ? result.value : undefined;
	return (value: ModelRef | undefined) => {
		const current = value ?? list?.default;
		if (current === undefined) return undefined;
		if (list !== undefined) {
			const found = lookup(list.providers, current);
			if (found !== undefined) return modelOnlyName(found.model.name);
			const fallback = list.default;
			if (
				fallback !== undefined &&
				current.provider === fallback.provider &&
				current.id === fallback.id &&
				fallback.name !== undefined
			) {
				return modelOnlyName(fallback.name);
			}
		}
		return modelOnlyName(current.id);
	};
}

/**
 * `value` while the machine's list can call it, else none, so settings pick one this machine has. A
 * pick made on another machine, for a provider this one is not signed in to, does not carry over.
 */
export function useAvailableModel(
	hostDir: string | undefined,
	value: ModelRef | undefined,
	machineId?: string,
): ModelRef | undefined {
	const result = useAtomValue(modelsOf(hostDir, machineId));
	if (value === undefined || !AsyncResult.isSuccess(result)) return value;
	return lookup(result.value.providers, value) === undefined ? undefined : value;
}

/**
 * Picks the model a new session uses: providers down a rail on the left, their models on the
 * right, and a search across all of them. `value` undefined means settings decide; the trigger
 * then shows the model they pick, muted when this server has no credentials for it.
 */
interface ModelPickerProps {
	readonly hostDir: string | undefined;
	/** The machine the session is, or will be, on; the default machine when omitted. */
	readonly machineId?: string | undefined;
	readonly value: ModelRef | undefined;
	readonly onChange: (model: ModelRef) => void;
}

/** The model picker, or, while the default server has a problem, the way to its machine settings. */
export function ModelPicker(props: ModelPickerProps) {
	const problem = useAtomValue(problemAtom);
	return problem === undefined || props.machineId !== undefined ? (
		<Models {...props} />
	) : (
		<OpenMachineSettings problem={problem} className="h-7 shrink-0 rounded-md bg-selection px-2 text-xs" />
	);
}

function Models({ hostDir, machineId, value, onChange }: ModelPickerProps) {
	const result = useAtomValue(modelsOf(hostDir, machineId));
	const setConnectorsMachine = useAtomSet(connectorsMachineAtom);
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [rail, setRail] = useState<string>();
	const search = useRef<HTMLInputElement>(null);

	const list = AsyncResult.isSuccess(result) ? result.value : undefined;
	// The providers this server can call, plus the settings default's when it cannot: that one stays
	// in view, unavailable, so the model a session gets by default never silently drops out of sight.
	const usable = list?.providers.map((provider) => ({ ...provider, available: true })) ?? [];
	// With nothing to call, there is no model to keep in view either.
	const fallback = list?.default;
	const providers: ReadonlyArray<ModelProvider & { readonly available: boolean }> =
		fallback === undefined || usable.length === 0 || lookup(usable, fallback) !== undefined
			? usable
			: [
					...usable.filter((provider) => provider.id !== fallback.provider),
					{
						id: fallback.provider,
						name: fallback.providerName ?? fallback.provider,
						models: [{ id: fallback.id, name: fallback.name ?? fallback.id, thinkingLevels: [] }],
						available: false,
					},
				];
	const current = value ?? list?.default;
	const found = current === undefined ? undefined : lookup(providers, current);
	// The rail opens on the current model's provider, or the first one when that has no credentials.
	const shown =
		rail ?? (providers.some((provider) => provider.id === current?.provider) ? current?.provider : providers[0]?.id);

	// Searching looks across every provider; otherwise the list is the rail's provider.
	const needle = query.trim().toLowerCase();
	const rows = providers
		.filter((provider) => needle !== "" || provider.id === shown)
		.flatMap((provider) => provider.models.map((model) => ({ provider, model })))
		// Every word must appear somewhere in the model's name, its id or its provider's name.
		.filter(({ provider, model }) => {
			const text = `${model.name} ${model.id} ${provider.name}`.toLowerCase();
			return needle.split(/\s+/).every((word) => text.includes(word));
		});

	// The settings default can name a provider this server cannot call; it reads muted, not chosen.
	const none = list !== undefined && providers.length === 0;
	const unavailable = !none && current !== undefined && list !== undefined && found?.provider.available !== true;
	// Why is the composer's notice; the picker only reads as unusable until it clears.
	const failed = AsyncResult.isFailure(result);
	const label = failed ? "Unavailable" : (found?.model.name ?? current?.id ?? "Choose model");
	const empty = list === undefined ? "Loading Models…" : "No Models Found";

	if (none) {
		return (
			<button
				type="button"
				title="Connect a provider to choose a model"
				onClick={() => {
					setConnectorsMachine(machineId);
					openInShell("codework://settings/providers", { smart: true, focus: true });
				}}
				className={`${trigger} shrink-0 font-medium`}
			>
				<Cpu className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
				<span className="truncate">Open Provider Settings</span>
			</button>
		);
	}

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) {
					setQuery("");
					setRail(undefined);
				}
			}}
		>
			<PopoverTrigger
				aria-label="Model"
				disabled={failed}
				title={
					current === undefined || failed
						? undefined
						: `${current.provider}/${current.id}${unavailable ? " — no credentials on this server" : ""}`
				}
				className={`${trigger} max-w-[min(100%,20rem)]`}
			>
				{current !== undefined && !failed && (
					<ProviderIcon
						id={current.provider}
						name={found?.provider.name ?? current.provider}
						icon={found?.provider.icon}
						className="size-4 shrink-0"
					/>
				)}
				<span className={`truncate ${unavailable ? "text-ink-muted/60" : ""}`}>{label}</span>
				<ChevronDown className="size-3 shrink-0 text-ink-muted group-data-open:rotate-180" aria-hidden />
			</PopoverTrigger>
			<PopoverContent
				align="start"
				side="bottom"
				sideOffset={4}
				collisionPadding={5}
				initialFocus={() => search.current}
				className="cw-picker w-88 max-w-[calc(100vw-1rem)] overflow-hidden p-0"
			>
				<div className="flex max-h-64 min-h-0 flex-row">
					<div
						role="toolbar"
						aria-label="Providers"
						aria-orientation="vertical"
						className="flex w-9 shrink-0 flex-col items-center gap-0.5 overflow-y-auto border-r border-edge p-1 [scrollbar-width:none]"
					>
						{providers.map((provider) => {
							const selected = needle === "" && provider.id === shown;
							return (
								<button
									key={provider.id}
									type="button"
									title={
										provider.available ? provider.name : `${provider.name} — no credentials on this server`
									}
									aria-label={provider.name}
									aria-pressed={selected}
									onClick={() => {
										setRail(provider.id);
										setQuery("");
										search.current?.focus();
									}}
									className={`grid size-7 shrink-0 place-items-center rounded-md transition-[scale,background-color,color] duration-150 ease-(--ease-out) outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] ${selected ? "bg-selection-strong text-ink" : "text-ink-muted hover:bg-selection-subtle hover:text-ink"} ${provider.available ? "" : "opacity-50"}`}
								>
									<ProviderIcon
										id={provider.id}
										name={provider.name}
										icon={provider.icon}
										className="size-3.5"
										large
									/>
								</button>
							);
						})}
					</div>
					<Command
						filter={false}
						query={query}
						onQueryChange={setQuery}
						// Opens on the current model, as the highlighted row.
						{...(current === undefined ? {} : { defaultValue: `${current.provider}/${current.id}` })}
						className="flex min-w-0 flex-1 flex-col border-0"
					>
						<div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge px-2.5 text-ink-muted">
							<Search className="size-3.5 shrink-0" aria-hidden />
							<CommandInput
								ref={search}
								aria-label="Search models"
								placeholder="Search models…"
								className="h-full min-w-0 flex-1 border-none bg-transparent p-0 text-xs text-ink outline-none placeholder:text-ink-muted"
							/>
						</div>
						<CommandList className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-1 [scrollbar-width:thin]">
							<CommandEmpty className="px-2 py-2 text-xs text-ink-muted">{empty}</CommandEmpty>
							<div className="flex flex-col gap-px">
								{rows.map(({ provider, model }) => {
									const isCurrent = current?.provider === provider.id && current.id === model.id;
									return (
										<CommandItem
											key={`${provider.id}/${model.id}`}
											value={`${provider.id}/${model.id}`}
											aria-current={isCurrent}
											label={`${model.name} ${provider.name}`}
											// Shown so the default stays in view, but a session on it would fail.
											disabled={!provider.available}
											title={
												provider.available
													? undefined
													: `${provider.name} has no credentials on this server`
											}
											onSelect={() => {
												onChange({ provider: provider.id, id: model.id });
												setOpen(false);
											}}
											className="flex h-7 cursor-pointer items-center gap-1.5 px-2 text-xs"
										>
											<span className="min-w-0 flex-1 truncate">{model.name}</span>
											{needle !== "" && (
												<span className="max-w-20 shrink-0 truncate text-3xs text-ink-muted">
													{provider.name}
												</span>
											)}
											{isCurrent && (
												<Check className="size-3.5 shrink-0 text-ink" strokeWidth={2.25} aria-hidden />
											)}
										</CommandItem>
									);
								})}
							</div>
						</CommandList>
					</Command>
				</div>
			</PopoverContent>
		</Popover>
	);
}

const levelLabels: Record<ThinkingLevel, string> = {
	off: "Off",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra High",
	max: "Max",
};
const ladder = Object.keys(levelLabels) as ReadonlyArray<ThinkingLevel>;

/**
 * The level a run uses for `level` on a model supporting `levels`: the same, else the next one up,
 * else the next one down. The harness clamps the same way; this only shows what it will pick.
 */
const clamp = (level: ThinkingLevel, levels: ReadonlyArray<ThinkingLevel>) => {
	if (levels.includes(level)) return level;
	const at = ladder.indexOf(level);
	return (
		ladder.slice(at + 1).find((candidate) => levels.includes(candidate)) ??
		ladder
			.slice(0, at)
			.reverse()
			.find((candidate) => levels.includes(candidate)) ??
		levels[0]
	);
};

/**
 * Picks how hard the chosen model reasons, among the levels it supports. `value` undefined means
 * settings decide. Always in the row: for a model that does not reason, or one the list cannot
 * call, it reads "Reasoning" and does not open.
 */
interface ThinkingPickerProps {
	readonly hostDir: string | undefined;
	readonly machineId?: string | undefined;
	readonly model: ModelRef | undefined;
	readonly value: ThinkingLevel | undefined;
	readonly onChange: (level: ThinkingLevel) => void;
}

/** The reasoning picker; gone while the default server has a problem or no provider is connected. */
export function ThinkingPicker(props: ThinkingPickerProps) {
	const problem = useAtomValue(problemAtom);
	return problem === undefined || props.machineId !== undefined ? <Thinking {...props} /> : null;
}

function Thinking({ hostDir, machineId, model, value, onChange }: ThinkingPickerProps) {
	const result = useAtomValue(modelsOf(hostDir, machineId));
	const list = AsyncResult.isSuccess(result) ? result.value : undefined;
	const picked = useRef<HTMLDivElement>(null);
	if (list !== undefined && list.providers.length === 0) return null;
	const current = model ?? list?.default;
	const levels =
		list === undefined || current === undefined ? [] : (lookup(list.providers, current)?.model.thinkingLevels ?? []);
	const level = value ?? list?.default?.thinkingLevel;
	const shown = level === undefined ? undefined : clamp(level, levels);
	const choosable = shown !== undefined && levels.some((level) => level !== "off");

	return (
		<Menu
			// Focus moves to the current level once the menu opens, so it is the one row that reads as picked.
			onOpenChange={(open) => {
				if (open) requestAnimationFrame(() => picked.current?.focus());
			}}
		>
			<MenuTrigger
				aria-label="Thinking level"
				disabled={!choosable}
				className={`${trigger} max-w-28`}
				title={
					choosable
						? `Reasoning: ${levelLabels[shown]}`
						: levels.length === 0
							? "Pick an available model to choose its reasoning"
							: "This model does not reason"
				}
			>
				<Brain className="size-3.5 shrink-0" aria-hidden />
				<span className="truncate">{choosable ? levelLabels[shown] : "Reasoning"}</span>
				<ChevronDown className="size-3 shrink-0 text-ink-muted group-data-open:rotate-180" aria-hidden />
			</MenuTrigger>
			<MenuContent
				align="start"
				side="bottom"
				sideOffset={4}
				collisionPadding={5}
				className="cw-picker min-w-36 p-1"
			>
				{levels.map((level) => (
					<MenuItem
						key={level}
						value={level}
						onSelect={() => onChange(level)}
						aria-current={level === shown}
						{...(level === shown ? { ref: picked } : {})}
						className="flex h-7 items-center justify-between gap-1.5 px-2 text-xs"
					>
						<span className="min-w-0 flex-1 truncate">{levelLabels[level]}</span>
						{level === shown && <Check className="size-3.5 shrink-0 text-ink" strokeWidth={2.25} aria-hidden />}
					</MenuItem>
				))}
			</MenuContent>
		</Menu>
	);
}
