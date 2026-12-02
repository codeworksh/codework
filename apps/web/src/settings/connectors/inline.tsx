import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type {
	ConnectionSummary,
	ConnectorSpec,
	DeviceStartResult,
	Ownership,
	StoredAuthType,
} from "@codeworksh/contract";
import {
	ArrowSquareOutIcon,
	CheckIcon,
	CopyIcon,
	KeyIcon,
	PlusIcon,
	ShieldCheckIcon,
	ShuffleIcon,
	SignInIcon,
	XIcon,
} from "@phosphor-icons/react";
import { AsyncResult } from "effect/reactivity";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Collapse } from "@/components/collapse";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { quietField } from "../blocks";
import { Failure } from "../machines/shared";
import {
	createConnectionAtom,
	devicePollAtom,
	deviceStartAtom,
	errorMessage,
	oauthFinishAtom,
	oauthRunAtom,
	setApiKeyAtom,
	slugOf,
} from "./atoms";
import { initialConnectionName, labelFromSlug, randomConnectionSlug, slugifyConnectionName } from "./slug";

interface InlineConnectPanelProps {
	readonly open: boolean;
	readonly connector: ConnectorSpec;
	/** Present when re-authenticating an existing Connection; omitted when creating a new one. */
	readonly existing?: ConnectionSummary | undefined;
	/** Slugs already used by Connections of this connector, used to avoid collisions. */
	readonly existingSlugs?: ReadonlySet<string> | undefined;
	/** Target machine row id; omitted for the default machine. */
	readonly machineId?: string | undefined;
	readonly machineName?: string | undefined;
	/** True when inside a personal workspace; hides the personal/shared scope question. */
	readonly isPersonal: boolean;
	/** True when inset inside a `<Group>` card; false when rendered inside its own elevated card. */
	readonly inset?: boolean;
	readonly onConnected: () => void;
	readonly onClose: () => void;
}

// Past `Collapse`'s close, so the panel unmounts once it is out of sight.
const UNMOUNT_MS = 320;

/**
 * A connector's panel opening beneath its row. It mounts on open and unmounts once closed, so a closed
 * row holds no typed secret or live stream; `Collapse` draws the motion. Once open it scrolls into view,
 * since a row near the bottom would otherwise open below the fold.
 */
export function CollapsiblePanel({ open, children }: { readonly open: boolean; readonly children: ReactNode }) {
	const box = useRef<HTMLDivElement>(null);
	const [mounted, setMounted] = useState(open);
	const [shown, setShown] = useState(false);
	if (open && !mounted) setMounted(true);

	// The closed state is laid out once before opening, so it opens with motion instead of appearing.
	useLayoutEffect(() => {
		if (!open || !mounted || shown) return;
		void box.current?.offsetHeight;
		setShown(true);
	}, [open, mounted, shown]);

	useEffect(() => {
		if (open) return;
		setShown(false);
		const timer = setTimeout(() => setMounted(false), UNMOUNT_MS);
		return () => clearTimeout(timer);
	}, [open]);

	if (!mounted) return null;

	return (
		<div ref={box}>
			<Collapse
				open={shown}
				onOpened={() => {
					// Focused only once open: closed content is inert, and focus mid-motion fights the scroll.
					box.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
					// A frame later, once `Collapse` has dropped its clip: scrolling in the same commit gets cut short.
					requestAnimationFrame(() => {
						const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
						box.current?.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
					});
				}}
			>
				{children}
			</Collapse>
		</div>
	);
}

/** "OAuth · API Key · Env", then how many Connections this connector already has. */
export const authSummary = (spec: ConnectorSpec, connected = 0): string =>
	[
		...(spec.auth.oauth !== undefined ? ["OAuth"] : []),
		...(spec.auth.apikey !== undefined ? ["API Key"] : []),
		...(spec.auth.env !== undefined ? ["Env"] : []),
		...(connected > 0 ? [`${connected} connected`] : []),
	].join(" · ");

/** The row button that opens and closes a connector's inline panel. */
export function ConnectToggle({
	open,
	name,
	action = "connect",
	onClick,
}: {
	readonly open: boolean;
	readonly name: string;
	readonly action?: "connect" | "sign-in";
	readonly onClick: () => void;
}) {
	const label = action === "connect" ? "Connect" : "Sign In";
	const Icon = action === "connect" ? PlusIcon : SignInIcon;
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
			{open ? <XIcon size={13} aria-hidden /> : <Icon size={13} aria-hidden />}
			<span>{open ? "Close" : label}</span>
		</Button>
	);
}

