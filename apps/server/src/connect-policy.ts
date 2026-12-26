import { type AccessMode, LOCAL_SERVER, type UiMcpBridgeState } from "@codeworksh/contract";

export interface DesktopConnectConfig {
	readonly enabled: boolean;
	readonly httpEnabled: boolean;
	readonly machines: Readonly<Record<string, boolean>>;
}

export const DEFAULT_CONNECT_CONFIG: DesktopConnectConfig = {
	enabled: true,
	httpEnabled: false,
	machines: {},
};

export interface ConnectMachineRow {
	readonly id: string;
	readonly name: string;
	readonly kind: "local" | "remote";
	readonly accessMode?: AccessMode | undefined;
	readonly device?: string | null | undefined;
	readonly online?: boolean | undefined;
}

export interface BridgeRuntimeState {
	readonly state: Exclude<UiMcpBridgeState, "off">;
	readonly error?: string | undefined;
}

/**
 * Only local, paired (still carrying a device grant), and owner machines may attach a reverse MCP bridge.
 * Workspace `member` rows (read-only `actor` principals) are never eligible.
 */
export const isMachineEligible = (row: ConnectMachineRow): boolean => {
	if (row.kind === "local") return true;
	if (row.accessMode === "owner") return true;
	if (row.accessMode === "paired") return row.device !== null && row.device !== undefined;
	return false;
};

/**
 * Whether a machine's reverse MCP bridge is opted in (ignoring master switch).
 * `This Machine` defaults ON when Desktop Control is enabled; every remote machine defaults OFF.
 */
export const isMachineOptedIn = (config: DesktopConnectConfig, machineId: string): boolean => {
	const explicit = config.machines[machineId];
	if (explicit !== undefined) return explicit;
	return machineId === LOCAL_SERVER;
};

/** Whether a machine's reverse MCP bridge should actively attach right now. */
export const shouldAttachBridge = (config: DesktopConnectConfig, row: ConnectMachineRow): boolean =>
	config.enabled && isMachineEligible(row) && isMachineOptedIn(config, row.id);

/** Whether the optional loopback HTTP server for external local clients should run. */
export const shouldRunHttp = (config: DesktopConnectConfig): boolean => config.enabled && config.httpEnabled;

/**
 * Removes stored per-machine toggles for machines that were removed, unpaired, or downgraded to `member`.
 * Keeps `LOCAL_SERVER` intact.
 */
export const pruneConfig = (
	config: DesktopConnectConfig,
	rows: ReadonlyArray<ConnectMachineRow>,
): { readonly config: DesktopConnectConfig; readonly changed: boolean } => {
	const eligibleIds = new Set<string>([LOCAL_SERVER]);
	for (const row of rows) {
		if (isMachineEligible(row)) eligibleIds.add(row.id);
	}
	let changed = false;
	const nextMachines: Record<string, boolean> = {};
	for (const [id, value] of Object.entries(config.machines)) {
		if (!eligibleIds.has(id)) {
			changed = true;
			continue;
		}
		nextMachines[id] = value;
	}
	if (!changed) return { config, changed: false };
	return {
		config: {
			enabled: config.enabled,
			httpEnabled: config.httpEnabled,
			machines: nextMachines,
		},
		changed: true,
	};
};

/** Updates a single machine toggle, refusing ineligible (`member` or unpaired) machines. */
export const setMachineToggle = (
	config: DesktopConnectConfig,
	rows: ReadonlyArray<ConnectMachineRow>,
	machineId: string,
	enabled: boolean,
): DesktopConnectConfig => {
	const row = rows.find((item) => item.id === machineId);
	if (row === undefined || !isMachineEligible(row)) return config;
	return {
		...config,
		machines: {
			...config.machines,
			[machineId]: enabled,
		},
	};
};

/** Computes the live UI badge state for a single machine row. */
export const computeMachineBridgeState = (
	config: DesktopConnectConfig,
	row: ConnectMachineRow,
	runtime: BridgeRuntimeState | undefined,
): { readonly state: UiMcpBridgeState; readonly error?: string | undefined } => {
	if (row.kind === "remote" && row.accessMode === "member") {
		return { state: "not_allowed", error: "Workspace member machines are read-only." };
	}
	if (!isMachineEligible(row)) {
		return { state: "offline", error: "Machine is not paired." };
	}
	if (!config.enabled || !isMachineOptedIn(config, row.id)) {
		return { state: "off" };
	}
	if (runtime !== undefined) return runtime;
	return { state: "offline" };
};

export interface PinViolation {
	readonly ok: false;
	readonly why: "unsupported";
	readonly detail: string;
}

/**
 * Enforces strict machine pinning when a JSON-RPC call arrived from a bound machine bridge.
 * Unbound local HTTP callers (`callerMachineId === undefined`) are unconstrained.
 */
export const checkMachinePin = (
	callerMachineId: string | undefined,
	targetMachineId: string | undefined,
	action: string,
): PinViolation | null => {
	if (callerMachineId === undefined) return null;
	if (targetMachineId === undefined) return null;
	if (targetMachineId !== callerMachineId) {
		return {
			ok: false,
			why: "unsupported",
			detail: `Cross-machine ${action} is not permitted from machine '${callerMachineId}'.`,
		};
	}
	return null;
};

/** Extracts any sessionId or machineId referenced by a canonical `codework://` URI for pinning checks. */
export const extractUriPinTarget = (
	address: string,
): { readonly sessionId?: string | undefined; readonly machineId?: string | undefined } => {
	const [base = address, queryString = ""] = address.split("?");
	const params = new URLSearchParams(queryString);
	let sessionId = params.get("sessionId") ?? undefined;
	const machineId = params.get("machineId") ?? undefined;
	if (sessionId === undefined) {
		for (const prefix of ["codework://session/", "codework://changes/"]) {
			if (base.startsWith(prefix)) {
				const first = base.slice(prefix.length).split("/")[0]?.trim();
				if (first !== undefined && first !== "") {
					sessionId = first;
					break;
				}
			}
		}
	}
	return {
		...(sessionId === undefined ? {} : { sessionId }),
		...(machineId === undefined ? {} : { machineId }),
	};
};

export const decodeConnectConfig = (raw: unknown): DesktopConnectConfig => {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return DEFAULT_CONNECT_CONFIG;
	const record = raw as Record<string, unknown>;
	const enabled = typeof record.enabled === "boolean" ? record.enabled : DEFAULT_CONNECT_CONFIG.enabled;
	const httpEnabled =
		typeof record.httpEnabled === "boolean" ? record.httpEnabled : DEFAULT_CONNECT_CONFIG.httpEnabled;
	const machines: Record<string, boolean> = {};
	if (typeof record.machines === "object" && record.machines !== null && !Array.isArray(record.machines)) {
		for (const [key, val] of Object.entries(record.machines as Record<string, unknown>)) {
			if (typeof val === "boolean") machines[key] = val;
		}
	}
	return { enabled, httpEnabled, machines };
};
