import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type {
	ConnectionSummary,
	ConnectorSpec,
	DeviceStartResult,
	Ownership,
	StoredAuthType,
} from "@codeworksh/contract";
import { ArrowSquareOutIcon, CheckIcon, CopyIcon, KeyIcon, ShieldCheckIcon, ShuffleIcon } from "@phosphor-icons/react";
import { AsyncResult } from "effect/reactivity";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { quietField } from "../blocks";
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

const EXIT_MS = 160;

/**
 * Interruptible CSS-grid disclosure: enters at 220ms and exits 27% faster at 160ms with `--ease-drawer`.
 * Unmounts children after the exit transition settles so closed rows hold no state or live streams.
 */
export function CollapsiblePanel({ open, children }: { readonly open: boolean; readonly children: ReactNode }) {
	const [mounted, setMounted] = useState(open);
	const [visible, setVisible] = useState(false);

	useEffect(() => {
		if (open) {
			setMounted(true);
			let frame2: number | undefined;
			const frame1 = requestAnimationFrame(() => {
				frame2 = requestAnimationFrame(() => setVisible(true));
			});
			return () => {
				cancelAnimationFrame(frame1);
				if (frame2 !== undefined) cancelAnimationFrame(frame2);
			};
		}
		setVisible(false);
		const timer = setTimeout(() => setMounted(false), EXIT_MS + 20);
		return () => clearTimeout(timer);
	}, [open]);

	if (!mounted) return null;

	return (
		<div
			aria-hidden={!visible}
			className={`grid transition-[grid-template-rows,opacity] ease-(--ease-drawer) motion-reduce:transition-none ${
				visible
					? "grid-rows-[1fr] opacity-100 duration-[220ms]"
					: "pointer-events-none grid-rows-[0fr] opacity-0 duration-[160ms]"
			}`}
		>
			<div className="min-h-0 overflow-hidden">
				<div
					className={`transition-transform ease-(--ease-drawer) motion-reduce:transition-none ${
						visible ? "translate-y-0 duration-[220ms]" : "-translate-y-1 duration-[160ms]"
					}`}
				>
					{children}
				</div>
			</div>
		</div>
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

	const keyInputRef = useRef<HTMLInputElement>(null);
	const nameInputRef = useRef<HTMLInputElement>(null);

	const createConnection = useAtomSet(createConnectionAtom, { mode: "promise" });
	const saveApiKey = useAtomSet(setApiKeyAtom, { mode: "promise" });

	const authFields = authType === "oauth" ? oauthFields : connector.auth.apikey?.fields;
	const showScopePicker = !isPersonal && !existing && authType === "oauth";

	const derivedSlug = slugifyConnectionName(name) || "default";
	const previewUid = `${connector.id}/${derivedSlug}`;

	// Focus without scrolling while the panel expands so Chromium doesn't jump the scroll position.
	useEffect(() => {
		if (!open || step !== "configure") return;
		const target = authType === "apikey" ? keyInputRef.current : !existing ? nameInputRef.current : null;
		if (target === null) return;
		const timer = setTimeout(() => target.focus({ preventScroll: true }), 40);
		return () => clearTimeout(timer);
	}, [open, step, authType, existing]);

	const handleSelectAuth = (next: StoredAuthType) => {
		setAuthType(next);
		setError(null);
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
				onClose();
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

	return (
		<div
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.defaultPrevented) {
					event.preventDefault();
					onClose();
				}
			}}
			className={inset ? "border-t border-edge/60 bg-selection-subtle px-4 py-4" : ""}
		>
			{step === "configure" && (
				<div className="flex flex-col gap-4">
					{!existing && methods.length > 1 && (
						<div className="flex items-center justify-between gap-3">
							<span className="text-xs font-medium text-ink-muted">Authentication</span>
							<div className="inline-flex items-center gap-0.5 rounded-lg bg-selection p-0.5">
								{methods.map((method) => (
									<button
										key={method}
										type="button"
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
										className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-ink-muted transition-colors duration-150 ease-(--ease-out) hover:text-ink"
									>
										<span>Get Key</span>
										<ArrowSquareOutIcon size={12} aria-hidden />
									</a>
								)}
							</div>
							<Input
								ref={keyInputRef}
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
									ref={nameInputRef}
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
									className={`relative shrink-0 ${fieldBg} before:absolute before:-inset-1`}
								>
									<ShuffleIcon size={14} aria-hidden />
								</Button>
							</div>
						</div>
					)}

					{showScopePicker && (
						<div className="flex items-center justify-between gap-3">
							<div className="flex flex-col gap-0.5">
								<span className="text-xs font-medium text-ink-muted">Access</span>
								<span className="text-2xs text-ink-muted/80">
									{ownership === "personal"
										? "Each workspace member signs in with their own account."
										: "Shared across members of this workspace."}
								</span>
							</div>
							<div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-selection p-0.5">
								{(["personal", "shared"] as const).map((mode) => (
									<button
										key={mode}
										type="button"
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
								<span className="text-xs font-medium text-ink-muted">Sign-In Method</span>
								<span className="text-2xs text-ink-muted/80">
									{useDevice
										? "One-time device code without a local callback port."
										: "Sign in via browser redirect."}
								</span>
							</div>
							<div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-selection p-0.5">
								<button
									type="button"
									onClick={() => setUseDevice(false)}
									className={segmentedButton(!useDevice)}
								>
									Browser
								</button>
								<button type="button" onClick={() => setUseDevice(true)} className={segmentedButton(useDevice)}>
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

					{error && <p className="text-xs text-destructive">{error}</p>}

					<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
						<span className="text-2xs text-ink-muted">Stored locally on {targetHost}</span>
						<div className="flex shrink-0 items-center gap-2">
							<Button type="button" variant="ghost" size="sm" onClick={onClose}>
								Cancel
							</Button>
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
						onClose();
					}}
					onCancel={onClose}
				/>
			)}

			{open && step === "device" && activeConn !== undefined && (
				<OAuthDeviceStep
					connection={activeConn}
					machineId={machineId}
					enterpriseUrl={fields["enterpriseUrl"]?.trim() || undefined}
					onDone={() => {
						onConnected();
						onClose();
					}}
					onCancel={onClose}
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
	onCancel,
}: {
	readonly connection: ConnectionSummary;
	readonly machineId?: string | undefined;
	readonly isCodex: boolean;
	readonly fieldBg: string;
	readonly onDone: () => void;
	readonly onCancel: () => void;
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

	const handleCopy = async (url: string) => {
		await navigator.clipboard.writeText(url);
		setCopied(true);
		setTimeout(() => setCopied(false), 1500);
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
								<span>{copied ? "Copied" : "Copy Link"}</span>
							</Button>
						</div>
					</div>

					<div className="flex flex-col gap-1.5">
						<label htmlFor={`oauth-manual-${connection.id}`} className="text-2xs text-ink-muted">
							Browser didn’t redirect back? Paste the redirected URL or code:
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

			{(streamError ?? manualError) && <p className="text-xs text-destructive">{streamError ?? manualError}</p>}

			<div className="flex justify-end">
				<Button type="button" variant="ghost" size="sm" onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</div>
	);
}

function OAuthDeviceStep({
	connection,
	machineId,
	enterpriseUrl,
	onDone,
	onCancel,
}: {
	readonly connection: ConnectionSummary;
	readonly machineId?: string | undefined;
	readonly enterpriseUrl?: string | undefined;
	readonly onDone: () => void;
	readonly onCancel: () => void;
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

	const copyCode = async () => {
		if (!device) return;
		await navigator.clipboard.writeText(device.userCode);
		setCopied(true);
		setTimeout(() => setCopied(false), 1500);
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
							<span>{copied ? "Copied" : "Copy"}</span>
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

			{error && <p className="text-xs text-destructive">{error}</p>}

			<div className="flex justify-end">
				<Button type="button" variant="ghost" size="sm" onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</div>
	);
}