const availableStoredAuths = (spec: ConnectorSpec): ReadonlyArray<StoredAuthType> => [
	...(spec.auth.oauth !== undefined ? (["oauth"] as const) : []),
	...(spec.auth.apikey !== undefined ? (["apikey"] as const) : []),
];

const openExternal = (url: string) => {
	window.open(url, "_blank", "noopener,noreferrer");
};

const segmentedButton = (active: boolean) =>
	`inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-[background-color,color,box-shadow,transform] duration-150 ease-(--ease-out) outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96] ${
		active ? "bg-frame-top text-ink shadow-xs" : "text-ink-muted hover:text-ink"
	}`;

export function InlineConnectPanel({
	open,
	connector,
	existing,
	existingSlugs,
	machineId,
	machineName,
	isPersonal,
	inset = true,
	onConnected,
	onClose,
}: InlineConnectPanelProps) {
	const machineField = machineId === undefined ? {} : { machineId };
	const targetHost = machineName ?? "this machine";
	const fieldBg = inset ? "bg-frame-top" : "bg-frame dark:bg-input/30";
	const methods = availableStoredAuths(connector);
	const defaultAuth: StoredAuthType =
		existing?.authType === "oauth" || existing?.authType === "apikey" ? existing.authType : (methods[0] ?? "apikey");

	const [authType, setAuthType] = useState<StoredAuthType>(defaultAuth);
	const [name, setName] = useState(() =>
		existing ? (existing.label ?? labelFromSlug(slugOf(existing.uid))) : initialConnectionName(existingSlugs),
	);
	const [ownership, setOwnership] = useState<Ownership>(
		existing?.ownership ??
			(defaultAuth === "oauth"
				? (connector.auth.oauth?.defaultOwnership ?? "personal")
				: (connector.auth.apikey?.defaultOwnership ?? "shared")),
	);
	const [fields, setFields] = useState<Record<string, string>>(existing?.config.fields ?? {});
	const [apiKey, setApiKey] = useState("");
	const [useDevice, setUseDevice] = useState(
		connector.auth.oauth !== undefined &&
			!connector.auth.oauth.grants.includes("authorization_code") &&
			connector.auth.oauth.grants.includes("device_code"),
	);

	const supportsBothGrants =
		connector.auth.oauth !== undefined &&
		connector.auth.oauth.grants.includes("authorization_code") &&
		connector.auth.oauth.grants.includes("device_code");
	const oauthFields = connector.auth.oauth?.fields;
	const hasOAuthOptions = supportsBothGrants || (oauthFields !== undefined && oauthFields.length > 0);

	const [activeConn, setActiveConn] = useState<ConnectionSummary | undefined>(existing);
	const [step, setStep] = useState<"configure" | "oauth" | "device">(
		existing === undefined || existing.authType !== "oauth" || hasOAuthOptions
			? "configure"
			: connector.auth.oauth !== undefined &&
				  !connector.auth.oauth.grants.includes("authorization_code") &&
				  connector.auth.oauth.grants.includes("device_code")
				? "device"
				: "oauth",
	);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const root = useRef<HTMLDivElement>(null);
	const keyInputRef = useRef<HTMLInputElement>(null);

	const createConnection = useAtomSet(createConnectionAtom, { mode: "promise" });
	const saveApiKey = useAtomSet(setApiKeyAtom, { mode: "promise" });

	const authFields = authType === "oauth" ? oauthFields : connector.auth.apikey?.fields;
	const showScopePicker = !isPersonal && !existing && authType === "oauth";

	const derivedSlug = slugifyConnectionName(name) || "default";
	const previewUid = `${connector.id}/${derivedSlug}`;

	// The panel unmounts on close, so focus is handed back by hand: to the button that opened it, or once
	// that is gone (a reconnect opened from the row's menu), to the row's menu.
	const close = () => {
		const row = root.current?.closest("[data-connector]");
		const opener = row?.querySelector<HTMLElement>('button[aria-expanded="true"]');
		const hadFocus = root.current?.contains(document.activeElement) ?? false;
		onClose();
		if (!hadFocus) return;
		opener?.focus({ preventScroll: true });
		// After the close renders: the opener may have left with the panel.
		setTimeout(() => {
			if (opener?.isConnected) return;
			row?.querySelector<HTMLElement>("button[aria-expanded]")?.focus({ preventScroll: true });
		}, 0);
	};

	const handleSelectAuth = (next: StoredAuthType) => {
		setAuthType(next);
		setError(null);
		if (next === "apikey") requestAnimationFrame(() => keyInputRef.current?.focus());
		setOwnership(
			next === "oauth"
				? (connector.auth.oauth?.defaultOwnership ?? "personal")
				: (connector.auth.apikey?.defaultOwnership ?? "shared"),
		);
	};

	const handleRollSlug = () => {
		const nextSlug = randomConnectionSlug(existingSlugs);
		setName(labelFromSlug(nextSlug));
		setError(null);
	};

	const handleSubmitConfigure = async () => {
		setError(null);
		if (authType === "apikey" && apiKey.trim().length === 0) {
			setError("Enter an API key to continue.");
			return;
		}
		if (!existing && derivedSlug.length < 2) {
			setError("Connection Name must contain at least 2 letters or numbers.");
			return;
		}
		setSubmitting(true);
		try {
			const cleanFields = Object.fromEntries(
				Object.entries(fields)
					.map(([k, v]) => [k, v.trim()] as const)
					.filter(([, v]) => v.length > 0),
			);
			const effectiveOwnership: Ownership =
				isPersonal && authType === "oauth"
					? "personal"
					: authType === "apikey"
						? (connector.auth.apikey?.defaultOwnership ?? "shared")
						: ownership;
			const trimmedName = name.trim();
			const customLabel = trimmedName.length > 0 && derivedSlug !== "default" ? trimmedName : undefined;

			const conn =
				activeConn ??
				(await createConnection({
					payload: {
						...machineField,
						connector: connector.id,
						slug: derivedSlug,
						...(customLabel !== undefined ? { label: customLabel } : {}),
						authType,
						ownership: effectiveOwnership,
						...(Object.keys(cleanFields).length > 0 ? { config: { fields: cleanFields } } : {}),
					},
				}));
			setActiveConn(conn);

			if (authType === "apikey") {
				await saveApiKey({ payload: { ...machineField, ref: conn.uid, apiKey: apiKey.trim() } });
				onConnected();
				close();
				return;
			}

			setStep(useDevice ? "device" : "oauth");
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setSubmitting(false);
		}
	};

	const slugId = `connector-slug-${connector.id}-${existing?.id ?? "new"}`;
	const keyId = `connector-apikey-${connector.id}-${existing?.id ?? "new"}`;
	const authId = `connector-auth-${connector.id}-${existing?.id ?? "new"}`;
	const envVars = existing === undefined ? connector.auth.env?.vars : undefined;

	return (
		<div
			ref={root}
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.defaultPrevented) {
					event.preventDefault();
					close();
				}
			}}
			className={inset ? "border-t border-edge/60 bg-selection-subtle px-4 py-4" : ""}
		>
			{step === "configure" && (
				<div className="flex flex-col gap-4">
					{!existing && methods.length > 1 && (
						<div className="flex items-center justify-between gap-3">
							<span id={`${authId}-label`} className="text-xs font-medium text-ink-muted">
								Authentication
							</span>
							<div
								role="radiogroup"
								aria-labelledby={`${authId}-label`}
								className="inline-flex items-center gap-0.5 rounded-lg bg-selection p-0.5"
							>
								{methods.map((method) => (
									<button
										key={method}
										type="button"
										role="radio"
										aria-checked={authType === method}
										onClick={() => handleSelectAuth(method)}
										className={segmentedButton(authType === method)}
									>
										{method === "oauth" ? (
											<ShieldCheckIcon size={13} aria-hidden />
										) : (
											<KeyIcon size={13} aria-hidden />
										)}
										<span>{method === "oauth" ? "OAuth" : "API Key"}</span>
									</button>
								))}
							</div>
						</div>
					)}

					{authType === "apikey" && (
						<div className="flex flex-col gap-1.5">
							<div className="flex h-4 items-center justify-between gap-2">
								<label htmlFor={keyId} className="whitespace-nowrap text-xs font-medium text-ink-muted">
									{existing ? "New API Key" : "API Key"}
								</label>
								{connector.auth.apikey?.keyUrl && (
									<a
										href={connector.auth.apikey.keyUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="inline-flex shrink-0 items-center gap-1 rounded-sm whitespace-nowrap text-xs text-ink-muted outline-none transition-colors duration-150 ease-(--ease-out) hover:text-ink focus-visible:ring-2 focus-visible:ring-ring"
									>
										<span>Get Key</span>
										<ArrowSquareOutIcon size={12} aria-hidden />
									</a>
								)}
							</div>
							<Input
								ref={keyInputRef}
								data-autofocus
								id={keyId}
								type="password"
								value={apiKey}
								onChange={(e) => setApiKey(e.target.value)}
								placeholder={connector.auth.apikey?.placeholder ?? "Paste API key…"}
								autoComplete="off"
								spellCheck={false}
								className={`h-8 ${fieldBg} ${quietField}`}
								onKeyDown={(e) => {
									if (e.key === "Enter" && !submitting) void handleSubmitConfigure();
								}}
							/>
						</div>
					)}

					{!existing && (
						<div className="flex flex-col gap-1.5">
							<div className="flex h-4 items-center justify-between gap-3">
								<label
									htmlFor={slugId}
									className="shrink-0 whitespace-nowrap text-xs font-medium text-ink-muted"
								>
									Connection Name
								</label>
								<span className="min-w-0 truncate font-mono text-2xs text-ink-muted/80" title={previewUid}>
									{previewUid}
								</span>
							</div>
							<div className="flex items-center gap-1.5">
								<Input
									data-autofocus
									id={slugId}
									value={name}
									onChange={(e) => setName(e.target.value)}
									placeholder="e.g. Work Account"
									autoComplete="off"
									spellCheck={false}
									className={`h-8 flex-1 ${fieldBg} ${quietField}`}
									onKeyDown={(e) => {
										if (e.key === "Enter" && !submitting) void handleSubmitConfigure();
									}}
								/>
								<Button
									type="button"
									variant="outline"
									size="icon"
									aria-label="Generate Random Connection Name"
									title="Generate Random Name"
									onClick={handleRollSlug}
									className={`relative shrink-0 ${fieldBg} before:absolute before:-inset-1.5`}
								>
									<ShuffleIcon size={14} aria-hidden />
								</Button>
							</div>
						</div>
					)}

					{showScopePicker && (
						<div className="flex items-center justify-between gap-3">
							<div className="flex flex-col gap-0.5">
								<span id={`${authId}-access`} className="text-xs font-medium text-ink-muted">
									Access
								</span>
								<span className="text-2xs text-ink-muted/80">
									{ownership === "personal"
										? "Each workspace member signs in with their own account."
										: "Shared across members of this workspace."}
								</span>
							</div>
							<div
								role="radiogroup"
								aria-labelledby={`${authId}-access`}
								className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-selection p-0.5"
							>
								{(["personal", "shared"] as const).map((mode) => (
									<button
										key={mode}
										type="button"
										role="radio"
										aria-checked={ownership === mode}
										onClick={() => setOwnership(mode)}
										className={segmentedButton(ownership === mode)}
									>
										{mode === "personal" ? "Personal" : "Shared"}
									</button>
								))}
							</div>
						</div>
					)}

					{authType === "oauth" && supportsBothGrants && (
						<div className="flex items-center justify-between gap-3">
							<div className="flex flex-col gap-0.5">
								<span id={`${authId}-method`} className="text-xs font-medium text-ink-muted">
									Sign-In Method
								</span>
								<span className="text-2xs text-ink-muted/80">
									{useDevice
										? "One-time device code without a local callback port."
										: "Sign in via browser redirect."}
								</span>
							</div>
							<div
								role="radiogroup"
								aria-labelledby={`${authId}-method`}
								className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-selection p-0.5"
							>
								<button
									type="button"
									role="radio"
									aria-checked={!useDevice}
									onClick={() => setUseDevice(false)}
									className={segmentedButton(!useDevice)}
								>
									Browser
								</button>
								<button
									type="button"
									role="radio"
									aria-checked={useDevice}
									onClick={() => setUseDevice(true)}
									className={segmentedButton(useDevice)}
								>
									Device Code
								</button>
							</div>
						</div>
					)}

					{authFields?.map((field) => (
						<div key={field.key} className="flex flex-col gap-1.5">
							<label
								htmlFor={`field-${connector.id}-${field.key}`}
								className="text-xs font-medium text-ink-muted"
							>
								{field.label}
								{!field.required && <span className="font-normal text-ink-muted/80"> (Optional)</span>}
							</label>
							<Input
								id={`field-${connector.id}-${field.key}`}
								value={fields[field.key] ?? ""}
								onChange={(e) => setFields((prev) => ({ ...prev, [field.key]: e.target.value }))}
								placeholder={field.placeholder}
								autoComplete="off"
								spellCheck={false}
								className={`h-8 ${fieldBg} ${quietField}`}
								onKeyDown={(e) => {
									if (e.key === "Enter" && !submitting) void handleSubmitConfigure();
								}}
							/>
						</div>
					))}

					{error && <Failure>{error}</Failure>}

					<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
						<div className="flex min-w-0 flex-col gap-0.5 text-2xs text-ink-muted">
							<span>Stored locally on {targetHost}</span>
							{envVars !== undefined && envVars.length > 0 && (
								<span>
									Or set{" "}
									{envVars.map((name, index) => (
										<span key={name}>
											{index > 0 && " or "}
											<code className="font-mono">{name}</code>
										</span>
									))}{" "}
									in its environment
								</span>
							)}
						</div>
						<div className="flex shrink-0 items-center gap-2">
							<Button type="button" size="sm" disabled={submitting} onClick={() => void handleSubmitConfigure()}>
								{submitting
									? "Connecting…"
									: authType === "apikey"
										? "Save API Key"
										: useDevice
											? "Get Device Code"
											: "Continue with OAuth"}
							</Button>
						</div>
					</div>
				</div>
			)}

			{open && step === "oauth" && activeConn !== undefined && (
				<OAuthBrowserStep
					connection={activeConn}
					machineId={machineId}
					isCodex={connector.auth.oauth?.handler === "openai-codex"}
					fieldBg={fieldBg}
					onDone={() => {
						onConnected();
						close();
					}}
				/>
			)}

			{open && step === "device" && activeConn !== undefined && (
				<OAuthDeviceStep
					connection={activeConn}
					machineId={machineId}
					enterpriseUrl={fields["enterpriseUrl"]?.trim() || undefined}
					onDone={() => {
						onConnected();
						close();
					}}
				/>
			)}
		</div>
	);
}

