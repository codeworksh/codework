import { useAtomSet } from "@effect/atom-react";
import type {
	ConnectionSummary,
	CustomProviderInput,
	CustomProviderProtocol,
	HeaderInjection,
	ProviderModelSpec,
} from "@codeworksh/contract";
import { ChevronRight, Plus, XCircle, X } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { Button } from "@codeworksh/ui";
import { Input } from "@codeworksh/ui";
import { codeworkKey } from "@/kernel/servers";
import { quietField } from "../blocks";
import { Failure } from "../machines/shared";
import { createCustomConnectionAtom, errorMessage, setApiKeyAtom, updateCustomConnectionAtom } from "./atoms";

const CUSTOM_PROTOCOLS = [
	{ id: "openai-compatible", label: "OpenAI Completions", hint: "/v1/chat/completions" },
	{ id: "anthropic", label: "Anthropic Messages", hint: "/v1/messages" },
	{ id: "openai", label: "OpenAI Responses", hint: "/v1/responses" },
	{ id: "google", label: "Google", hint: "/v1beta/models" },
	{ id: "xai", label: "xAI", hint: "/v1/responses" },
] as const satisfies ReadonlyArray<{
	readonly id: CustomProviderProtocol;
	readonly label: string;
	readonly hint: string;
}>;

const DEFAULT_CUSTOM_DESCRIPTION = "A custom provider requires custom integration";

interface ModelDraft {
	readonly key: string;
	readonly id: string;
	readonly advanced: string;
}

interface CustomProviderDraft {
	readonly name: string;
	readonly slug: string;
	readonly baseUrl: string;
	readonly protocol: CustomProviderProtocol;
	readonly apiKey: string;
	readonly providerAdvanced: string;
	readonly models: ReadonlyArray<ModelDraft>;
}

const emptyModelDraft = (key = "m-0"): ModelDraft => ({ key, id: "", advanced: "" });

const EMPTY_DRAFT: CustomProviderDraft = {
	name: "",
	slug: "",
	baseUrl: "",
	protocol: "openai-compatible",
	apiKey: "",
	providerAdvanced: "",
	models: [emptyModelDraft()],
};

const protocolOf = (id: string | undefined) => CUSTOM_PROTOCOLS.find((one) => one.id === id) ?? CUSTOM_PROTOCOLS[0];

const slugify = (name: string) =>
	name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 40)
		.replace(/-+$/, "");

const connectorIdFor = (slug: string) => `custom.${slug.length > 0 ? slug : "provider"}`;

