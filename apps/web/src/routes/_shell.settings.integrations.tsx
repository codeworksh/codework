import { createFileRoute } from "@tanstack/react-router";

import { ConnectorsPage } from "../settings/connectors/page";

function IntegrationsSettings() {
	return (
		<ConnectorsPage
			kind="integration"
			title="Integrations"
			description="Connect apps and CLI integrations to your workspace."
			emptyTitle="App and CLI integrations are coming next"
			emptyDescription="This catalog group will host services like Gmail, GitHub, and Slack on the same local credential vault."
		/>
	);
}

export const Route = createFileRoute("/_shell/settings/integrations")({ component: IntegrationsSettings });
