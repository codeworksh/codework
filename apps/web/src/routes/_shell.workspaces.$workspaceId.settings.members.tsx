import { createFileRoute } from "@tanstack/react-router";

import { MembersSettings } from "../settings/members";

export const Route = createFileRoute("/_shell/workspaces/$workspaceId/settings/members")({
	component: Page,
});

function Page() {
	const { workspaceId } = Route.useParams();
	return <MembersSettings key={workspaceId} workspaceId={workspaceId} />;
}