const hostOf = (rawUrl: string): string | undefined => {
	const trimmed = rawUrl.trim();
	if (!/^https?:\/\//i.test(trimmed)) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.hostname.length > 0 ? parsed.hostname.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const defaultHeaderForProtocol = (protocol: string | undefined): HeaderInjection => {
	if (protocol === "anthropic" || protocol === "google-vertex-anthropic") {
		return { in: "header", name: "x-api-key" };
	}
	if (protocol === "google") {
		return { in: "header", name: "x-goog-api-key" };
	}
	return { in: "header", name: "Authorization", prefix: "Bearer " };
};

const sameHeader = (a: HeaderInjection | undefined, b: HeaderInjection): boolean =>
	a !== undefined && a.in === b.in && a.name === b.name && (a.prefix ?? "") === (b.prefix ?? "");

/** All models declared on a custom provider connection. */
const customModelsOf = (conn: ConnectionSummary): ReadonlyArray<ProviderModelSpec> =>
	conn.spec?.capabilities.provider?.models ?? [];

/** Compact summary shown on a custom provider's Connected row (`sarvam-105b` or `2 models`). */
export const customModelsSummary = (
	conn: ConnectionSummary,
): { readonly label: string; readonly title: string } | undefined => {
	const models = customModelsOf(conn);
	if (models.length === 0) return undefined;
	const names = models.map((m) => m.name ?? m.id);
	if (models.length === 1) {
		const only = models[0]!;
		return { label: only.id, title: only.name ? `${only.name} (${only.id})` : only.id };
	}
	return { label: `${models.length} models`, title: names.join(", ") };
};

/** Clean display name for Monogram so trailing punctuation like `(Staging)` doesn't yield `I(`. */
export const monogramLabel = (name: string): string => {
	const cleaned = name.replace(/[^a-zA-Z0-9\s._-]/g, "").trim();
	return cleaned.length > 0 ? cleaned : name;
};

function modelDraftFromSpec(model: ProviderModelSpec, key: string): ModelDraft {
	const { id, ...rest } = model;
	return {
		key,
		id,
		advanced: Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : "",
	};
}

function modelSpecFromDraft(id: string, extra: Record<string, unknown>): ProviderModelSpec {
	return {
		id: id.trim(),
		...(typeof extra["name"] === "string" && extra["name"].trim().length > 0 ? { name: extra["name"].trim() } : {}),
		...(typeof extra["contextWindow"] === "number" ? { contextWindow: extra["contextWindow"] } : {}),
		...(typeof extra["maxTokens"] === "number" ? { maxTokens: extra["maxTokens"] } : {}),
		...(typeof extra["reasoning"] === "boolean" ? { reasoning: extra["reasoning"] } : {}),
		...(Array.isArray(extra["input"]) ? { input: extra["input"] as ReadonlyArray<"text" | "image"> } : {}),
		...(isPlainObject(extra["cost"]) ? { cost: extra["cost"] as ProviderModelSpec["cost"] } : {}),
		...(isPlainObject(extra["headers"]) ? { headers: extra["headers"] as Record<string, string> } : {}),
		...(isPlainObject(extra["compat"]) ? { compat: extra["compat"] } : {}),
		...(isPlainObject(extra["thinkingLevelMap"])
			? { thinkingLevelMap: extra["thinkingLevelMap"] as Record<string, string | null> }
			: {}),
		...(isPlainObject(extra["thinkingBudgets"])
			? { thinkingBudgets: extra["thinkingBudgets"] as Record<string, number> }
			: {}),
		...(isPlainObject(extra["api"]) ? { api: extra["api"] as ProviderModelSpec["api"] } : {}),
		...(isPlainObject(extra["options"]) ? { options: extra["options"] } : {}),
		...(isPlainObject(extra["providerOptions"]) ? { providerOptions: extra["providerOptions"] } : {}),
		...(typeof extra["providerOptionsKey"] === "string" ? { providerOptionsKey: extra["providerOptionsKey"] } : {}),
		...(typeof extra["npm"] === "string" ? { npm: extra["npm"] } : {}),
	};
}

function providerExtrasFromConnection(conn: ConnectionSummary): Record<string, unknown> {
	const spec = conn.spec;
	const provider = spec?.capabilities.provider;
	const extras: Record<string, unknown> = {};
	if (spec !== undefined && spec.icon !== undefined && spec.icon.trim().length > 0) {
		extras["icon"] = spec.icon;
	}
	if (spec !== undefined && spec.description !== DEFAULT_CUSTOM_DESCRIPTION && spec.description.trim().length > 0) {
		extras["description"] = spec.description;
	}
	const defaultHost = hostOf(provider?.baseUrl ?? "");
	if (
		spec !== undefined &&
		spec.allowedHosts.length > 0 &&
		!(spec.allowedHosts.length === 1 && spec.allowedHosts[0] === defaultHost)
	) {
		extras["allowedHosts"] = spec.allowedHosts;
	}
	if (provider?.headers !== undefined && Object.keys(provider.headers).length > 0) {
		extras["headers"] = provider.headers;
	}
	if (provider?.options !== undefined && Object.keys(provider.options).length > 0) {
		extras["options"] = provider.options;
	}
	if (provider?.providerOptions !== undefined && Object.keys(provider.providerOptions).length > 0) {
		extras["providerOptions"] = provider.providerOptions;
	}
	if (provider?.providerOptionsKey !== undefined && provider.providerOptionsKey.trim().length > 0) {
		extras["providerOptionsKey"] = provider.providerOptionsKey;
	}
	const inject = spec?.auth.apikey?.inject;
	if (inject !== undefined && !sameHeader(inject, defaultHeaderForProtocol(provider?.protocol))) {
		extras["authHeader"] = inject;
	}
	return extras;
}

function draftFromConnection(conn: ConnectionSummary): CustomProviderDraft {
	const spec = conn.spec;
	const provider = spec?.capabilities.provider;
	const providerExtras = providerExtrasFromConnection(conn);
	const rawModels = provider?.models ?? [];
	const models: ReadonlyArray<ModelDraft> =
		rawModels.length > 0
			? rawModels.map((model, index) => modelDraftFromSpec(model, `m-${index}`))
			: [emptyModelDraft()];

	const slug = conn.connectorId.startsWith("custom.")
		? conn.connectorId.slice("custom.".length)
		: slugify(conn.label ?? "");
	return {
		name: conn.label ?? spec?.name ?? conn.connectorId,
		slug,
		baseUrl: provider?.baseUrl ?? "",
		protocol: (provider?.protocol as CustomProviderProtocol | undefined) ?? "openai-compatible",
		apiKey: "",
		providerAdvanced: Object.keys(providerExtras).length > 0 ? JSON.stringify(providerExtras, null, 2) : "",
		models,
	};
}

function customProviderInputFromConnection(
	conn: ConnectionSummary,
	models: ReadonlyArray<ProviderModelSpec>,
	overrides?: { readonly icon?: string | undefined },
): CustomProviderInput {
	const spec = conn.spec;
	const provider = spec?.capabilities.provider;
	const extras = providerExtrasFromConnection(conn);
	const icon = overrides?.icon ?? (typeof extras["icon"] === "string" ? extras["icon"] : undefined);
	return {
		kind: "provider",
		name: conn.label ?? spec?.name ?? conn.connectorId,
		baseUrl: provider?.baseUrl ?? "",
		protocol: (provider?.protocol as CustomProviderProtocol | undefined) ?? "openai-compatible",
		models,
		...(icon !== undefined ? { icon } : {}),
		...(typeof extras["description"] === "string" ? { description: extras["description"] } : {}),
		...(Array.isArray(extras["allowedHosts"])
			? { allowedHosts: extras["allowedHosts"] as ReadonlyArray<string> }
			: {}),
		...(isPlainObject(extras["headers"]) ? { headers: extras["headers"] as Record<string, string> } : {}),
		...(isPlainObject(extras["options"]) ? { options: extras["options"] } : {}),
		...(isPlainObject(extras["providerOptions"]) ? { providerOptions: extras["providerOptions"] } : {}),
		...(typeof extras["providerOptionsKey"] === "string" ? { providerOptionsKey: extras["providerOptionsKey"] } : {}),
		...(isPlainObject(extras["authHeader"]) ? { authHeader: extras["authHeader"] as HeaderInjection } : {}),
	};
}

function validateAdvancedJson(raw: string): string | undefined {
	if (raw.trim().length === 0) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (cause) {
		return cause instanceof Error ? cause.message : String(cause);
	}
	if (!isPlainObject(parsed)) return "Expected a JSON object.";

	if ("apiKey" in parsed || "key" in parsed) {
		return "Put API keys in the API Key field so secrets stay in the host credential store.";
	}
	if ("icon" in parsed) {
		const icon = parsed["icon"];
		if (typeof icon !== "string" || hostOf(icon) === undefined) {
			return "`icon` must be a valid http:// or https:// image URL.";
		}
	}
	if ("contextWindow" in parsed) {
		const n = parsed["contextWindow"];
		if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
			return "`contextWindow` must be a positive number.";
		}
	}
	if ("maxTokens" in parsed) {
		const n = parsed["maxTokens"];
		if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) {
			return "`maxTokens` must be a positive number.";
		}
	}
	if ("reasoning" in parsed && typeof parsed["reasoning"] !== "boolean") {
		return "`reasoning` must be true or false.";
	}
	if ("input" in parsed) {
		const input = parsed["input"];
		if (!Array.isArray(input) || input.length === 0 || !input.every((item) => item === "text" || item === "image")) {
			return '`input` must be an array containing "text" and/or "image".';
		}
	}
	if ("headers" in parsed) {
		const headers = parsed["headers"];
		if (!isPlainObject(headers) || !Object.values(headers).every((v) => typeof v === "string")) {
			return "`headers` must be an object mapping header names to strings.";
		}
	}
	if ("allowedHosts" in parsed) {
		const hosts = parsed["allowedHosts"];
		if (
			!Array.isArray(hosts) ||
			hosts.length === 0 ||
			!hosts.every((h) => typeof h === "string" && h.trim().length > 0)
		) {
			return "`allowedHosts` must be a non-empty array of hostnames.";
		}
	}
	if ("authHeader" in parsed) {
		const header = parsed["authHeader"];
		if (
			!isPlainObject(header) ||
			header["in"] !== "header" ||
			typeof header["name"] !== "string" ||
			header["name"].trim().length === 0 ||
			("prefix" in header && typeof header["prefix"] !== "string")
		) {
			return '`authHeader` must be { "in": "header", "name": "…", "prefix"?: "…" }.';
		}
	}
	if ("cost" in parsed) {
		const cost = parsed["cost"];
		if (!isPlainObject(cost)) return "`cost` must be an object.";
		for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
			if (field in cost && (typeof cost[field] !== "number" || !Number.isFinite(cost[field]) || cost[field] < 0)) {
				return `\`cost.${field}\` must be a non-negative number.`;
			}
		}
	}
	return undefined;
}