function OAuthBrowserStep({
	connection,
	machineId,
	isCodex,
	fieldBg,
	onDone,
}: {
	readonly connection: ConnectionSummary;
	readonly machineId?: string | undefined;
	readonly isCodex: boolean;
	readonly fieldBg: string;
	readonly onDone: () => void;
}) {
	const key = `${machineId ?? ""}\0${connection.uid}\0${isCodex ? "1" : "0"}`;
	const progress = useAtomValue(oauthRunAtom(key));
	const finishManual = useAtomSet(oauthFinishAtom, { mode: "promise" });
	const [manualInput, setManualInput] = useState("");
	const [manualError, setManualError] = useState<string | null>(null);
	const [finishing, setFinishing] = useState(false);
	const [copied, setCopied] = useState(false);
	const openedRef = useRef<string | null>(null);

	const event = AsyncResult.isSuccess(progress) ? progress.value : undefined;
	const streamError = AsyncResult.isFailure(progress) ? errorMessage(progress.cause) : null;

	useEffect(() => {
		if (event?._tag === "Authorize" && openedRef.current !== event.authorizeUrl) {
			openedRef.current = event.authorizeUrl;
			openExternal(event.authorizeUrl);
		}
		if (event?._tag === "Connected") {
			onDone();
		}
	}, [event, onDone]);

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);

	const handleCopy = async (url: string) => {
		await navigator.clipboard.writeText(url);
		setCopied(true);
	};

	const handleManualSubmit = async () => {
		if (event?._tag !== "Authorize" || manualInput.trim().length === 0) return;
		setManualError(null);
		setFinishing(true);
		try {
			await finishManual({
				payload: {
					...(machineId === undefined ? {} : { machineId }),
					state: event.state,
					code: manualInput.trim(),
				},
			});
			onDone();
		} catch (cause) {
			setManualError(errorMessage(cause));
		} finally {
			setFinishing(false);
		}
	};

	return (
		<div className="flex flex-col gap-3.5">
			{event === undefined && streamError === null && (
				<p className="text-xs text-ink-muted">Starting OAuth authorization flow…</p>
			)}

			{event?._tag === "Authorize" && (
				<>
					<div className="flex flex-wrap items-center justify-between gap-3">
						<div className="flex min-w-0 flex-col gap-0.5">
							<span className="text-xs font-medium text-ink">Complete Sign-In in Your Browser</span>
							<span className="truncate font-mono text-2xs text-ink-muted">Waiting on {event.redirectUrl}</span>
						</div>
						<div className="flex shrink-0 items-center gap-1.5">
							<Button
								type="button"
								size="sm"
								className="pr-2 pl-2.5"
								onClick={() => openExternal(event.authorizeUrl)}
							>
								<span>Open Browser</span>
								<ArrowSquareOutIcon size={13} aria-hidden />
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="bg-frame-top pr-2.5 pl-2"
								onClick={() => void handleCopy(event.authorizeUrl)}
							>
								{copied ? <CheckIcon size={13} aria-hidden /> : <CopyIcon size={13} aria-hidden />}
								<span aria-live="polite">{copied ? "Copied" : "Copy Link"}</span>
							</Button>
						</div>
					</div>

					<div className="flex flex-col gap-1.5">
						<label htmlFor={`oauth-manual-${connection.id}`} className="text-2xs text-ink-muted">
							Browser didn’t redirect back? Paste the full redirected URL:
						</label>
						<div className="flex gap-2">
							<Input
								id={`oauth-manual-${connection.id}`}
								value={manualInput}
								onChange={(e) => setManualInput(e.target.value)}
								placeholder="http://127.0.0.1:…/oauth/callback?code=…"
								autoComplete="off"
								spellCheck={false}
								className={`h-8 ${fieldBg} ${quietField}`}
								onKeyDown={(e) => {
									if (e.key === "Enter" && !finishing && manualInput.trim().length > 0) {
										void handleManualSubmit();
									}
								}}
							/>
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="h-8 bg-frame-top"
								disabled={finishing || manualInput.trim().length === 0}
								onClick={() => void handleManualSubmit()}
							>
								Submit
							</Button>
						</div>
					</div>
				</>
			)}

			{(streamError ?? manualError) && <Failure>{streamError ?? manualError}</Failure>}
		</div>
	);
}

