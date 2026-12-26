import { defineWidget } from "@codeworksh/widget/view";
import { Terminal } from "lucide-react";
import { lazy, Suspense } from "react";

const LazyTerminal = lazy(() => import("./view").then((m) => ({ default: m.Terminal })));

/** Interactive shell terminal widget registered as a session-context Extras view (`defaultDock: "bottom"`, works in BP and RP). */
export const terminalWidget = defineWidget({
	id: "terminal",
	views: [
		{
			id: "terminal:main",
			target: "extras",
			context: "session",
			defaultDock: "bottom",
			multiple: false,
			priority: "builtin",
			title: "Terminal",
			icon: Terminal,
			render: (props) => (
				<Suspense fallback={null}>
					<LazyTerminal {...props} />
				</Suspense>
			),
		},
	],
});
