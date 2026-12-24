import type { FilesReadOutput } from "@codeworksh/contract";
import { useCallback, useEffect, useState } from "react";

import type { FilesCallOutcome, FilesClient } from "./data";

const imageTypes = new Map([
	["png", "image/png"],
	["jpg", "image/jpeg"],
	["jpeg", "image/jpeg"],
	["gif", "image/gif"],
	["webp", "image/webp"],
	["avif", "image/avif"],
	["ico", "image/x-icon"],
	["svg", "image/svg+xml"],
]);

function imageMime(path: string, mime?: string) {
	const type = mime?.split(";", 1)[0]?.trim().toLowerCase();
	if (type === "image/vnd.microsoft.icon") return "image/x-icon";
	if (type && [...imageTypes.values()].includes(type)) return type;
	return imageTypes.get(/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "");
}

async function readFile(client: FilesClient, path: string) {
	let mime = imageMime(path);
	if (!mime) {
		const result = await client.read(path, { encoding: "auto" });
		if (!result.ok) return result;
		mime = imageMime(path, result.data.mime);
		if (!mime) return result;
	}
	// Auto reads only probe binaries; request the actual bytes even for MIME-only matches.
	const result = await client.read(path, { encoding: "base64", maxBytes: 4_194_304 });
	if (!result.ok) return result;
	return {
		ok: true,
		data: { ...result.data, mime, content: result.data.truncated ? "" : result.data.content },
	} as const;
}

type CachedFile = {
	readonly revision: number;
	readonly result: FilesCallOutcome<FilesReadOutput>;
};

/** Keep bodies only for mounted, open tabs. Revalidate inactive tabs lazily rather than fan out reads over SSH. */
export function useOpenFile(
	client: FilesClient,
	tabs: readonly string[],
	path: string | null,
	onDirectory: (path: string) => void,
) {
	const [cache, setCache] = useState(() => new Map<string, CachedFile>());
	const [revision, setRevision] = useState(0);
	const invalidate = useCallback(() => setRevision((value) => value + 1), []);
	const cached = path === null ? undefined : cache.get(path);

	useEffect(() => {
		setCache((current) => {
			const open = new Set(tabs);
			const remaining = new Map([...current].filter(([key]) => open.has(key)));
			return remaining.size === current.size ? current : remaining;
		});
	}, [tabs]);

	useEffect(() => {
		if (path === null || cached?.revision === revision) return;
		let cancelled = false;
		void readFile(client, path).then((result) => {
			if (cancelled) return;
			if (!result.ok && result.code === "is_directory") {
				onDirectory(path);
				return;
			}
			const previous = cached?.result;
			const detached = !result.ok && result.reason === "detached";
			setCache((current) =>
				new Map(current).set(path, {
					revision,
					result: detached && previous?.ok ? previous : result,
				}),
			);
		});
		return () => {
			cancelled = true;
		};
	}, [client, path, revision, cached, onDirectory]);

	return { result: cached?.result, invalidate, loading: path !== null && cached?.revision !== revision };
}
