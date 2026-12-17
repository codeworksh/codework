import { defineWidget } from "@codeworksh/widget/view";
import { Box, MessageSquareText } from "lucide-react";
import { lazy, Suspense } from "react";

import { SessionHeaderSlot } from "./menu";
import { Session } from "./view";

const LazySkillView = lazy(() => import("./skill-view").then((m) => ({ default: m.SkillView })));

/** One thread's conversation: `codework://session/<id>` for a session's main thread, `…/<id>/<thread>` for another. */
export const sessionWidget = defineWidget({
	id: "session",
	views: [
		{
			id: "session:main",
			target: "mp",
			context: "session",
			opens: ["codework://session/*", "codework://session/*/*"],
			priority: "builtin",
			title: "Session",
			icon: MessageSquareText,
			render: (props) => <Session {...props} />,
		},
		{
			id: "session:skill",
			target: "extras",
			context: "session",
			defaultDock: "right",
			multiple: false,
			hidden: true,
			opens: ["codework://skill"],
			priority: "builtin",
			title: "Skill",
			icon: Box,
			render: () => (
				<Suspense fallback={null}>
					<LazySkillView />
				</Suspense>
			),
		},
	],
	slots: [
		{
			slot: "session.header",
			id: "session:header-controls",
			order: 10,
			render: (props) => (
				<SessionHeaderSlot
					sessionId={props.sessionId}
					{...(props.threadId === undefined ? {} : { threadId: props.threadId })}
					compact={props.compact}
				/>
			),
		},
	],
});
