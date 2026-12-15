import { defineView, defineWidget } from "@codeworksh/widget/view";
import { ListBulletsIcon } from "@phosphor-icons/react";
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
			icon: ListBulletsIcon,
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
			icon: ListBulletsIcon,
			opens: "codework://threads",
		},
	],
	commands: [
		{
			id: "threads.open",
			title: "Open Threads",
			group: "Navigation",
			risk: "ui",
			run: () => openInShell("codework://threads", { smart: true, focus: true }),
		},
	],
});
