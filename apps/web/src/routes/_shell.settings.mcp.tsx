import { createFileRoute } from "@tanstack/react-router";

import { ConnectorsPage } from "../settings/connectors/page";

function McpConnectorsSettings() {
	return (
		<ConnectorsPage
			kind="mcp"
			title="MCP Connectors"
			description="Connect hosted MCP servers like Linear. Active MCP connections are automatically available in sessions."
			emptyTitle="No MCP Connectors Available"
			emptyDescription="Refresh the catalog to load available MCP connectors."
		/>
	);
}

export const Route = createFileRoute("/_shell/settings/mcp")({ component: McpConnectorsSettings });
