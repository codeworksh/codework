/* @effect-diagnostics nodeBuiltinImport:off -- loads the optional native Iroh binding lazily. */
import type { Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode } from "@number0/iroh";
import { createRequire } from "node:module";

// Optional native dependency (no build for Intel Macs). Loaded lazily via createRequire so
// platforms without a prebuilt binary degrade cleanly to direct WebSocket routes only.
export interface Binding {
	readonly Endpoint: typeof Endpoint;
	readonly EndpointAddr: typeof EndpointAddr;
	readonly EndpointId: typeof EndpointId;
	readonly RelayMap: typeof RelayMap;
	readonly RelayMode: typeof RelayMode;
}

const name = "@number0/iroh";

export default async (): Promise<Binding | undefined> => {
	try {
		return createRequire(import.meta.url)(name) as Binding;
	} catch {
		return undefined;
	}
};