function validateDraft(
	draft: CustomProviderDraft,
	options: {
		readonly existing?: ConnectionSummary | undefined;
		readonly existingCustomByConnectorId?: ReadonlyMap<string, ConnectionSummary> | undefined;
	},
):
	| {
			readonly field: "name" | "baseUrl" | "apiKey" | "model";
			readonly message: string;
			readonly modelIndex?: number | undefined;
	  }
	| undefined {
	const name = draft.name.trim();
	if (name.length < 2) return { field: "name", message: "Name must be at least two characters." };
	if (options.existing === undefined) {
		const slug = draft.slug || slugify(name);
		if (slug.length === 0) {
			return { field: "name", message: "Name must include letters or numbers." };
		}
		const connectorId = connectorIdFor(slug);
		if (options.existingCustomByConnectorId?.has(connectorId)) {
			return { field: "name", message: `"${name}" already exists. Add a model to it instead.` };
		}
	}
	if (hostOf(draft.baseUrl) === undefined) {
		return { field: "baseUrl", message: "Enter a valid http:// or https:// Base URL." };
	}
	const seen = new Set<string>();
	for (let i = 0; i < draft.models.length; i++) {
		const trimmed = draft.models[i]!.id.trim();
		if (trimmed.length === 0) {
			return { field: "model", message: "Enter the model identifier served by this endpoint.", modelIndex: i };
		}
		if (seen.has(trimmed)) {
			return { field: "model", message: `Model "${trimmed}" is listed more than once.`, modelIndex: i };
		}
		seen.add(trimmed);
	}
	return undefined;
}

function buildCustomProviderInput(draft: CustomProviderDraft, isEdit: boolean): CustomProviderInput {
	const providerExtra =
		draft.providerAdvanced.trim().length > 0 ? (JSON.parse(draft.providerAdvanced) as Record<string, unknown>) : {};
	const models: Array<ProviderModelSpec> = [];

	// In Create mode there is one combined Advanced box, so route provider-level keys off Model 0.
	let icon = typeof providerExtra["icon"] === "string" ? providerExtra["icon"].trim() : undefined;
	let description =
		typeof providerExtra["description"] === "string" && providerExtra["description"].trim().length > 0
			? providerExtra["description"].trim()
			: undefined;
	let allowedHosts = Array.isArray(providerExtra["allowedHosts"])
		? (providerExtra["allowedHosts"] as ReadonlyArray<string>).map((h) => h.trim().toLowerCase())
		: undefined;
	let authHeader = isPlainObject(providerExtra["authHeader"])
		? (providerExtra["authHeader"] as HeaderInjection)
		: undefined;

	for (const entry of draft.models) {
		const extra = entry.advanced.trim().length > 0 ? (JSON.parse(entry.advanced) as Record<string, unknown>) : {};
		if (!isEdit) {
			if (typeof extra["icon"] === "string" && hostOf(extra["icon"]) !== undefined) icon = extra["icon"].trim();
			if (typeof extra["description"] === "string" && extra["description"].trim().length > 0) {
				description = extra["description"].trim();
			}
			if (Array.isArray(extra["allowedHosts"]) && extra["allowedHosts"].length > 0) {
				allowedHosts = (extra["allowedHosts"] as ReadonlyArray<string>).map((h) => h.trim().toLowerCase());
			}
			if (isPlainObject(extra["authHeader"])) authHeader = extra["authHeader"] as HeaderInjection;
		}
		models.push(modelSpecFromDraft(entry.id, extra));
	}

	return {
		kind: "provider",
		name: draft.name.trim(),
		baseUrl: draft.baseUrl.trim(),
		protocol: draft.protocol,
		models,
		...(icon !== undefined && icon.length > 0 ? { icon } : {}),
		...(description !== undefined ? { description } : {}),
		...(allowedHosts !== undefined && allowedHosts.length > 0 ? { allowedHosts } : {}),
		...(isPlainObject(providerExtra["headers"])
			? { headers: providerExtra["headers"] as Record<string, string> }
			: {}),
		...(isPlainObject(providerExtra["options"]) ? { options: providerExtra["options"] } : {}),
		...(isPlainObject(providerExtra["providerOptions"]) ? { providerOptions: providerExtra["providerOptions"] } : {}),
		...(typeof providerExtra["providerOptionsKey"] === "string"
			? { providerOptionsKey: providerExtra["providerOptionsKey"] }
			: {}),
		...(authHeader !== undefined ? { authHeader } : {}),
	};
}

