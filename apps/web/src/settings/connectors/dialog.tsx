import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type {
	ConnectionSummary,
	ConnectorSpec,
	DeviceStartResult,
	Ownership,
	StoredAuthType,
} from "@codeworksh/contract";
import { ArrowSquareOutIcon, CheckIcon, CopyIcon, KeyIcon, ShieldCheckIcon } from "@phosphor-icons/react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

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
import {
	createConnectionAtom,
	devicePollAtom,
	deviceStartAtom,
	errorMessage,
	oauthFinishAtom,
	oauthRunAtom,
	setApiKeyAtom,
} from "./atoms";

interface ConnectDialogProps {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly connector: ConnectorSpec;
	/** Present when re-authenticating an existing Connection; omitted when creating a new one. */
	readonly existing?: ConnectionSummary | undefined;
	/** Target machine row id; omitted for the default machine. */
	readonly machineId?: string | undefined;
	readonly machineName?: string | undefined;
	readonly onConnected: () => void;
}

const availableStoredAuths = (spec: ConnectorSpec): ReadonlyArray<StoredAuthType> => [
	...(spec.auth.oauth !== undefined ? (["oauth"] as const) : []),
	...(spec.auth.apikey !== undefined ? (["apikey"] as const) : []),
];

const openExternal = (url: string) => {
	window.open(url, "_blank", "noopener,noreferrer");
};

