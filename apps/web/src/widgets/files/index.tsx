import { defineWidget } from "@codeworksh/widget/view";
import { FolderTree } from "lucide-react";
import { lazy, Suspense } from "react";

const LazyFiles = lazy(() => import("./view").then((m) => ({ default: m.Files })));

/** A space's file explorer, registered as a session-context Extras view (`defaultDock: "right"`, works in both RP and BP). */
export const filesWidget = defineWidget({
	id: "files",
	views: [
		{
			id: "files:main",
			target: "extras",
			context: "session",
			defaultDock: "right",
			multiple: false,
			opens: ["codework://files/*/*"],
			priority: "builtin",
			title: "Files",
			icon: FolderTree,
			render: (props) => (
				<Suspense fallback={null}>
					<LazyFiles {...props} />
				</Suspense>
			),
		},
	],
});
