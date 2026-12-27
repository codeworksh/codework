import type { FilesFindOutput } from "@codeworksh/contract";
import { RegistryContext } from "@effect/atom-react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";

import { FileEntryGlyph } from "@/components/file-glyph";
import { cn } from "@/lib/utils";
import { createFilesClient } from "@/widgets/files/data";
import { relativeInside } from "@/widgets/files/navigation";
import { fileMentionLabel } from "./draft";

export type ComposerFileMatch = FilesFindOutput["matches"][number];

export const FILE_MENTION_DRAG_MIME = "application/x-codework-file-mention";

export interface DraggedFileMention {
	readonly path: string;
	readonly kind: "file" | "directory";
}

export function encodeFileMentionDragPayload(items: ReadonlyArray<DraggedFileMention>): string {
	return JSON.stringify(items);
}

export function decodeFileMentionDragPayload(raw: string): ReadonlyArray<DraggedFileMention> {
	if (raw === "") return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const out: DraggedFileMention[] = [];
		for (const item of parsed) {
			if (
				typeof item === "object" &&
				item !== null &&
				typeof (item as Record<string, unknown>).path === "string" &&
				((item as Record<string, unknown>).kind === "file" ||
					(item as Record<string, unknown>).kind === "directory")
			) {
				const path = ((item as Record<string, unknown>).path as string).trim();
				if (path !== "") {
					out.push({ path, kind: (item as Record<string, unknown>).kind as "file" | "directory" });
				}
			}
		}
		return out;
	} catch {
		return [];
	}
}

export function hasFileMentionDrag(dataTransfer: DataTransfer | null | undefined): boolean {
	if (dataTransfer == null) return false;
	return Array.from(dataTransfer.types).includes(FILE_MENTION_DRAG_MIME);
}

export interface ComposerFileTarget {
	readonly machineId: string;
	readonly spaceId: string;
	/** Optional working directory inside the space (`under` scope for `files.find`). */
	readonly directory?: string | undefined;
	/** Space root (`space.location`) used to compute `under` when `directory` is a subfolder. */
	readonly spaceRoot?: string | undefined;
}

export interface ComposerFileSearchState {
	readonly matches: ReadonlyArray<ComposerFileMatch>;
	readonly loading: boolean;
	readonly error: string | null;
	readonly partial: boolean;
}

const FIND_LIMIT = 50;
const SEARCH_DEBOUNCE_MS = 80;

const emptyMatches: ReadonlyArray<ComposerFileMatch> = [];

/** Splits a workspace-relative path into its display basename and parent directory path. */
export function splitRelativePath(relPath: string): { readonly base: string; readonly dir: string } {
	const cleaned = relPath.replace(/\/+$/, "");
	const slash = cleaned.lastIndexOf("/");
	if (slash < 0) return { base: cleaned || "/", dir: "" };
	return { base: cleaned.slice(slash + 1), dir: cleaned.slice(0, slash) };
}

/**
 * Lazy, debounced fuzzy search over a space's files daemon for the composer `@` menu.
 * Does nothing until `active` is true, fires immediately on initial `@` open, and keeps previous
 * matches visible while a refined query is in-flight so the menu doesn't flicker.
 */
