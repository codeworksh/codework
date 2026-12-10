import { createFileRoute } from "@tanstack/react-router";

import { MachinePage } from "../settings/machines/machine";

export const Route = createFileRoute("/_shell/settings/machines/$id")({ component: Page });

function Page() {
	const { id } = Route.useParams();
	return <MachinePage key={id} id={id} />;
}
