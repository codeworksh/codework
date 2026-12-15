import { defineWidget } from "@codeworksh/widget/view";
import { GitDiffIcon } from "@phosphor-icons/react";

import { Changes } from "./view";

/** A space's working-tree changes, registered as a session-context Extras view (`defaultDock: "right"`). */
export const changesWidget = defineWidget({
	id: "changes",
	views: [
		{
			id: "changes:main",
			target: "extras",
			context: "session",
			defaultDock: "right",
			opens: ["codework://changes/*/*"],
			priority: "builtin",
			title: "Git Changes",
			icon: GitDiffIcon,
			render: (props) => <Changes {...props} />,
		},
	],
});
