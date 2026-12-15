import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Contract, LayoutNode, type Tab, type TabBatch, TabZoom } from "@codeworksh/contract";

const fail = (message: string) => new Contract.TabError({ message });

const LayoutText = Schema.fromJsonString(LayoutNode);
const ZoomText = Schema.fromJsonString(TabZoom);

const Rows = Schema.Array(
	Schema.Struct({
		id: Schema.String,
		pos: Schema.Int,
		pinned: Schema.Number,
		label: Schema.NullOr(Schema.String),
		layout: LayoutText,
		focused: Schema.String,
		zoomed: Schema.NullOr(ZoomText),
	}),
);
const decodeRows = Schema.decodeUnknownEffect(Rows);
const encodeLayout = Schema.encodeEffect(LayoutText);
const encodeZoom = Schema.encodeEffect(ZoomText);

const collectPaneIds = (node: LayoutNode, out: Array<string>): void => {
	if (node._tag === "pane") {
		out.push(node.id);
		return;
	}
	for (const child of node.children) collectPaneIds(child, out);
};

const validateTab = (tab: Tab): string | undefined => {
	const paneIds: Array<string> = [];
	collectPaneIds(tab.layout, paneIds);
	if (paneIds.length === 0) return `Tab ${tab.id} must have at least one pane`;
	const unique = new Set(paneIds);
	if (unique.size !== paneIds.length) return `Tab ${tab.id} contains duplicate pane ids`;
	if (!unique.has(tab.focused)) return `Tab ${tab.id} focused pane ${tab.focused} is not in its layout`;
	if (tab.zoomed !== undefined && !unique.has(tab.zoomed.paneId)) {
		return `Tab ${tab.id} zoomed pane ${tab.zoomed.paneId} is not in its layout`;
	}
	return undefined;
};

/** Tab RPC handlers; the server is the only writer of the table. */
export const handlers = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient;

	const list = sql`
		SELECT id, pos, pinned, label, layout, focused, zoomed FROM tab ORDER BY pos
	`.pipe(
		Effect.flatMap(decodeRows),
		Effect.map((rows) =>
			rows.map(({ id, pos, pinned, label, layout, focused, zoomed }): Tab => ({
				id,
				pos,
				pinned: pinned === 1,
				...(label === null ? {} : { label }),
				layout,
				focused,
				...(zoomed === null ? {} : { zoomed }),
			})),
		),
		Effect.orDie,
	);

	const upsert = Effect.fn("tabs.upsert")(function* (tab: Tab, updated: number) {
		const layout = yield* encodeLayout(tab.layout).pipe(Effect.orDie);
		const zoomed = tab.zoomed === undefined ? null : yield* encodeZoom(tab.zoomed).pipe(Effect.orDie);
		yield* sql`
			INSERT INTO tab (id, pos, pinned, label, layout, focused, zoomed, updated)
			VALUES (${tab.id}, ${tab.pos}, ${tab.pinned ? 1 : 0}, ${tab.label ?? null}, ${layout}, ${tab.focused}, ${zoomed}, ${updated})
			ON CONFLICT (id) DO UPDATE SET
				pos = excluded.pos,
				pinned = excluded.pinned,
				label = excluded.label,
				layout = excluded.layout,
				focused = excluded.focused,
				zoomed = excluded.zoomed,
				updated = excluded.updated
		`;
	});

	return {
		"tabs.list": () => list,

		"tabs.put": Effect.fn("tabs.put")(function* (tab: Tab) {
			const problem = validateTab(tab);
			if (problem !== undefined) return yield* fail(problem);
			const updated = yield* Clock.currentTimeMillis;
			yield* upsert(tab, updated).pipe(Effect.catchTag("SqlError", Effect.die));
		}),

		"tabs.batch": Effect.fn("tabs.batch")(function* ({ upserts, deletes, order }: TabBatch) {
			for (const tab of upserts) {
				const problem = validateTab(tab);
				if (problem !== undefined) return yield* fail(problem);
			}
			const updated = yield* Clock.currentTimeMillis;
			return yield* sql
				.withTransaction(
					Effect.gen(function* () {
						if (deletes.length > 0) {
							yield* sql`DELETE FROM tab WHERE id IN ${sql.in(deletes)}`;
						}
						for (const tab of upserts) {
							yield* upsert(tab, updated);
						}
						const rows = yield* list;
						const ordered =
							order === undefined
								? rows
								: (() => {
										const rank = new Map(order.map((id, idx) => [id, idx]));
										return [...rows].sort((a, b) => {
											const ra = rank.get(a.id);
											const rb = rank.get(b.id);
											if (ra !== undefined && rb !== undefined) return ra - rb;
											if (ra !== undefined) return -1;
											if (rb !== undefined) return 1;
											return a.pos - b.pos;
										});
									})();
						// Pinned tabs always form a contiguous 0..k-1 prefix on the left.
						const normalized = [...ordered.filter((t) => t.pinned), ...ordered.filter((t) => !t.pinned)];
						const result: Array<Tab> = [];
						for (let pos = 0; pos < normalized.length; pos++) {
							const tab = normalized[pos]!;
							if (tab.pos !== pos) {
								yield* sql`UPDATE tab SET pos = ${pos}, updated = ${updated} WHERE id = ${tab.id}`;
							}
							result.push(tab.pos === pos ? tab : { ...tab, pos });
						}
						return result;
					}),
				)
				.pipe(Effect.catchTag("SqlError", Effect.die));
		}),
	};
});

export * as Tabs from "./tabs.ts";
