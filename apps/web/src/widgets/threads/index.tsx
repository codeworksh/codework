import { defineView, defineWidget } from "@codeworksh/widget/view";
import { List } from "lucide-react";
import { lazy, Suspense } from "react";

import { openInShell } from "../../shell/shell";

const LazyAllThreads = lazy(() => import("./threads").then((m) => ({ default: m.AllThreads })));

export const threadsWidget = defineWidget({
	id: "threads",
	views: [
		defineView({
			id: "threads.list",
			target: "mp",
			context: "threads",
			opens: ["codework://threads"],
			title: "Threads",
			icon: List,
			render: (props) => (
				<Suspense fallback={null}>
					<LazyAllThreads {...props} />
				</Suspense>
			),
		}),
	],
	nav: [
		{
			id: "threads",
			section: "views",
			order: 10,
			title: "Threads",
			icon: List,
			opens: "codework://threads",
		},
	],
	commands: [
		{
			id: "threads.open",
			title: "Open Threads",
			group: "Navigation",
			icon: List,
			risk: "ui",
			run: () => openInShell("codework://threads", { smart: true, focus: true }),
		},
	],
});
