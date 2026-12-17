type ResizeCallback = (entry: ResizeObserverEntry) => void;
type IntersectionCallback = (entry: IntersectionObserverEntry) => void;

let resizeObserver: ResizeObserver | undefined;
const resizeListeners = new WeakMap<Element, Set<ResizeCallback>>();

function ensureResizeObserver(): ResizeObserver {
	if (resizeObserver === undefined) {
		resizeObserver = new ResizeObserver((entries) => {
			for (const entry of entries) {
				const set = resizeListeners.get(entry.target);
				if (set === undefined) continue;
				for (const cb of set) cb(entry);
			}
		});
	}
	return resizeObserver;
}

/**
 * Subscribes to element resize via one shared global `ResizeObserver`.
 * By default skips collapsed hidden-tab notifications (`width === 0 && height === 0`).
 */
export function observeResize(
	element: Element,
	callback: ResizeCallback,
	options?: { readonly allowZero?: boolean },
): () => void {
	const allowZero = options?.allowZero === true;
	const wrapped: ResizeCallback = allowZero
		? callback
		: (entry) => {
				if (entry.contentRect.width === 0 && entry.contentRect.height === 0) return;
				callback(entry);
			};

	let set = resizeListeners.get(element);
	if (set === undefined) {
		set = new Set();
		resizeListeners.set(element, set);
		ensureResizeObserver().observe(element);
	}
	set.add(wrapped);

	return () => {
		const current = resizeListeners.get(element);
		if (current === undefined) return;
		current.delete(wrapped);
		if (current.size === 0) {
			resizeListeners.delete(element);
			resizeObserver?.unobserve(element);
		}
	};
}

interface SharedIntersection {
	readonly observer: IntersectionObserver;
	readonly listeners: WeakMap<Element, Set<IntersectionCallback>>;
	count: number;
}

const rootPools = new WeakMap<Element | Document, Map<string, SharedIntersection>>();

function getRootPool(root: Element | Document): Map<string, SharedIntersection> {
	let pool = rootPools.get(root);
	if (pool === undefined) {
		pool = new Map();
		rootPools.set(root, pool);
	}
	return pool;
}

/**
 * Subscribes to element intersection via multiplexed `IntersectionObserver` instances
 * pooled by `(root, rootMargin, threshold)`.
 */
export function observeIntersection(
	element: Element,
	callback: IntersectionCallback,
	options?: {
		readonly root?: Element | null | undefined;
		readonly rootMargin?: string | undefined;
		readonly threshold?: number | readonly number[] | undefined;
	},
): () => void {
	const root = options?.root ?? null;
	const rootKey: Element | Document = root ?? document;
	const rootMargin = options?.rootMargin ?? "0px";
	const threshold = options?.threshold ?? 0;
	const key = `${rootMargin}|${Array.isArray(threshold) ? threshold.join(",") : String(threshold)}`;

	const pool = getRootPool(rootKey);
	let shared = pool.get(key);
	if (shared === undefined) {
		const listeners = new WeakMap<Element, Set<IntersectionCallback>>();
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const set = listeners.get(entry.target);
					if (set === undefined) continue;
					for (const cb of set) cb(entry);
				}
			},
			{
				root,
				rootMargin,
				threshold: typeof threshold === "number" ? threshold : [...threshold],
			},
		);
		shared = { observer, listeners, count: 0 };
		pool.set(key, shared);
	}

	let set = shared.listeners.get(element);
	if (set === undefined) {
		set = new Set();
		shared.listeners.set(element, set);
		shared.observer.observe(element);
	}
	set.add(callback);
	shared.count += 1;

	return () => {
		const current = shared.listeners.get(element);
		if (current === undefined) return;
		if (!current.delete(callback)) return;
		shared.count -= 1;
		if (current.size === 0) {
			shared.listeners.delete(element);
			shared.observer.unobserve(element);
		}
		if (shared.count <= 0) {
			shared.observer.disconnect();
			pool.delete(key);
		}
	};
}

const visibleAnimEntries = new Set<() => void>();
let visibilityListening = false;

function ensureVisibilityListener(): void {
	if (visibilityListening || typeof document === "undefined") return;
	visibilityListening = true;
	document.addEventListener("visibilitychange", () => {
		for (const sync of visibleAnimEntries) sync();
	});
}

/**
 * Toggles `--visible-animation-state` (`running` / `paused`) via the shared IntersectionObserver
 * and `document.visibilitychange` so offscreen or hidden-window CSS animations stop burning GPU frames.
 */
export function observeVisibleAnimation(element: HTMLElement | SVGElement): () => void {
	let intersecting = false;
	const sync = () => {
		const running = intersecting && (typeof document === "undefined" || !document.hidden);
		element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
	};
	sync();
	ensureVisibilityListener();
	visibleAnimEntries.add(sync);
	const stop = observeIntersection(element, (entry) => {
		intersecting = entry.isIntersecting;
		sync();
	});
	return () => {
		visibleAnimEntries.delete(sync);
		stop();
		element.style.removeProperty("--visible-animation-state");
	};
}
