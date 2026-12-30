// Sections are passed by value, never by name string, so a typo fails to compile instead of
// quietly opening a new section.

/** `text`: entries verbatim, blank-line separated. `list`: deduplicated `- ` bullets. */
export type Format = "text" | "list";

export interface Section<Name extends string = string> {
	readonly name: Name;
	readonly format: Format;
	/** Default true: wrap rendered entries in `<name>\n...\n</name>`. When false, any non-empty key is allowed. */
	readonly tag?: boolean;
}

export const Rules: Section<"rules"> = Object.freeze({ name: "rules", format: "list" });
export const Addendum: Section<"addendum"> = Object.freeze({ name: "addendum", format: "text" });
export const ProjectContext: Section<"project_context"> = Object.freeze({ name: "project_context", format: "text" });
export const Skills: Section<"skills"> = Object.freeze({ name: "skills", format: "text" });

/** Rendered in this order, before custom sections. */
export const builtins: ReadonlyArray<Section> = Object.freeze([Rules, Addendum, ProjectContext, Skills]);

/** Rendered by the harness, never by a plugin. */
export const reserved: ReadonlySet<string> = new Set(["tools", "model", "cwd", "mcpservers", "foundation"]);

const pattern = /^[a-z][a-z0-9_-]*$/;

const forbiddenKeys: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const formats: ReadonlySet<unknown> = new Set<Format>(["text", "list"]);

/** Runtime check: a JavaScript plugin can pass anything. */
export const isFormat = (format: unknown): format is Format => formats.has(format);

export const invalid = (name: unknown, tagged = true): string | undefined => {
	if (typeof name !== "string" || name.trim().length === 0)
		return `prompt section name must be a non-empty string: ${JSON.stringify(name)}`;
	if (tagged && !pattern.test(name))
		return `prompt section name must be lowercase letters, digits, "_" or "-": ${JSON.stringify(name)}`;
	if (forbiddenKeys.has(name)) return `prompt section name is forbidden: ${name}`;
	if (reserved.has(name)) return `prompt section name is reserved: ${name}`;
	return undefined;
};

/** A custom section. Throws on a name that is malformed, reserved, or built in. */
export const define = <const Name extends string>(
	name: Name,
	options?: { readonly format?: Format; readonly tag?: boolean },
): Section<Name> => {
	const tag = options?.tag ?? true;
	if (typeof tag !== "boolean") throw new Error(`prompt section tag must be a boolean: ${JSON.stringify(tag)}`);
	const reason =
		invalid(name, tag) ??
		(builtins.some((section) => section.name === name) ? `prompt section name is built in: ${name}` : undefined);
	if (reason !== undefined) throw new Error(reason);
	const format = options?.format ?? "text";
	if (!isFormat(format)) throw new Error(`prompt section format must be "text" or "list": ${JSON.stringify(format)}`);
	return Object.freeze(tag ? { name, format } : { name, format, tag: false });
};
