import {
	agentTools,
	createAgent,
	registerTools,
	type AgentAction,
	type AgentChange,
	type AgentComponent,
	type AgentStep,
	type ObservedChange,
} from "@ui-sdk/react/agent";

export {
	agentTools,
	createAgent,
	registerTools,
	type AgentAction,
	type AgentChange,
	type AgentComponent,
	type AgentStep,
	type ObservedChange,
};

export type UiAgent = ReturnType<typeof createAgent>;
export type AllowGate = (step: AgentAction, context: { signal: AbortSignal }) => boolean | Promise<boolean>;

let sharedAgent: UiAgent | null = null;
let activeAllow: AllowGate = () => true;

/**
 * Returns the process-wide `@ui-sdk` agent bridge. Call once before React renders so every
 * `@ui-sdk` control registers itself on mount.
 */
export function getUiAgent(): UiAgent {
	if (sharedAgent === null) {
		sharedAgent = createAgent({
			allow: (step, context) => activeAllow(step, context),
		});
	}
	return sharedAgent;
}

/** Updates the runtime authorization gate invoked before any `act()` step runs. */
export function setUiAgentAllow(gate: AllowGate): void {
	activeAllow = gate;
}
