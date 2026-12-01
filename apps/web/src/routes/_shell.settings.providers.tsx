import { createFileRoute } from "@tanstack/react-router";

import { ConnectorsPage } from "../settings/connectors/page";

function ProvidersSettings() {
	return (
		<ConnectorsPage
			kind="provider"
			title="Providers"
			description="Connect LLM providers via OAuth, API keys, or host environment variables."
			emptyTitle="No providers available"
			emptyDescription="Refresh the catalog to load available LLM providers."
		/>
	);
}

export const Route = createFileRoute("/_shell/settings/providers")({ component: ProvidersSettings });
