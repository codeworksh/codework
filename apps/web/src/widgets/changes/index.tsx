import { defineWidget } from "@codeworksh/widget/view";
import { PlusMinusIcon } from "@phosphor-icons/react";
import { lazy, Suspense } from "react";

const LazyChanges = lazy(() => import("./view").then((m) => ({ default: m.Changes })));

/** A space's working-tree changes, registered as a session-context Extras view (`defaultDock: "right"`). */
export const changesWidget = defineWidget({
	id: "changes",
	views: [
		{
			id: "changes:main",
			target: "extras",
			context: "session",
			defaultDock: "right",
			multiple: false,
			opens: ["codework://changes/*/*"],
			priority: "builtin",
			title: "Changes",
			icon: PlusMinusIcon,
			render: (props) => (
				<Suspense fallback={null}>
					<LazyChanges {...props} />
				</Suspense>
			),
		},
	],
});
