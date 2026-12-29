import Type, { type TSchema } from "typebox";
import { describe, expect, it } from "vite-plus/test";
import type * as Message from "../src/message/message.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

function createToolCallWithSchema(
	schema: TSchema,
	value: unknown,
): {
	tool: Message.Tool;
	toolCall: Message.ToolCallInFlight;
} {
	const tool: Message.Tool = {
		name: "echo",
		description: "Echo tool",
		parameters: Type.Object({
			value: schema,
		}),
	};

	const toolCall: Message.ToolCallInFlight = {
		callID: "tool-1",
		name: "echo",
		rawArgs: { value },
	};

	return { tool, toolCall };
}

describe("validateToolArguments", () => {
	it("still validates when Function constructor is unavailable", () => {
		const originalFunction = globalThis.Function;
		const { tool, toolCall } = createToolCallWithSchema(Type.Number(), "42");

		globalThis.Function = (() => {
			throw new EvalError("Code generation from strings disallowed for this context");
		}) as unknown as FunctionConstructor;

		try {
			expect(validateToolArguments(tool, toolCall)).toEqual({ value: 42 });
		} finally {
			globalThis.Function = originalFunction;
		}
	});
});
