const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const arrayIndexPattern = /^(?:0|[1-9]\d*)$/;

/**
 * The subschema a local `$ref` (`#`, `#/$defs/Item`) names in `root`, or `undefined` for remote
 * references and references that name nothing. Pointer segments are URI-decoded and JSON Pointer
 * unescaped (`~1` is `/`, `~0` is `~`).
 */
export const resolveSchemaRef = (ref: string, root: unknown): Record<string, unknown> | undefined => {
	if (ref === "#") return isObject(root) ? root : undefined;
	if (!ref.startsWith("#/")) return undefined;
	let current: unknown = root;
	for (const segment of ref.slice(2).split("/")) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			// Schemas come from tools and MCP servers: a malformed escape names nothing instead of failing the caller.
			return undefined;
		}
		const key = decoded.replaceAll("~1", "/").replaceAll("~0", "~");
		if (Array.isArray(current)) {
			if (!arrayIndexPattern.test(key)) return undefined;
			const index = Number(key);
			if (index >= current.length) return undefined;
			current = current[index];
		} else if (isObject(current) && Object.hasOwn(current, key)) {
			current = current[key];
		} else {
			return undefined;
		}
	}
	return isObject(current) ? current : undefined;
};
