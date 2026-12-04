/** Reasoning items the Responses API reports it dropped from a request, recorded on the assistant message. */
import { describe, expect, it } from "vite-plus/test";
import type * as Model from "../src/model/model.ts";
import { stream } from "../src/stream.ts";
import { makeModel, makeUserMessage } from "./utils/fixtures.ts";
import {
	createOpenAICodexMockFetch,
	OPENAI_CODEX_TEST_API_KEY,
	openAICodexModels,
	openAICodexSSEResponse,
	openAICodexTextEvents,
} from "./utils/openai-codex.ts";

const prefixMismatch = { type: "reasoning", id: "rs_edited", action: "removed", reason: "prefix_mismatch" };
const organizationMismatch = { type: "reasoning", id: "rs_org", action: "removed", reason: "organization_mismatch" };
const turnBoundary = { type: "reasoning", id: "rs_old_turn", action: "removed", reason: "turn_boundary" };

const codex = () => openAICodexModels()["gpt-6-luna"]!;
const openai = makeModel({ id: "gpt-6-luna", protocol: "openai", npm: "@ai-sdk/openai", reasoning: true });

/** One text reply whose terminal event carries `transformations`, streamed through aikit. */
async function reply(
	model: Model.Info,
	transformations: unknown,
	terminal: "response.completed" | "response.incomplete" = "response.completed",
) {
	const events = openAICodexTextEvents.map((event) => {
		// The fields @ai-sdk/openai requires and the Codex backend's events leave out.
		if (event.type === "response.created") {
			return { ...event, response: { ...(event.response as object), created_at: 1 } };
		}
		if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
			return { ...event, output_index: 0 };
		}
		if (event.type !== "response.completed") return event;
		const response = event.response as Record<string, unknown>;
		return {
			type: terminal,
			response: {
				...response,
				...(terminal === "response.incomplete" && {
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
				}),
				...(transformations !== undefined && { input_transformations: transformations }),
			},
		};
	});
	const { fetch } = createOpenAICodexMockFetch(openAICodexSSEResponse(events));
	const message = await stream.complete(
		model,
		{ messages: [makeUserMessage("hello")] },
		{ apiKey: model.protocol === "openai" ? "test-key" : OPENAI_CODEX_TEST_API_KEY, factoryOptions: { fetch } },
	);
	expect(message.errorMessage).toBeUndefined();
	return message;
}

describe.each([
	["openai-codex", codex],
	["openai", () => openai],
] as const)("reasoning removals on %s", (_name, model) => {
	it("records removed reasoning items with their reasons, without turn boundaries", async () => {
		const message = await reply(model(), [prefixMismatch, turnBoundary, organizationMismatch]);

		expect(message.stopReason).toBe("stop");
		expect(message.diagnostics).toEqual([
			{
				type: "openai_input_transformations",
				timestamp: expect.any(Number),
				details: { transformations: [prefixMismatch, organizationMismatch] },
			},
		]);
	});

	it("records removals on incomplete responses", async () => {
		const message = await reply(model(), [prefixMismatch], "response.incomplete");

		expect(message.stopReason).toBe("length");
		expect(message.diagnostics?.[0]?.details).toEqual({ transformations: [prefixMismatch] });
	});

	it("keeps reasons the SDK does not know yet", async () => {
		const futureReason = { type: "reasoning", id: "rs_future", action: "removed", reason: "future_reason" };
		const message = await reply(model(), [futureReason]);

		expect(message.diagnostics?.[0]?.details).toEqual({ transformations: [futureReason] });
	});

	it("records nothing for turn boundaries or other transformations", async () => {
		// Models before GPT-5.6 report every earlier turn's reasoning as a turn boundary on each request.
		const reports: unknown[] = [
			undefined,
			null,
			[],
			[turnBoundary, turnBoundary],
			[{ type: "message", id: "msg_1", action: "removed", reason: "prefix_mismatch" }],
			[{ type: "reasoning", id: "rs_changed", action: "changed", reason: "prefix_mismatch" }],
		];
		for (const report of reports) {
			const message = await reply(model(), report);
			expect(message.stopReason, JSON.stringify(report)).toBe("stop");
			expect(message.diagnostics, JSON.stringify(report)).toBeUndefined();
		}
	});
});

it("ignores malformed reports from the Codex backend", async () => {
	for (const report of [{ malformed: true }, [null, "rs_text"]]) {
		const message = await reply(codex(), report);
		expect(message.stopReason, JSON.stringify(report)).toBe("stop");
		expect(message.diagnostics, JSON.stringify(report)).toBeUndefined();
	}
});
