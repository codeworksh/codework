/* @effect-diagnostics nodeBuiltinImport:off -- loads the optional native Iroh binding lazily. */
/* oxlint-disable effecttsgo/process-env -- SEA unpacks native addons into CODEWORK_PACKAGES before Effect boots. */
import type { Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode } from "@number0/iroh";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Optional native dependency (no build for Intel Macs). Loaded lazily via createRequire so
// platforms without a prebuilt binary degrade cleanly to WebSocket-only serving.
export interface Binding {
	readonly Endpoint: typeof Endpoint;
	readonly EndpointAddr: typeof EndpointAddr;
	readonly EndpointId: typeof EndpointId;
	readonly RelayMap: typeof RelayMap;
	readonly RelayMode: typeof RelayMode;
}

const name = "@number0/iroh";

export default (): Promise<Binding | undefined> => {
	const packages = process.env["CODEWORK_PACKAGES"];
	if (packages !== undefined && packages !== "") {
		try {
			return Promise.resolve(createRequire(pathToFileURL(path.join(packages, "package.json")))(name) as Binding);
		} catch {
			// Fall back to resolving from beside this module.
		}
	}
	try {
		return Promise.resolve(createRequire(import.meta.url)(name) as Binding);
	} catch {
		return Promise.resolve(undefined);
	}
};
