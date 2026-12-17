import { Badge, MiddleTruncate, Spinner } from "@codeworksh/ui";
import { useBus, useMountedSession, useViewMeta } from "@codeworksh/widget/view";
import { useAtomValue } from "@effect/atom-react";
import { Option, Schema } from "effect";
import { Box, EyeOff, Folder } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Markdown } from "./markdown";
import { inspectedSkillAtom } from "./menu";
import { CopyButton } from "./message";
import { Json, threadKey, topics } from "./schema";

const encodeSkillRequest = Schema.encodeSync(Json.SkillRequest);
const decodeSkillSnapshot = Schema.decodeUnknownOption(Json.SkillSnapshot);

interface ParsedSkillContent {
	readonly body: string;
	readonly directory?: string;
	readonly files: ReadonlyArray<string>;
}

/** Strips the outer `<skill_content>` wrapper and splits off trailing directory/file metadata. */
function parseSkillContent(raw: string): ParsedSkillContent {
	let inner = raw.trim();
	const open = /^<skill_content\b[^>]*>\n?/.exec(inner);
	if (open !== null) inner = inner.slice(open[0].length);
	if (inner.endsWith("</skill_content>")) inner = inner.slice(0, -"</skill_content>".length).trimEnd();

	const marker = "\n\nSkill directory: ";
	const idx = inner.lastIndexOf(marker);
	if (idx === -1) return { body: inner, files: [] };

	const body = inner.slice(0, idx).trimEnd();
	const metaLines = inner.slice(idx + marker.length).split("\n");
	const directory = metaLines[0]?.trim();
	const files: string[] = [];
	const listHeader = metaLines.indexOf("Files in this skill directory:");
	if (listHeader !== -1) {
		for (let i = listHeader + 1; i < metaLines.length; i++) {
			const line = metaLines[i] ?? "";
			if (line.startsWith("- ")) files.push(line.slice(2));
		}
	}
	return { body, ...(directory ? { directory } : {}), files };
}

type LoadState =
	| { readonly status: "idle" }
	| { readonly status: "loading" }
	| { readonly status: "loaded"; readonly text: string; readonly createdAt?: number }
	| { readonly status: "missing" }
	| { readonly status: "error"; readonly message: string };

function formatStamp(epochMs: number): string {
	return new Date(epochMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Right-panel inspector for the materialized instructions snapshot of a skill attached to a message. */
export function SkillView() {
	const bus = useBus();
	const mounted = useMountedSession();
	const key =
		mounted === undefined
			? ""
			: threadKey({
					sessionId: mounted.sessionId,
					...(mounted.threadId === undefined ? {} : { threadId: mounted.threadId }),
				});
	const selected = useAtomValue(inspectedSkillAtom(key));
	useViewMeta({ title: selected?.name ?? "Skill" });

	const [state, setState] = useState<LoadState>({ status: "idle" });

	useEffect(() => {
		if (selected === undefined) {
			setState({ status: "idle" });
			return;
		}
		let active = true;
		setState({ status: "loading" });
		void bus
			.request({
				topic: topics.skill,
				payload: encodeSkillRequest({
					sessionId: selected.sessionId,
					...(selected.threadId === undefined ? {} : { threadId: selected.threadId }),
					entryId: selected.entryId,
					name: selected.name,
				}),
			})
			.then((reply) => {
				if (!active) return;
				const decoded = Option.getOrUndefined(decodeSkillSnapshot(reply.payload));
				if (decoded?._tag === "Found") {
					setState({
						status: "loaded",
						text: decoded.text,
						...(decoded.createdAt === undefined ? {} : { createdAt: decoded.createdAt }),
					});
				} else if (decoded?._tag === "Missing") {
					setState({ status: "missing" });
				} else {
					setState({ status: "error", message: decoded?.message ?? "Could not load skill instructions." });
				}
			})
			.catch(() => {
				if (active) setState({ status: "error", message: "The CodeWork server is not reachable." });
			});
		return () => {
			active = false;
		};
	}, [bus, selected?.sessionId, selected?.threadId, selected?.entryId, selected?.name]);

	const parsed = useMemo(() => (state.status === "loaded" ? parseSkillContent(state.text) : undefined), [state]);

	if (selected === undefined) {
		return (
			<div className="flex h-full items-center justify-center px-6 text-center text-xs text-ink-muted">
				Select a skill badge in a message to inspect its instructions.
			</div>
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-col bg-frame">
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge px-3.5 py-2.5">
				<div className="flex min-w-0 items-center gap-2">
					<Box className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
					<MiddleTruncate value={selected.name} className="min-w-0 text-xs font-semibold text-ink" />
					{selected.hidden && (
						<Badge variant="secondary" size="sm" className="shrink-0">
							<EyeOff className="size-2.5" aria-hidden />
							Manual
						</Badge>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					{state.status === "loaded" && (
						<>
							<span className="text-2xs text-ink-muted tabular-nums">
								{state.createdAt === undefined ? "Snapshot" : `Snapshot · ${formatStamp(state.createdAt)}`}
							</span>
							<CopyButton text={parsed?.body ?? state.text} label="Copy instructions" />
						</>
					)}
				</div>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
				{state.status === "loading" && (
					<div className="flex items-center gap-2 py-8 text-xs text-ink-muted">
						<Spinner className="size-3.5" />
						<span>Loading instructions…</span>
					</div>
				)}
				{state.status === "missing" && (
					<p className="py-8 text-xs text-ink-muted">
						No stored instructions snapshot was found for this message.
					</p>
				)}
				{state.status === "error" && <p className="py-8 text-xs text-destructive">{state.message}</p>}
				{parsed !== undefined && (
					<>
						<div className="min-w-0 text-sm leading-relaxed wrap-anywhere">
							<Markdown text={parsed.body} streaming={false} />
						</div>
						{parsed.directory !== undefined && (
							<div className="mt-5 border-t border-edge pt-3 text-xs text-ink-muted">
								<div className="flex min-w-0 items-center gap-1.5">
									<Folder className="size-3 shrink-0" aria-hidden />
									<MiddleTruncate value={parsed.directory} className="min-w-0 font-mono text-2xs" />
								</div>
								{parsed.files.length > 0 && (
									<ul className="mt-2 space-y-0.5 pl-4.5 font-mono text-2xs text-ink-muted">
										{parsed.files.map((file) => (
											<li key={file} className="truncate">
												{file}
											</li>
										))}
									</ul>
								)}
							</div>
						)}
					</>
				)}
			</div>
		</div>
	);
}