export function ConnectDialog({
	open,
	onOpenChange,
	connector,
	existing,
	machineId,
	machineName,
	onConnected,
}: ConnectDialogProps) {
	const machineField = machineId === undefined ? {} : { machineId };
	const targetHost = machineName ?? "this machine";
	const methods = availableStoredAuths(connector);
	const defaultAuth: StoredAuthType =
		existing?.authType === "oauth" || existing?.authType === "apikey" ? existing.authType : (methods[0] ?? "apikey");

	const [authType, setAuthType] = useState<StoredAuthType>(defaultAuth);
	const [slug, setSlug] = useState("default");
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
	const [activeConn, setActiveConn] = useState<ConnectionSummary | undefined>(existing);
	const [step, setStep] = useState<"configure" | "oauth" | "device">(
		existing === undefined
			? "configure"
			: existing.authType === "oauth"
				? connector.auth.oauth !== undefined &&
					!connector.auth.oauth.grants.includes("authorization_code") &&
					connector.auth.oauth.grants.includes("device_code")
					? "device"
					: "oauth"
				: "configure",
	);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const createConnection = useAtomSet(createConnectionAtom, { mode: "promise" });
	const saveApiKey = useAtomSet(setApiKeyAtom, { mode: "promise" });

	const authFields = authType === "oauth" ? connector.auth.oauth?.fields : connector.auth.apikey?.fields;
	const supportsBothGrants =
		connector.auth.oauth !== undefined &&
		connector.auth.oauth.grants.includes("authorization_code") &&
		connector.auth.oauth.grants.includes("device_code");

	const handleSelectAuth = (next: StoredAuthType) => {
		setAuthType(next);
		setError(null);
		setOwnership(
			next === "oauth"
				? (connector.auth.oauth?.defaultOwnership ?? "personal")
				: (connector.auth.apikey?.defaultOwnership ?? "shared"),
		);
	};

	const handleSubmitConfigure = async () => {
		setError(null);
		setSubmitting(true);
		try {
			const cleanFields = Object.fromEntries(
				Object.entries(fields)
					.map(([k, v]) => [k, v.trim()] as const)
					.filter(([, v]) => v.length > 0),
			);
			const conn =
				activeConn ??
				(await createConnection({
					payload: {
						...machineField,
						connector: connector.id,
						slug: slug.trim() || "default",
						authType,
						ownership,
						...(Object.keys(cleanFields).length > 0 ? { config: { fields: cleanFields } } : {}),
					},
				}));
			setActiveConn(conn);

			if (authType === "apikey") {
				if (apiKey.trim().length === 0) {
					setError("Enter an API key to continue.");
					setSubmitting(false);
					return;
				}
				await saveApiKey({ payload: { ...machineField, ref: conn.uid, apiKey: apiKey.trim() } });
				onConnected();
				onOpenChange(false);
				return;
			}

			setStep(useDevice ? "device" : "oauth");
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-[460px]">
				<DialogHeader>
					<DialogTitle>{existing ? `Reconnect ${connector.name}` : `Connect ${connector.name}`}</DialogTitle>
					<DialogDescription>
						{existing
							? `Update credentials for ${existing.uid}. Secrets stay on ${targetHost}.`
							: `${connector.description} Credentials are stored locally on ${targetHost}.`}
					</DialogDescription>
				</DialogHeader>

				{step === "configure" && (
					<div className="flex flex-col gap-4 py-1">
						{!existing && methods.length > 1 && (
							<div className="flex flex-col gap-1.5">
								<label className="text-xs font-medium text-ink-muted">Authentication method</label>
								<div className="grid grid-cols-2 gap-2">
									{methods.map((method) => (
										<button
											key={method}
											type="button"
											onClick={() => handleSelectAuth(method)}
											className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-ui font-medium transition-colors ${
												authType === method
													? "border-ink/40 bg-selection-current text-ink"
													: "border-edge bg-frame-top text-ink-muted hover:text-ink"
											}`}
										>
											{method === "oauth" ? (
												<ShieldCheckIcon size={15} aria-hidden />
											) : (
												<KeyIcon size={15} aria-hidden />
											)}
											<span>{method === "oauth" ? "OAuth" : "API Key"}</span>
										</button>
									))}
								</div>
							</div>
						)}

						{!existing && (
							<div className="flex flex-col gap-1.5">
								<label htmlFor="connector-slug" className="text-xs font-medium text-ink-muted">
									Connection name
								</label>
								<Input
									id="connector-slug"
									value={slug}
									onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
									placeholder="default"
									autoComplete="off"
									spellCheck={false}
								/>
								<p className="font-mono text-[11px] text-ink-muted">
									{connector.id}/{slug.trim() || "default"}
								</p>
							</div>
						)}

						{!existing && authType === "oauth" && (
							<div className="flex flex-col gap-1.5">
								<label className="text-xs font-medium text-ink-muted">Credential scope</label>
								<div className="grid grid-cols-2 gap-2">
									{(["personal", "shared"] as const).map((mode) => (
										<button
											key={mode}
											type="button"
											onClick={() => setOwnership(mode)}
											className={`flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors ${
												ownership === mode
													? "border-ink/40 bg-selection-current text-ink"
													: "border-edge bg-frame-top text-ink-muted hover:text-ink"
											}`}
										>
											<span className="text-ui font-medium">
												{mode === "personal" ? "Personal" : "Shared"}
											</span>
											<span className="text-[11px] text-ink-muted">
												{mode === "personal" ? "Each member signs in" : "Shared with workspace"}
											</span>
										</button>
									))}
								</div>
							</div>
						)}

						{authType === "oauth" && supportsBothGrants && (
							<div className="flex items-center justify-between rounded-lg border border-edge/70 px-3 py-2">
								<div className="flex flex-col">
									<span className="text-xs font-medium">Sign-in flow</span>
									<span className="text-[11px] text-ink-muted">
										{useDevice ? "One-time device code (no local port)" : "Browser redirect"}
									</span>
								</div>
								<Button type="button" variant="ghost" size="sm" onClick={() => setUseDevice((v) => !v)}>
									Switch to {useDevice ? "Browser" : "Device Code"}
								</Button>
							</div>
						)}

						{authFields?.map((field) => (
							<div key={field.key} className="flex flex-col gap-1.5">
								<label htmlFor={`field-${field.key}`} className="text-xs font-medium text-ink-muted">
									{field.label}
									{!field.required && <span className="font-normal"> (optional)</span>}
								</label>
								<Input
									id={`field-${field.key}`}
									value={fields[field.key] ?? ""}
									onChange={(e) => setFields((prev) => ({ ...prev, [field.key]: e.target.value }))}
									placeholder={field.placeholder}
									autoComplete="off"
									spellCheck={false}
								/>
							</div>
						))}

						{authType === "apikey" && (
							<div className="flex flex-col gap-1.5">
								<div className="flex items-center justify-between">
									<label htmlFor="connector-apikey" className="text-xs font-medium text-ink-muted">
										API Key
									</label>
									{connector.auth.apikey?.keyUrl && (
										<a
											href={connector.auth.apikey.keyUrl}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex items-center gap-1 text-xs text-ink-muted hover:text-ink"
										>
											<span>Get API key</span>
											<ArrowSquareOutIcon size={12} aria-hidden />
										</a>
									)}
								</div>
								<Input
									id="connector-apikey"
									type="password"
									value={apiKey}
									onChange={(e) => setApiKey(e.target.value)}
									placeholder={connector.auth.apikey?.placeholder ?? "Paste API key…"}
									autoComplete="off"
									spellCheck={false}
									onKeyDown={(e) => {
										if (e.key === "Enter" && !submitting) void handleSubmitConfigure();
									}}
								/>
							</div>
						)}

						{error && <p className="text-xs text-destructive">{error}</p>}

						<DialogFooter>
							<Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
								Cancel
							</Button>
							<Button type="button" disabled={submitting} onClick={() => void handleSubmitConfigure()}>
								{submitting
									? "Connecting…"
									: authType === "apikey"
										? "Save API Key"
										: useDevice
											? "Get Device Code"
											: "Continue with OAuth"}
							</Button>
						</DialogFooter>
					</div>
				)}

				{step === "oauth" && activeConn !== undefined && (
					<OAuthBrowserStep
						connection={activeConn}
						machineId={machineId}
						isCodex={connector.auth.oauth?.handler === "openai-codex"}
						onDone={() => {
							onConnected();
							onOpenChange(false);
						}}
						onCancel={() => onOpenChange(false)}
					/>
				)}

				{step === "device" && activeConn !== undefined && (
					<OAuthDeviceStep
						connection={activeConn}
						machineId={machineId}
						enterpriseUrl={fields["enterpriseUrl"]?.trim() || undefined}
						onDone={() => {
							onConnected();
							onOpenChange(false);
						}}
						onCancel={() => onOpenChange(false)}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}

function OAuthBrowserStep({
	connection,
	machineId,
	isCodex,
	onDone,
	onCancel,
}: {
	readonly connection: ConnectionSummary;
	readonly machineId?: string | undefined;
	readonly isCodex: boolean;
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
		<div className="flex flex-col gap-4 py-1">
			{event === undefined && streamError === null && (
				<p className="text-ui text-ink-muted">Starting OAuth authorization flow…</p>
			)}

			{event?._tag === "Authorize" && (
				<>
					<div className="flex flex-col gap-2 rounded-lg border border-edge bg-frame-top p-3">
						<p className="text-ui font-medium">Complete sign-in in your browser</p>
						<p className="text-xs text-ink-muted">
							Waiting for callback on <span className="font-mono">{event.redirectUrl}</span>.
						</p>
						<div className="flex items-center gap-2 pt-1">
							<Button type="button" size="sm" onClick={() => openExternal(event.authorizeUrl)}>
								<span>Open browser</span>
								<ArrowSquareOutIcon size={14} aria-hidden />
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => void handleCopy(event.authorizeUrl)}
							>
								{copied ? <CheckIcon size={14} aria-hidden /> : <CopyIcon size={14} aria-hidden />}
								<span>{copied ? "Copied" : "Copy link"}</span>
							</Button>
						</div>
					</div>

					<div className="flex flex-col gap-1.5">
						<label htmlFor="oauth-manual-code" className="text-xs text-ink-muted">
							Browser didn’t redirect back? Paste the redirected URL or code:
						</label>
						<div className="flex gap-2">
							<Input
								id="oauth-manual-code"
								value={manualInput}
								onChange={(e) => setManualInput(e.target.value)}
								placeholder="http://127.0.0.1:.../oauth/callback?code=..."
								autoComplete="off"
								spellCheck={false}
							/>
							<Button
								type="button"
								variant="outline"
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

			<DialogFooter>
				<Button type="button" variant="ghost" onClick={onCancel}>
					Cancel
				</Button>
			</DialogFooter>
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
		<div className="flex flex-col gap-4 py-1">
			{device === null && error === null && <p className="text-ui text-ink-muted">Requesting device code…</p>}

			{device !== null && (
				<div className="flex flex-col gap-3 rounded-lg border border-edge bg-frame-top p-4">
					<p className="text-xs text-ink-muted">Enter this code after opening the verification page:</p>
					<div className="flex items-center justify-between gap-3">
						<code className="text-xl font-semibold tracking-widest select-all">{device.userCode}</code>
						<Button type="button" variant="outline" size="sm" onClick={() => void copyCode()}>
							{copied ? <CheckIcon size={14} aria-hidden /> : <CopyIcon size={14} aria-hidden />}
							<span>{copied ? "Copied" : "Copy code"}</span>
						</Button>
					</div>
					<div className="flex items-center justify-between gap-2 pt-1">
						<Button type="button" size="sm" onClick={() => openExternal(device.verificationUri)}>
							<span>Open verification page</span>
							<ArrowSquareOutIcon size={14} aria-hidden />
						</Button>
						<span className="text-xs text-ink-muted">Waiting for approval…</span>
					</div>
				</div>
			)}

			{error && <p className="text-xs text-destructive">{error}</p>}

			<DialogFooter>
				<Button type="button" variant="ghost" onClick={onCancel}>
					Cancel
				</Button>
			</DialogFooter>
		</div>
	);
}
