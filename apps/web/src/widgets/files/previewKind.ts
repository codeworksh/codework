export type PreviewKind =
	| "image"
	| "pdf"
	| "audio"
	| "video"
	| "font"
	| "archive"
	| "sqlite"
	| "office"
	| "markdown"
	| "delimited"
	| "mermaid"
	| "html"
	| "notebook"
	| "rtf"
	| "text";

export type OfficeSubkind = "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" | "epub";

const IMAGE_MIMES = new Map([
	["png", "image/png"],
	["jpg", "image/jpeg"],
	["jpeg", "image/jpeg"],
	["gif", "image/gif"],
	["webp", "image/webp"],
	["avif", "image/avif"],
	["ico", "image/x-icon"],
	["svg", "image/svg+xml"],
]);

const AUDIO_MIMES = new Map([
	["mp3", "audio/mpeg"],
	["wav", "audio/wav"],
	["ogg", "audio/ogg"],
	["oga", "audio/ogg"],
	["m4a", "audio/mp4"],
	["aac", "audio/aac"],
	["flac", "audio/flac"],
	["opus", "audio/opus"],
	["weba", "audio/webm"],
]);

const VIDEO_MIMES = new Map([
	["mp4", "video/mp4"],
	["m4v", "video/mp4"],
	["webm", "video/webm"],
	["ogv", "video/ogg"],
	["mov", "video/quicktime"],
]);

const FONT_MIMES = new Map([
	["ttf", "font/ttf"],
	["otf", "font/otf"],
	["woff", "font/woff"],
	["woff2", "font/woff2"],
]);

const ARCHIVE_MIMES = new Map([
	["zip", "application/zip"],
	["jar", "application/java-archive"],
	["tar", "application/x-tar"],
	["gz", "application/gzip"],
	["tgz", "application/gzip"],
]);

const SQLITE_EXTS = new Set(["sqlite", "sqlite3", "db"]);

const OFFICE_EXTS = new Map<string, { readonly subkind: OfficeSubkind; readonly mime: string }>([
	["docx", { subkind: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }],
	["xlsx", { subkind: "xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }],
	["pptx", { subkind: "pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation" }],
	["odt", { subkind: "odt", mime: "application/vnd.oasis.opendocument.text" }],
	["ods", { subkind: "ods", mime: "application/vnd.oasis.opendocument.spreadsheet" }],
	["odp", { subkind: "odp", mime: "application/vnd.oasis.opendocument.presentation" }],
	["epub", { subkind: "epub", mime: "application/epub+zip" }],
]);

const MARKDOWN_EXTS = new Set(["md", "mdx", "markdown", "mdown", "mkd"]);
const DELIMITED_EXTS = new Set(["csv", "tsv"]);
const MERMAID_EXTS = new Set(["mmd", "mermaid"]);
const HTML_EXTS = new Set(["html", "htm"]);

export function extOf(path: string): string {
	return /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
}

export function officeSubkindOf(path: string): OfficeSubkind | null {
	return OFFICE_EXTS.get(extOf(path))?.subkind ?? null;
}

export interface PreviewDescriptor {
	readonly kind: PreviewKind;
	readonly mime: string;
	readonly binaryFetch: boolean;
}

/**
 * Classifies a file into its viewer kind and canonical MIME type.
 * Matches every previewable format supported in rich file explorers while keeping
 * unknown extensions cleanly routed to syntax-highlighted text (with binary fallback).
 */
export function classifyPreview(path: string, serverMime?: string): PreviewDescriptor {
	const ext = extOf(path);
	const cleanMime = serverMime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

	// Guard against OS MIME quirk where go.mod is tagged as audio/x-mod.
	if (/(?:^|\/)go\.mod$/i.test(path)) {
		return { kind: "text", mime: "text/plain", binaryFetch: false };
	}

	const imgMime =
		cleanMime === "image/vnd.microsoft.icon"
			? "image/x-icon"
			: [...IMAGE_MIMES.values()].includes(cleanMime)
				? cleanMime
				: IMAGE_MIMES.get(ext);
	if (imgMime !== undefined) return { kind: "image", mime: imgMime, binaryFetch: true };

	if (ext === "pdf" || cleanMime === "application/pdf") {
		return { kind: "pdf", mime: "application/pdf", binaryFetch: true };
	}

	const office = OFFICE_EXTS.get(ext);
	if (office !== undefined) return { kind: "office", mime: office.mime, binaryFetch: true };

	if (SQLITE_EXTS.has(ext) || cleanMime === "application/vnd.sqlite3" || cleanMime === "application/x-sqlite3") {
		return { kind: "sqlite", mime: "application/vnd.sqlite3", binaryFetch: true };
	}

	const archiveMime = ARCHIVE_MIMES.get(ext);
	if (archiveMime !== undefined) return { kind: "archive", mime: archiveMime, binaryFetch: true };

	const fontMime = FONT_MIMES.get(ext) ?? (cleanMime.startsWith("font/") ? cleanMime : undefined);
	if (fontMime !== undefined) return { kind: "font", mime: fontMime, binaryFetch: true };

	const audioMime = AUDIO_MIMES.get(ext) ?? (cleanMime.startsWith("audio/") ? cleanMime : undefined);
	if (audioMime !== undefined) return { kind: "audio", mime: audioMime, binaryFetch: true };

	const videoMime = VIDEO_MIMES.get(ext) ?? (cleanMime.startsWith("video/") ? cleanMime : undefined);
	if (videoMime !== undefined) return { kind: "video", mime: videoMime, binaryFetch: true };

	if (ext === "ipynb") return { kind: "notebook", mime: "application/x-ipynb+json", binaryFetch: false };
	if (ext === "rtf" || cleanMime === "application/rtf" || cleanMime === "text/rtf") {
		return { kind: "rtf", mime: "application/rtf", binaryFetch: false };
	}
	if (MARKDOWN_EXTS.has(ext) || cleanMime === "text/markdown" || cleanMime === "text/x-markdown") {
		return { kind: "markdown", mime: "text/markdown", binaryFetch: false };
	}
	if (DELIMITED_EXTS.has(ext) || cleanMime === "text/csv" || cleanMime === "text/tab-separated-values") {
		return { kind: "delimited", mime: ext === "tsv" ? "text/tab-separated-values" : "text/csv", binaryFetch: false };
	}
	if (MERMAID_EXTS.has(ext) || cleanMime === "text/vnd.mermaid") {
		return { kind: "mermaid", mime: "text/vnd.mermaid", binaryFetch: false };
	}
	if (HTML_EXTS.has(ext) || cleanMime === "text/html") {
		return { kind: "html", mime: "text/html", binaryFetch: false };
	}

	return { kind: "text", mime: cleanMime || "text/plain", binaryFetch: false };
}

/** Decodes a base64 string into an ArrayBuffer-backed Uint8Array cleanly. */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const raw = atob(base64);
	const buffer = new ArrayBuffer(raw.length);
	const bytes = new Uint8Array(buffer);
	for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
	return bytes;
}

/** Shared compact single-row choice button matching ImagePreview's exact chrome. */
export const previewChoiceButton =
	"relative h-10 shrink-0 touch-manipulation cursor-pointer rounded-md px-0.5 font-medium text-ink-muted hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-secondary aria-pressed:text-ink pointer-coarse:h-11 pointer-coarse:min-w-11";