function OAuthDeviceStep({
	connection,
	machineId,
	enterpriseUrl,
	onDone,
}: {
	readonly connection: ConnectionSummary;
	readonly machineId?: string | undefined;
	readonly enterpriseUrl?: string | undefined;
	readonly onDone: () => void;
}) {
	const startDevice = useAtomSet(deviceStartAtom, { mode: "promise" });
	const pollDevice = useAtomSet(devicePollAtom, { mode: "promise" });
	const [device, setDevice] = useState<DeviceStartResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		let cancelled = false;
		void startDevice({
			payload: {
				...(machineId === undefined ? {} : { machineId }),
				ref: connection.uid,
				...(enterpriseUrl !== undefined ? { enterpriseUrl } : {}),
			},
		}).then(
			(started) => {
				if (!cancelled) setDevice(started);
			},
			(cause: unknown) => {
				if (!cancelled) setError(errorMessage(cause));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [connection.uid, enterpriseUrl, machineId, startDevice]);

	useEffect(() => {
		if (device === null) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const schedule = (seconds: number) => {
			timer = setTimeout(async () => {
				if (cancelled) return;
				try {
					const result = await pollDevice({
						payload: {
							...(machineId === undefined ? {} : { machineId }),
							state: device.state,
						},
					});
					if (cancelled) return;
					if (result.status === "complete") {
						onDone();
						return;
					}
					schedule(Math.max(2, result.intervalSeconds ?? device.intervalSeconds));
				} catch (cause) {
					if (!cancelled) setError(errorMessage(cause));
				}
			}, seconds * 1000);
		};

		schedule(Math.max(2, device.intervalSeconds));
		return () => {
			cancelled = true;
			if (timer !== undefined) clearTimeout(timer);
		};
	}, [device, machineId, onDone, pollDevice]);

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);

	const copyCode = async () => {
		if (!device) return;
		await navigator.clipboard.writeText(device.userCode);
		setCopied(true);
	};

	return (
		<div className="flex flex-col gap-3">
			{device === null && error === null && <p className="text-xs text-ink-muted">Requesting device code…</p>}

			{device !== null && (
				<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-edge/70 bg-frame-top px-3.5 py-2.5">
					<div className="flex items-center gap-3">
						<code className="text-base font-semibold tracking-widest tabular-nums select-all">
							{device.userCode}
						</code>
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="pr-2.5 pl-2"
							onClick={() => void copyCode()}
						>
							{copied ? <CheckIcon size={13} aria-hidden /> : <CopyIcon size={13} aria-hidden />}
							<span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
						</Button>
					</div>
					<div className="flex items-center gap-2.5">
						<span className="text-xs text-ink-muted">Waiting for approval…</span>
						<Button
							type="button"
							size="sm"
							className="pr-2 pl-2.5"
							onClick={() => openExternal(device.verificationUri)}
						>
							<span>Open Verification</span>
							<ArrowSquareOutIcon size={13} aria-hidden />
						</Button>
					</div>
				</div>
			)}

			{error && <Failure>{error}</Failure>}
		</div>
	);
}
