import { Store, type Sync } from "@codeworksh/harness/effect";
import { Effect, Option, Stream } from "effect";

/** Rows per page; each page is one read transaction, which writes wait behind. */
export const batch = 500;

type Pages<A, R> = (from: Sync.Cursor, upto: number) => Effect.Effect<Sync.Page<A>, never, R>;

/**
 * Every row past `from` up to a consistent head, page by page, then `synced` at that head.
 * If a write commits between pages, pagination keeps advancing through the newer head before
 * emitting `synced` so a parent row whose revision moved past the initial head is never omitted
 * from the same batch as its children.
 */
const range = <A, R>(
	from: number,
	initial: Store.Head,
	page: Pages<A, R>,
	synced: (head: Store.Head) => A,
	onHead?: (head: Store.Head) => void,
): Stream.Stream<A, never, R | Store.Service> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const store = yield* Store.Service;
			type Step = { readonly cursor: Sync.Cursor; readonly head: Store.Head };
			return Stream.paginate<Step, A, never, R>({ cursor: { rev: from }, head: initial }, ({ cursor, head }) =>
				Effect.gen(function* () {
					const { items, next } = yield* page(cursor, head.rev);
					if (next !== undefined) {
						return [items, Option.some({ cursor: next, head })] as const;
					}
					const latest = yield* store.head;
					if (latest.rev > head.rev) {
						return [items, Option.some({ cursor: { rev: head.rev }, head: latest })] as const;
					}
					onHead?.(head);
					return [[...items, synced(head)], Option.none()] as const;
				}),
			);
		}),
	);

/**
 * A revision-ordered stream: `start` at the head when it opens, then every row past the last head
 * sent, page by page, and `synced` at the new head after each commit. The doorbell is registered
 * before the first read, so no commit falls between.
 */
export const watch = <A, R, R2>(
	start: (head: Store.Head, onHead: (head: Store.Head) => void) => Stream.Stream<A, never, R2>,
	page: Pages<A, R>,
	synced: (head: Store.Head) => A,
): Stream.Stream<A, never, R | R2 | Store.Service> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const store = yield* Store.Service;
			const wake = yield* store.wake;
			let sent: number | undefined;
			const record = (head: Store.Head) => {
				sent = head.rev;
			};
			const round = Stream.unwrap(
				Effect.gen(function* () {
					const head = yield* store.head;
					if (head.rev === sent) return Stream.empty;
					const from = sent;
					sent = head.rev;
					const next: Stream.Stream<A, never, R | R2 | Store.Service> =
						from === undefined ? start(head, record) : range(from, head, page, synced, record);
					return next;
				}),
			);
			return Stream.make(undefined).pipe(
				Stream.concat(Stream.fromSubscription(wake)),
				Stream.flatMap(() => round),
			);
		}),
	);

/** `watch` from revision `after`: every row past it first, then the same live. */
export const follow = <A, R>(
	after: number,
	page: Pages<A, R>,
	synced: (head: Store.Head) => A,
): Stream.Stream<A, never, R | Store.Service> =>
	watch((head, onHead) => range(after, head, page, synced, onHead), page, synced);

/**
 * `follow` from `after` on the line of `boot`, the one the client's last `synced` carried: when the
 * store left that line (a restored backup), it reads from zero instead and the first `synced` is told
 * so by `reset`.
 */
export const resume = <A, R>(
	after: number,
	boot: string | undefined,
	page: Pages<A, R>,
	synced: (head: Store.Head, reset: boolean) => A,
): Stream.Stream<A, never, R | Store.Service> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const store = yield* Store.Service;
			let reset = after > 0 && boot !== undefined && !(yield* store.onLine(boot, after));
			return follow(reset ? 0 : after, page, (head) => {
				const item = synced(head, reset);
				reset = false;
				return item;
			});
		}),
	);
