import { Fragment, type ReactNode } from "react";
import { Boundary } from "./boundary.tsx";
import { useRegistry } from "./registry.ts";
import { SLOT_CARDINALITY, type SlotName, type SlotPropsMap } from "./widget.ts";

export interface SlotProps<K extends SlotName> {
	readonly name: K;
	readonly slotKey?: string;
	readonly props: SlotPropsMap[K];
	readonly fallback?: ReactNode;
}

/** Renders registered contributions for a typed chrome hole, each wrapped in `<Boundary>`. */
export function Slot<K extends SlotName>({ name, slotKey, props, fallback = null }: SlotProps<K>): ReactNode {
	const registry = useRegistry();
	const items = registry.slots(name, slotKey);
	if (items.length === 0) return fallback;
	const cardinality = SLOT_CARDINALITY[name];
	const active = cardinality === "single" || cardinality === "keyed" ? items.slice(0, 1) : items;
	return (
		<>
			{active.map((item) => (
				<Fragment key={item.id}>
					<Boundary name={`${name}:${item.id}`}>{item.render(props)}</Boundary>
				</Fragment>
			))}
		</>
	);
}
