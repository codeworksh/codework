// Same vocabulary as packages/harness/src/util/slug.ts, shortened to two-word slugs for Connection names.
const PREFIXES = [
	"binary",
	"protocol",
	"astromech",
	"thermal",
	"ionic",
	"encrypted",
	"holonet",
	"hyperspace",
	"magnetic",
	"logic",
	"plasma",
	"vector",
	"optical",
	"quantum",
	"mechanical",
	"servo",
	"fusion",
	"flux",
	"synchro",
	"static",
] as const;

const HARDWARE = [
	"core",
	"unit",
	"node",
	"array",
	"link",
	"processor",
	"module",
	"uplink",
	"interface",
	"splicer",
	"matrix",
	"buffer",
	"relay",
	"circuit",
	"sensor",
	"driver",
	"bridge",
	"manifold",
	"oscillator",
	"terminal",
] as const;

const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(Math.random() * items.length)] as T;

/** Converts a user-entered Connection Name into a valid ConnectionSlug. */
export function slugifyConnectionName(name: string): string {
	return name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 64)
		.replace(/-+$/, "");
}

/** Converts a kebab-case slug into a readable Title Case label (e.g. `quantum-relay` -> `Quantum Relay`). */
export function labelFromSlug(slug: string): string {
	return slug
		.split("-")
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

/** Generates a random two-word slug not in `taken`. */
export function randomConnectionSlug(taken?: ReadonlySet<string>): string {
	for (let attempt = 0; attempt < 40; attempt++) {
		const candidate = `${pick(PREFIXES)}-${pick(HARDWARE)}`;
		if (taken === undefined || !taken.has(candidate)) return candidate;
	}
	const suffix = Math.random().toString(36).slice(2, 6);
	return `${pick(PREFIXES)}-${pick(HARDWARE)}-${suffix}`;
}

/** Picks `"default"` when unused, otherwise a fresh random slug. */
export function initialConnectionName(taken?: ReadonlySet<string>): string {
	if (taken === undefined || !taken.has("default")) return "Default";
	return labelFromSlug(randomConnectionSlug(taken));
}
