import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type { FilesClient } from "./data";
import {
	createDirectoryStore,
	type DirectoryStoreSnapshot,
	loadPersistedExpanded,
	savePersistedExpanded,
} from "./directory";
import { normalizePosix } from "./navigation";

export interface UseDirectoryEntriesOptions {
	readonly machineId: string;
	readonly spaceId: string;
	readonly rootPath: string;
	readonly client: FilesClient;
}

export interface UseDirectoryEntriesResult {
	readonly snapshot: DirectoryStoreSnapshot;
	readonly load: (dirKey: string, options?: { readonly force?: boolean }) => Promise<void>;
	readonly refreshLoaded: () => Promise<void>;
	readonly markWoken: () => void;
	readonly loadAncestorsOf: (absFilePath: string) => Promise<void>;
	readonly persistedExpanded: ReadonlyArray<string>;
	readonly saveExpanded: (expandedPaths: ReadonlyArray<string>) => void;
}

/**
 * React binding over the TLA-verified `createDirectoryStore`.
 * Keeps root jumps isolated (`rootEpoch`), restores shallow persisted expanded folders on mount/root change,
 * and caps persisted state to 20 roots × 100 shallowest paths.
 */
export function useDirectoryEntries({
	machineId,
	spaceId,
	rootPath,
	client,
}: UseDirectoryEntriesOptions): UseDirectoryEntriesResult {
	const normRoot = normalizePosix(rootPath);
	const clientRef = useRef(client);
	useLayoutEffect(() => {
		clientRef.current = client;
	});

	const store = useMemo(
		() => createDirectoryStore(normRoot, (absPath) => clientRef.current.list(absPath)),
		// One store per (machineId, spaceId); SSH root changes call store.jumpRoot(...) so in-flight races stay isolated.
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[machineId, spaceId],
	);

	const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

	const persistedExpanded = useMemo(
		() => loadPersistedExpanded(machineId, spaceId, normRoot),
		[machineId, spaceId, normRoot],
	);

	const lastRootRef = useRef(normRoot);

	useEffect(() => {
		if (lastRootRef.current !== normRoot) {
			lastRootRef.current = normRoot;
			store.jumpRoot(normRoot);
		}
		let cancelled = false;
		void (async () => {
			await store.load("", { force: !store.getSnapshot().directories.has("") });
			if (cancelled) return;
			// Restore shallowest persisted expanded folders in parent-first order.
			const toRestore = loadPersistedExpanded(machineId, spaceId, normRoot)
				.slice()
				.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
			for (const rel of toRestore) {
				if (cancelled) return;
				await store.load(rel);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [machineId, spaceId, normRoot, store]);

	const saveExpanded = useCallback(
		(expandedPaths: ReadonlyArray<string>) => {
			savePersistedExpanded(machineId, spaceId, normRoot, expandedPaths);
		},
		[machineId, spaceId, normRoot],
	);

	const load = useCallback(
		(dirKey: string, options?: { readonly force?: boolean }) => store.load(dirKey, options),
		[store],
	);

	const refreshLoaded = useCallback(() => store.refreshLoaded(), [store]);
	const markWoken = useCallback(() => store.markWoken(), [store]);
	const loadAncestorsOf = useCallback((absFilePath: string) => store.loadAncestorsOf(absFilePath), [store]);

	return {
		snapshot,
		load,
		refreshLoaded,
		markWoken,
		loadAncestorsOf,
		persistedExpanded,
		saveExpanded,
	};
}
