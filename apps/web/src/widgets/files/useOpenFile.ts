import type { FilesReadOutput } from "@codeworksh/contract";
import { useCallback, useEffect, useState } from "react";

import type { FilesCallOutcome, FilesClient } from "./data";
import { classifyPreview } from "./previewKind";

const MAX_BINARY_PREVIEW_BYTES = 4_194_304;

async function readFile(client: FilesClient, path: string): Promise<FilesCallOutcome<FilesReadOutput>> {
	const byPath = classifyPreview(path);
	if (byPath.binaryFetch) {
		const result = await client.read(path, { encoding: "base64", maxBytes: MAX_BINARY_PREVIEW_BYTES });
		if (!result.ok) return result;
		return {
			ok: true,
			data: {
				...result.data,
				mime: byPath.mime,
				content: result.data.truncated ? "" : result.data.content,
			},
		};
	}

	const result = await client.read(path, { encoding: "auto" });
	if (!result.ok) return result;

	const byMime = classifyPreview(path, result.data.mime);
	if (!byMime.binaryFetch) return result;

	// Auto reads only probe binaries; request actual bytes for MIME-detected binary previews.
	const binaryResult = await client.read(path, { encoding: "base64", maxBytes: MAX_BINARY_PREVIEW_BYTES });
	if (!binaryResult.ok) return binaryResult;
	return {
		ok: true,
		data: {
			...binaryResult.data,
			mime: byMime.mime,
			content: binaryResult.data.truncated ? "" : binaryResult.data.content,
		},
	};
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
