import { createFileRoute } from "@tanstack/react-router";

import { Group, Section } from "../settings/blocks";
import { ConnectorsPage } from "../settings/connectors/page";
import { UserMcpFile } from "../widgets/session/config";

function McpConnectorsSettings() {
	return (
		<ConnectorsPage
			kind="mcp"
			title="MCP Connectors"
			description="Connect hosted MCP servers like Linear. Add them to a project or session from its settings."
			emptyTitle="No MCP Connectors Available"
			emptyDescription="Refresh the catalog to load available MCP connectors."
			advanced={(machineId) => (
				<Section title="Advanced">
					<Group>
						<UserMcpFile machineId={machineId} />
					</Group>
				</Section>
			)}
		/>
	);
}

export const Route = createFileRoute("/_shell/settings/mcp")({ component: McpConnectorsSettings });