function Field({
	label,
	hint,
	hintMono = false,
	children,
	htmlFor,
	error,
}: {
	readonly label: string;
	readonly hint?: string | undefined;
	readonly hintMono?: boolean | undefined;
	readonly children: ReactNode;
	readonly htmlFor: string;
	readonly error?: string | undefined;
}) {
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="flex h-4 items-center justify-between gap-3">
				<label htmlFor={htmlFor} className="shrink-0 whitespace-nowrap text-xs font-medium text-ink-muted">
					{label}
				</label>
				{hint !== undefined && (
					<span
						className={`min-w-0 truncate text-2xs text-ink-muted/80 ${hintMono ? "font-mono" : ""}`}
						title={hint}
					>
						{hint}
					</span>
				)}
			</div>
			{children}
			{error !== undefined && (
				<p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
					<XCircle size={14} className="mt-px shrink-0" aria-hidden />
					<span>{error}</span>
				</p>
			)}
		</div>
	);
}

function AdvancedJsonField({
	label = "Advanced",
	placeholder = '{\n  "name": "DeepSeek",\n  "contextWindow": 262144,\n  "maxTokens": 32768,\n  "reasoning": true,\n  "input": ["text", "image"]\n}',
	description = "Optional JSON overrides for model limits, reasoning, cost, headers, or compat.",
	open,
	onToggle,
	value,
	onChange,
	onSubmitShortcut,
	error,
}: {
	readonly label?: string | undefined;
	readonly placeholder?: string | undefined;
	readonly description?: string | undefined;
	readonly open: boolean;
	readonly onToggle: () => void;
	readonly value: string;
	readonly onChange: (next: string) => void;
	readonly onSubmitShortcut: () => void;
	readonly error?: string | undefined;
}) {
	const id = useId();
	const hasContent = value.trim().length > 0;
	return (
		<div className="flex flex-col gap-2">
			<button
				type="button"
				aria-expanded={open}
				aria-controls={`${id}-json`}
				onClick={onToggle}
				className="-ml-1 inline-flex h-6 w-fit items-center gap-1 rounded-md px-1 text-xs font-medium text-ink-muted transition-[color,transform] duration-150 ease-(--ease-out) outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96]"
			>
				<ChevronRight
					size={12}
					className={`shrink-0 transition-transform duration-150 ease-(--ease-out) motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
					aria-hidden
				/>
				<span>{label}</span>
				{!open && hasContent && <span className="size-1.5 rounded-full bg-ink-muted" aria-hidden />}
			</button>
			{open && (
				<div className="flex flex-col gap-1.5">
					<label htmlFor={`${id}-json`} className="sr-only">
						{label} JSON
					</label>
					<textarea
						id={`${id}-json`}
						aria-label={`${label} JSON`}
						value={value}
						rows={6}
						spellCheck={false}
						autoComplete="off"
						aria-invalid={error !== undefined}
						placeholder={placeholder}
						className={`w-full resize-y border bg-background p-2.5 font-mono text-xs leading-relaxed shadow-xs/5 ring-ring/24 transition-shadow outline-none not-dark:bg-clip-padding placeholder:text-muted-foreground/72 focus-visible:border-ring focus-visible:shadow-none focus-visible:ring-[3px] focus-visible:outline-none aria-invalid:border-destructive/36 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive/16 dark:bg-input/32 dark:focus-visible:aria-invalid:ring-destructive/24 ${quietField} ${error !== undefined ? "border-destructive" : ""}`}
						onChange={(event) => onChange(event.target.value)}
						onKeyDown={(event) => {
							if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
								event.preventDefault();
								onSubmitShortcut();
							}
						}}
					/>
					{error !== undefined ? (
						<p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
							<XCircle size={14} className="mt-px shrink-0" aria-hidden />
							<span>{error}</span>
						</p>
					) : (
						<p className="text-2xs text-ink-muted/80">{description}</p>
					)}
				</div>
			)}
		</div>
	);
}

const segmentedButton = (active: boolean) =>
	`inline-flex h-7 items-center justify-center rounded-md px-2.5 text-xs font-medium transition-[background-color,color,box-shadow,transform] duration-150 ease-(--ease-out) outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] ${
		active ? "bg-frame-top text-ink shadow-xs" : "text-ink-muted hover:text-ink"
	}`;

export function CustomAddToggle({
	open,
	label = "Add",
	name = "Custom Provider",
	onClick,
}: {
	readonly open: boolean;
	readonly label?: string;
	readonly name?: string;
	readonly onClick: () => void;
}) {
	return (
		<Button
			type="button"
			variant="outline"
			size="sm"
			aria-label={`${open ? "Close" : label} ${name}`}
			aria-expanded={open}
			className="w-[5.75rem] shrink-0 justify-center pr-2.5 pl-2"
			onClick={onClick}
		>
			{open ? <X size={13} aria-hidden /> : <Plus size={13} aria-hidden />}
			<span>{open ? "Close" : label}</span>
		</Button>
	);
}

/**
 * Adds one model to an existing custom provider, inheriting its Base URL, API Key, and Protocol.
 */
export function AddCustomModelPanel({
	existing,
	initialModel = "",
	initialAdvanced = "",
	machineId,
	roundedBottom = false,
	onSaved,
	onClose,
}: {
	readonly existing: ConnectionSummary;
	readonly initialModel?: string | undefined;
	readonly initialAdvanced?: string | undefined;
	readonly machineId?: string | undefined;
	readonly roundedBottom?: boolean | undefined;
	readonly onSaved: (providerName: string, modelId: string) => void;
	readonly onClose: () => void;
}) {
	const machineField = machineId === undefined ? {} : { machineId };
	const providerName = existing.label ?? existing.spec?.name ?? existing.connectorId;
	const baseUrl = existing.spec?.capabilities.provider?.baseUrl ?? "";
	const host = hostOf(baseUrl);

	const [modelId, setModelId] = useState(initialModel);
	const [advanced, setAdvanced] = useState(initialAdvanced);
	const [advancedOpen, setAdvancedOpen] = useState(initialAdvanced.trim().length > 0);
	const [touched, setTouched] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [submitError, setSubmitError] = useState<string | null>(null);

	const updateCustom = useAtomSet(updateCustomConnectionAtom, { mode: "promise" });
	const root = useRef<HTMLFormElement>(null);
	const id = useId();

	const existingModels = customModelsOf(existing);
	const trimmedModel = modelId.trim();
	const duplicate = trimmedModel.length > 0 && existingModels.some((m) => m.id === trimmedModel);
	const modelError = touched
		? trimmedModel.length === 0
			? "Enter the model identifier served by this endpoint."
			: duplicate
				? `Model "${trimmedModel}" is already added to ${providerName}.`
				: undefined
		: duplicate
			? `Model "${trimmedModel}" is already added to ${providerName}.`
			: undefined;
	const badJson = validateAdvancedJson(advanced);
	const jsonErr = touched || advanced.trim().length > 0 ? badJson : undefined;

	const close = () => {
		const container = root.current?.closest("[data-connector]");
		const opener = container?.querySelector<HTMLElement>('button[aria-expanded="true"]');
		const hadFocus = root.current?.contains(document.activeElement) ?? false;
		onClose();
		if (hadFocus) opener?.focus({ preventScroll: true });
	};

	const handleSubmit = async () => {
		setTouched(true);
		setSubmitError(null);
		if (trimmedModel.length === 0 || duplicate) return;
		if (badJson !== undefined) {
			setAdvancedOpen(true);
			return;
		}
		if (existing.spec?.capabilities.provider === undefined) {
			setSubmitError("This connection is missing its custom provider configuration.");
			return;
		}

		setSubmitting(true);
		try {
			const extra = advanced.trim().length > 0 ? (JSON.parse(advanced) as Record<string, unknown>) : {};
			const nextModel = modelSpecFromDraft(trimmedModel, extra);
			const nextIcon =
				typeof extra["icon"] === "string" && hostOf(extra["icon"]) !== undefined ? extra["icon"].trim() : undefined;
			const custom = customProviderInputFromConnection(
				existing,
				[...existingModels, nextModel],
				nextIcon !== undefined ? { icon: nextIcon } : undefined,
			);

			await updateCustom({
				payload: {
					...machineField,
					ref: existing.id,
					custom,
				},
				reactivityKeys: codeworkKey,
			});
			onSaved(providerName, nextModel.name ?? nextModel.id);
			close();
		} catch (cause) {
			setSubmitError(errorMessage(cause));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<form
			ref={root}
			noValidate
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.defaultPrevented) {
					event.preventDefault();
					close();
				}
			}}
			onSubmit={(event) => {
				event.preventDefault();
				if (!submitting) void handleSubmit();
			}}
			className={`flex flex-col gap-4 border-t border-edge/60 bg-selection-subtle px-4 py-4 ${roundedBottom ? "rounded-b-[10px]" : ""}`}
		>
			<Field label="Model" htmlFor={`${id}-model`} error={modelError}>
				<Input
					id={`${id}-model`}
					data-autofocus
					value={modelId}
					placeholder="e.g. llama3.3:70b or qwen/qwen3-coder"
					spellCheck={false}
					autoComplete="off"
					aria-invalid={modelError !== undefined}
					className={`h-8 bg-frame-top font-mono text-xs ${quietField}`}
					onChange={(event) => {
						setModelId(event.target.value);
						setSubmitError(null);
					}}
				/>
			</Field>

			<AdvancedJsonField
				open={advancedOpen}
				onToggle={() => setAdvancedOpen((current) => !current)}
				value={advanced}
				onChange={(next) => {
					setAdvanced(next);
					setSubmitError(null);
				}}
				onSubmitShortcut={() => {
					if (!submitting) void handleSubmit();
				}}
				error={jsonErr}
			/>

			{submitError !== null && <Failure>{submitError}</Failure>}

			<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
				<span className="min-w-0 truncate text-2xs text-ink-muted">
					Adds to {providerName}
					{host !== undefined ? (
						<>
							{" · "}
							<code className="font-mono">{host}</code>
						</>
					) : null}
				</span>
				<div className="flex shrink-0 items-center gap-2">
					<Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={close}>
						Cancel
					</Button>
					<Button type="submit" size="sm" disabled={submitting}>
						{submitting ? "Adding…" : "Add Model"}
					</Button>
				</div>
			</div>
		</form>
	);
}

export function CustomProviderPanel({
	existing,
	existingCustomByConnectorId,
	machineId,
	machineName,
	roundedBottom = false,
	onAddModelToExisting,
	onSaved,
	onClose,
}: {
	readonly existing?: ConnectionSummary | undefined;
	readonly existingCustomByConnectorId?: ReadonlyMap<string, ConnectionSummary> | undefined;
	readonly machineId?: string | undefined;
	readonly machineName?: string | undefined;
	readonly roundedBottom?: boolean | undefined;
	readonly onAddModelToExisting?: (
		target: ConnectionSummary,
		seed: { readonly model: string; readonly advanced: string },
	) => void;
	readonly onSaved: (name: string) => void;
	readonly onClose: () => void;
}) {
	const machineField = machineId === undefined ? {} : { machineId };
	const targetHost = machineName ?? "this machine";

	const [draft, setDraft] = useState<CustomProviderDraft>(() =>
		existing === undefined ? EMPTY_DRAFT : draftFromConnection(existing),
	);
	const [activeIndex, setActiveIndex] = useState(0);
	const [providerAdvancedOpen, setProviderAdvancedOpen] = useState(false);
	const [modelAdvancedOpen, setModelAdvancedOpen] = useState(() => {
		if (existing === undefined) return false;
		const initial = draftFromConnection(existing);
		return (initial.models[0]?.advanced.length ?? 0) > 0;
	});
	const nextModelKey = useRef(1);
	const [touched, setTouched] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [submitError, setSubmitError] = useState<string | null>(null);

	const createCustom = useAtomSet(createCustomConnectionAtom, { mode: "promise" });
	const updateCustom = useAtomSet(updateCustomConnectionAtom, { mode: "promise" });
	const saveApiKey = useAtomSet(setApiKeyAtom, { mode: "promise" });

	const root = useRef<HTMLFormElement>(null);
	const id = useId();

	const safeIndex = Math.min(activeIndex, Math.max(0, draft.models.length - 1));
	const activeModel = draft.models[safeIndex] ?? emptyModelDraft();

	const patch = (next: Partial<CustomProviderDraft>) => {
		setDraft((current) => ({ ...current, ...next }));
		setSubmitError(null);
	};

	const patchActiveModel = (next: Partial<ModelDraft>) => {
		setDraft((current) => ({
			...current,
			models: current.models.map((item, index) => (index === safeIndex ? { ...item, ...next } : item)),
		}));
		setSubmitError(null);
	};

	const removeModelAt = (index: number) => {
		if (draft.models.length <= 1) return;
		const nextModels = draft.models.filter((_, i) => i !== index);
		const nextIndex = Math.min(safeIndex, nextModels.length - 1);
		setDraft((current) => ({ ...current, models: nextModels }));
		setActiveIndex(nextIndex);
		setModelAdvancedOpen((nextModels[nextIndex]?.advanced.trim().length ?? 0) > 0);
	};

	const appendModel = () => {
		const added = emptyModelDraft(`m-new-${nextModelKey.current++}`);
		const nextIndex = draft.models.length;
		setDraft((current) => ({ ...current, models: [...current.models, added] }));
		setActiveIndex(nextIndex);
		setModelAdvancedOpen(false);
	};

	const matchedExisting =
		existing === undefined && draft.name.trim().length >= 2
			? existingCustomByConnectorId?.get(connectorIdFor(draft.slug || slugify(draft.name)))
			: undefined;

	const invalid = validateDraft(draft, { existing, existingCustomByConnectorId });
	const badProviderJson = validateAdvancedJson(draft.providerAdvanced);
	const firstBadModelJsonIndex = draft.models.findIndex((m) => validateAdvancedJson(m.advanced) !== undefined);
	const badModelJson = validateAdvancedJson(activeModel.advanced);
	const errorFor = (field: "name" | "baseUrl" | "apiKey" | "model") => {
		if (!touched || invalid?.field !== field) return undefined;
		if (field === "model" && invalid.modelIndex !== undefined && invalid.modelIndex !== safeIndex) return undefined;
		return invalid.message;
	};
	const providerJsonErr = touched || draft.providerAdvanced.trim().length > 0 ? badProviderJson : undefined;
	const modelJsonErr = touched || activeModel.advanced.trim().length > 0 ? badModelJson : undefined;

	const previewUid =
		existing !== undefined ? existing.uid : `${connectorIdFor(draft.slug || slugify(draft.name))}/default`;
	const host = hostOf(draft.baseUrl);

	const close = () => {
		const container = root.current?.closest("[data-connector]");
		const opener = container?.querySelector<HTMLElement>('button[aria-expanded="true"]');
		const hadFocus = root.current?.contains(document.activeElement) ?? false;
		onClose();
		if (hadFocus) opener?.focus({ preventScroll: true });
	};

	const handleSubmit = async () => {
		setTouched(true);
		setSubmitError(null);
		if (invalid !== undefined) {
			if (invalid.field === "model" && invalid.modelIndex !== undefined) {
				setActiveIndex(invalid.modelIndex);
			}
			return;
		}
		if (badProviderJson !== undefined) {
			setProviderAdvancedOpen(true);
			return;
		}
		if (firstBadModelJsonIndex !== -1) {
			setActiveIndex(firstBadModelJsonIndex);
			setModelAdvancedOpen(true);
			return;
		}
		setSubmitting(true);
		try {
			const custom = buildCustomProviderInput(draft, existing !== undefined);
			const trimmedKey = draft.apiKey.trim();

			if (existing !== undefined) {
				await updateCustom({
					payload: {
						...machineField,
						ref: existing.id,
						label: custom.name,
						custom,
					},
					reactivityKeys: codeworkKey,
				});
				if (trimmedKey.length > 0 || existing.status !== "active") {
					await saveApiKey({
						payload: { ...machineField, ref: existing.uid, apiKey: trimmedKey },
						reactivityKeys: codeworkKey,
					});
				}
				onSaved(custom.name);
				close();
				return;
			}

			await createCustom({
				payload: {
					...machineField,
					custom,
					slug: "default",
					label: custom.name,
					apiKey: trimmedKey,
					ownership: "shared",
				},
				reactivityKeys: codeworkKey,
			});
			onSaved(custom.name);
			close();
		} catch (cause) {
			setSubmitError(errorMessage(cause));
		} finally {
			setSubmitting(false);
		}
	};

	const modelLabel = (entry: ModelDraft): string => {
		try {
			const parsed =
				entry.advanced.trim().length > 0 ? (JSON.parse(entry.advanced) as Record<string, unknown>) : null;
			if (parsed !== null && typeof parsed["name"] === "string" && parsed["name"].trim().length > 0) {
				return parsed["name"].trim();
			}
		} catch {
			// Fall back to model id while JSON is being edited.
		}
		return entry.id.trim().length > 0 ? entry.id.trim() : "Untitled model";
	};

	return (
		<form
			ref={root}
			noValidate
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.defaultPrevented) {
					event.preventDefault();
					close();
				}
			}}
			onSubmit={(event) => {
				event.preventDefault();
				if (!submitting) void handleSubmit();
			}}
			className={`flex flex-col gap-4 border-t border-edge/60 bg-selection-subtle px-4 py-4 ${roundedBottom ? "rounded-b-[10px]" : ""}`}
		>
			<Field label="Name" htmlFor={`${id}-name`} hint={previewUid} hintMono error={errorFor("name")}>
				<Input
					id={`${id}-name`}
					data-autofocus
					value={draft.name}
					placeholder="e.g. Ollama, LiteLLM, Sarvam"
					spellCheck={false}
					autoComplete="off"
					aria-invalid={errorFor("name") !== undefined}
					className={`h-8 bg-frame-top ${quietField}`}
					onChange={(event) =>
						patch({
							name: event.target.value,
							...(existing === undefined ? { slug: slugify(event.target.value) } : {}),
						})
					}
				/>
				{matchedExisting !== undefined && onAddModelToExisting !== undefined && (
					<div className="mt-1 flex items-center justify-between gap-2 rounded-lg border border-edge bg-frame-top px-2.5 py-1.5 text-xs text-ink-muted">
						<span className="truncate">
							<strong className="font-medium text-ink">
								{matchedExisting.label ?? matchedExisting.spec?.name ?? matchedExisting.connectorId}
							</strong>{" "}
							is already connected.
						</span>
						<Button
							type="button"
							variant="outline"
							size="xs"
							onClick={() =>
								onAddModelToExisting(matchedExisting, {
									model: activeModel.id,
									advanced: activeModel.advanced,
								})
							}
						>
							<Plus size={12} aria-hidden />
							<span>Add Model</span>
						</Button>
					</div>
				)}
			</Field>

			<Field
				label="Base URL"
				htmlFor={`${id}-url`}
				hint={protocolOf(draft.protocol).hint}
				hintMono
				error={errorFor("baseUrl")}
			>
				<Input
					id={`${id}-url`}
					type="url"
					value={draft.baseUrl}
					placeholder="https://api.example.com/v1"
					spellCheck={false}
					autoComplete="off"
					aria-invalid={errorFor("baseUrl") !== undefined}
					className={`h-8 bg-frame-top font-mono text-xs ${quietField}`}
					onChange={(event) => patch({ baseUrl: event.target.value })}
				/>
			</Field>

			<Field label="API Key" htmlFor={`${id}-key`} hint="Optional" error={errorFor("apiKey")}>
				<Input
					id={`${id}-key`}
					type="password"
					value={draft.apiKey}
					placeholder={existing?.status === "active" ? "Leave blank to keep current key" : "sk-…"}
					autoComplete="off"
					spellCheck={false}
					aria-invalid={errorFor("apiKey") !== undefined}
					className={`h-8 bg-frame-top font-mono ${quietField}`}
					onChange={(event) => patch({ apiKey: event.target.value })}
				/>
			</Field>

			<div className="flex flex-col gap-1.5">
				<span id={`${id}-protocol-label`} className="text-xs font-medium text-ink-muted">
					Protocol
				</span>
				<div
					role="radiogroup"
					aria-labelledby={`${id}-protocol-label`}
					className="flex w-fit flex-wrap items-center gap-0.5 rounded-lg bg-selection p-0.5"
				>
					{CUSTOM_PROTOCOLS.map((one) => (
						<button
							key={one.id}
							id={`${id}-protocol-${one.id}`}
							type="button"
							role="radio"
							aria-checked={draft.protocol === one.id}
							onClick={() => patch({ protocol: one.id })}
							className={segmentedButton(draft.protocol === one.id)}
						>
							{one.label}
						</button>
					))}
				</div>
			</div>

			{existing !== undefined ? (
				<>
					<AdvancedJsonField
						label="Provider Advanced"
						placeholder={
							'{\n  "icon": "https://example.com/favicon.ico",\n  "headers": { "X-Title": "CodeWork" }\n}'
						}
						description="Optional provider-wide JSON for icon URL, headers, allowedHosts, options, or authHeader."
						open={providerAdvancedOpen}
						onToggle={() => setProviderAdvancedOpen((current) => !current)}
						value={draft.providerAdvanced}
						onChange={(next) => patch({ providerAdvanced: next })}
						onSubmitShortcut={() => {
							if (!submitting) void handleSubmit();
						}}
						error={providerJsonErr}
					/>

					<div className="flex flex-col gap-1.5">
						<div className="flex h-6 items-center justify-between gap-2">
							<span className="text-xs font-medium text-ink-muted">
								Models{" "}
								<span className="font-normal text-ink-muted/80 tabular-nums">· {draft.models.length}</span>
							</span>
							<Button type="button" variant="ghost" size="xs" onClick={appendModel}>
								<Plus size={12} aria-hidden />
								<span>Add Model</span>
							</Button>
						</div>
						<div className="flex flex-col divide-y divide-edge/60 overflow-hidden rounded-lg border border-edge bg-frame-top">
							{draft.models.map((entry, index) => {
								const active = index === safeIndex;
								const display = modelLabel(entry);
								const rawId = entry.id.trim();
								const rowHasError =
									(touched && invalid?.field === "model" && invalid.modelIndex === index) ||
									validateAdvancedJson(entry.advanced) !== undefined;
								return (
									<div key={entry.key} className="flex flex-col">
										<div
											className={`flex min-h-9 items-center gap-1.5 px-2.5 py-1.5 transition-colors duration-150 ease-(--ease-out) ${
												active ? "bg-selection-subtle/70" : "hover:bg-selection-subtle/40"
											}`}
										>
											<button
												type="button"
												aria-expanded={active}
												onClick={() => {
													setActiveIndex(index);
													setModelAdvancedOpen(entry.advanced.trim().length > 0);
												}}
												className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left text-xs transition-colors duration-150 ease-(--ease-out) outline-none focus-visible:ring-2 focus-visible:ring-ring"
											>
												<ChevronRight
													size={11}
													className={`shrink-0 text-ink-muted transition-transform duration-150 ease-(--ease-out) motion-reduce:transition-none ${active ? "rotate-90" : ""}`}
													aria-hidden
												/>
												<span
													className={`truncate font-medium ${rowHasError ? "text-destructive" : "text-ink"}`}
												>
													{display}
												</span>
												{rawId.length > 0 && rawId !== display && (
													<code className="min-w-0 truncate font-mono text-2xs text-ink-muted">
														{rawId}
													</code>
												)}
											</button>
											{draft.models.length > 1 && (
												<button
													type="button"
													aria-label={`Remove ${display}`}
													onClick={() => removeModelAt(index)}
													className="relative grid size-6 shrink-0 place-items-center rounded-md text-ink-muted transition-[background-color,color,transform] duration-150 ease-(--ease-out) outline-none before:absolute before:-inset-1.5 before:content-[''] hover:bg-selection hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96]"
												>
													<X size={12} aria-hidden />
												</button>
											)}
										</div>
										{active && (
											<div className="flex flex-col gap-3 border-t border-edge/60 bg-selection-subtle/40 px-3 py-3">
												<Field label="Model" htmlFor={`${id}-model-${index}`} error={errorFor("model")}>
													<Input
														id={`${id}-model-${index}`}
														value={activeModel.id}
														placeholder="e.g. llama3.3:70b or qwen/qwen3-coder"
														spellCheck={false}
														autoComplete="off"
														aria-invalid={errorFor("model") !== undefined}
														className={`h-8 bg-frame-top font-mono text-xs ${quietField}`}
														onChange={(event) => patchActiveModel({ id: event.target.value })}
													/>
												</Field>
												<AdvancedJsonField
													open={modelAdvancedOpen}
													onToggle={() => setModelAdvancedOpen((current) => !current)}
													value={activeModel.advanced}
													onChange={(next) => patchActiveModel({ advanced: next })}
													onSubmitShortcut={() => {
														if (!submitting) void handleSubmit();
													}}
													error={modelJsonErr}
												/>
											</div>
										)}
									</div>
								);
							})}
						</div>
					</div>
				</>
			) : (
				<>
					<Field label="Model" htmlFor={`${id}-model`} error={errorFor("model")}>
						<Input
							id={`${id}-model`}
							value={activeModel.id}
							placeholder="e.g. llama3.3:70b or qwen/qwen3-coder"
							spellCheck={false}
							autoComplete="off"
							aria-invalid={errorFor("model") !== undefined}
							className={`h-8 bg-frame-top font-mono text-xs ${quietField}`}
							onChange={(event) => patchActiveModel({ id: event.target.value })}
						/>
					</Field>

					<AdvancedJsonField
						open={modelAdvancedOpen}
						onToggle={() => setModelAdvancedOpen((current) => !current)}
						value={activeModel.advanced}
						onChange={(next) => patchActiveModel({ advanced: next })}
						onSubmitShortcut={() => {
							if (!submitting) void handleSubmit();
						}}
						error={modelJsonErr}
					/>
				</>
			)}

			{submitError !== null && <Failure>{submitError}</Failure>}

			<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
				<div className="flex min-w-0 flex-col gap-0.5 text-2xs text-ink-muted">
					<span>Stored Locally on {targetHost}</span>
					{host !== undefined && (
						<span className="truncate text-ink-muted/80">
							Allowed host <code className="font-mono">{host}</code>
						</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-2">
					<Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={close}>
						Cancel
					</Button>
					<Button type="submit" size="sm" disabled={submitting}>
						{submitting ? "Saving…" : existing !== undefined ? "Save Changes" : "Save"}
					</Button>
				</div>
			</div>
		</form>
	);
}
