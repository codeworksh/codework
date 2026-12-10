import { createFileRoute } from "@tanstack/react-router";

import { InvitesPage } from "../invites";

export const Route = createFileRoute("/workspaces/invites")({
	component: InvitesPage,
	staticData: { fullWindow: true },
});
