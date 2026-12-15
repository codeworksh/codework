import { defineView, defineWidget } from "@codeworksh/widget/view";
import { ListBulletsIcon } from "@phosphor-icons/react";

import { openInShell } from "../../shell/shell";
import { AllThreads } from "./threads";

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
			render: (props) => <AllThreads {...props} />,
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