export function useComposerFileSearch(
	target: ComposerFileTarget | undefined,
	active: boolean,
	query: string,
): ComposerFileSearchState {
	const registry = useContext(RegistryContext);
	const machineId = target?.machineId;
	const spaceId = target?.spaceId;
	const spaceRoot = target?.spaceRoot;
	const directory = target?.directory;
	const under = useMemo(() => {
		if (spaceRoot === undefined || directory === undefined) return undefined;
		const rel = relativeInside(spaceRoot, directory);
		return rel === null || rel === "" ? undefined : rel;
	}, [spaceRoot, directory]);

	const client = useMemo(
		() => (machineId !== undefined && spaceId !== undefined ? createFilesClient(registry, machineId, spaceId) : null),
		[registry, machineId, spaceId],
	);

	const [state, setState] = useState<ComposerFileSearchState>({
		matches: emptyMatches,
		loading: false,
		error: null,
		partial: false,
	});

	const seqRef = useRef(0);
	const prevTargetKeyRef = useRef<string | null>(null);
	const targetKey = machineId !== undefined && spaceId !== undefined ? `${machineId}/${spaceId}/${under ?? ""}` : null;

	useEffect(() => {
		if (!active || client === null) {
			seqRef.current += 1;
			if (!active) {
				setState((current) =>
					current.matches.length === 0 && !current.loading && current.error === null
						? current
						: { matches: emptyMatches, loading: false, error: null, partial: false },
				);
			}
			return;
		}

		const targetChanged = prevTargetKeyRef.current !== targetKey;
		prevTargetKeyRef.current = targetKey;
		const seq = ++seqRef.current;
		let cancelled = false;

		setState((current) => ({
			matches: targetChanged ? emptyMatches : current.matches,
			loading: true,
			error: null,
			partial: targetChanged ? false : current.partial,
		}));

		const delay = query === "" ? 0 : SEARCH_DEBOUNCE_MS;
		const timer = setTimeout(() => {
			void client
				.find(query, {
					...(under === undefined ? {} : { under }),
					limit: FIND_LIMIT,
				})
				.then((outcome) => {
					if (cancelled || seq !== seqRef.current) return;
					if (outcome.ok) {
						setState({
							matches: outcome.data.matches,
							loading: false,
							error: null,
							partial: outcome.data.partial,
						});
						return;
					}
					const sandboxStopped =
						outcome.reason === "detached" ||
						(outcome.reason === "unavailable" && /no files daemon is running/i.test(outcome.message));
					const message = sandboxStopped
						? "Sandbox is stopped. Open Files to wake it."
						: outcome.reason === "unavailable"
							? "Machine is unreachable."
							: outcome.message;
					setState({
						matches: emptyMatches,
						loading: false,
						error: message,
						partial: false,
					});
				});
		}, delay);

		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [active, client, query, targetKey, under]);

	return state;
}

const fileLinkClass =
	"group/chip inline-flex max-w-full items-center gap-[0.25em] rounded-sm align-baseline font-medium leading-[normal] text-info-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Subtle borderless inline file or folder link (`[icon] package.json`) shared between the Composer
 * editor and sent user message bubbles, mirroring `TerminalContextPopover`.
 */
export function FileMentionBadge({
	path,
	entryKind,
	label,
	onOpen,
	inEditor = false,
	className,
}: {
	readonly path: string;
	readonly entryKind: "file" | "directory";
	readonly label?: string | undefined;
	readonly onOpen?: ((path: string, kind: "file" | "directory") => void) | undefined;
	/** Preserve caret & stop click bubbling when embedded inside `TokenInput`. */
	readonly inEditor?: boolean;
	readonly className?: string;
}) {
	const displayLabel = label ?? fileMentionLabel(path);
	const body = (
		<>
			<FileEntryGlyph path={path} kind={entryKind} className="size-[1em] shrink-0 self-center text-ink-muted" />
			<span
				className={cn(
					"block min-w-0 self-baseline truncate",
					onOpen !== undefined &&
						"underline decoration-transparent decoration-1 underline-offset-[0.2em] transition-colors motion-reduce:transition-none group-hover/chip:decoration-current",
				)}
			>
				{displayLabel}
			</span>
		</>
	);

	if (onOpen === undefined) {
		return (
			<span title={path} className={cn(fileLinkClass, className)}>
				{body}
			</span>
		);
	}

	return (
		<button
			type="button"
			title={path}
			aria-label={`Open ${path}`}
			{...(inEditor ? { onMouseDown: (event) => event.preventDefault() } : {})}
			onClick={(event) => {
				if (inEditor) event.stopPropagation();
				onOpen(path, entryKind);
			}}
			className={cn(fileLinkClass, "cursor-pointer", className)}
		>
			{body}
		</button>
	);
}
