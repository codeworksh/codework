const prefix = "codework://files/";

/** A space's files view: `codework://files/<machine id>/<space id>[?path=<encoded>]`. */
export function filesAddress(machineId: string, spaceId: string, path?: string): string {
	const base = `${prefix}${machineId}/${spaceId}`;
	return path === undefined || path === "" ? base : `${base}?path=${encodeURIComponent(path)}`;
}

export function filesRef(
	address: string | undefined,
): { readonly machineId: string; readonly spaceId: string; readonly path?: string } | undefined {
	if (!address?.startsWith(prefix)) return undefined;
	const raw = address.slice(prefix.length);
	const q = raw.indexOf("?");
	const body = q < 0 ? raw : raw.slice(0, q);
	const [machineId, spaceId, ...rest] = body.split("/");
	if (machineId === undefined || machineId === "" || spaceId === undefined || spaceId === "" || rest.length > 0)
		return undefined;
	const path = q < 0 ? undefined : (new URLSearchParams(raw.slice(q + 1)).get("path") ?? undefined);
	return path === undefined || path === "" ? { machineId, spaceId } : { machineId, spaceId, path };
}
