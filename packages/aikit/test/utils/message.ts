import { expect } from "vite-plus/test";
import Schema from "typebox/schema";
import * as Message from "../../src/message/message.ts";

const validateToolCallSchema = Schema.Compile(Message.ToolCallSchema);

export function expectValidToolCall(toolCall: Message.ToolCall, expectedStatus?: Message.ToolCall["status"]): void {
	const [valid, errors] = validateToolCallSchema.Errors(toolCall);
	if (!valid) {
		throw new Error(`invalid Message.ToolCall shape:\n${JSON.stringify(errors, null, 2)}`);
	}

	expect(toolCall.callID.length).toBeGreaterThan(0);
	expect(toolCall.name.length).toBeGreaterThan(0);
	expect(toolCall.time.end).toBeGreaterThanOrEqual(toolCall.time.start);

	if (expectedStatus) {
		expect(toolCall.status).toBe(expectedStatus);
	}
}

export function expectToolCallPart(parts: Message.AssistantMessage["parts"], partIndex: number): Message.ToolCall {
	const part = parts[partIndex];
	expect(part).toBeDefined();
	expect(part?.type).toBe("toolCall");
	if (part?.type !== "toolCall") throw new Error(`expected toolCall at index ${partIndex}`);
	return part;
}

export function expectAssistantToolUseMessage(message: Message.AssistantMessage): Message.ToolCall[] {
	expect(message.stopReason).toBe("toolUse");

	const toolCalls = message.parts.filter((part): part is Message.ToolCall => part.type === "toolCall");
	expect(toolCalls.length).toBeGreaterThan(0);

	for (const toolCall of toolCalls) {
		expectValidToolCall(toolCall, "pending");
	}

	return toolCalls;
}
