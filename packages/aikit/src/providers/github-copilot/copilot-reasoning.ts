import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";

const REASONING_ID = "reasoning-text";

/** The delta field Copilot's chat endpoint streams reasoning text in. */
export const COPILOT_REASONING_FIELD = "reasoning_text";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawDelta(chunk: unknown): Record<string, unknown> | undefined {
	const choices = isRecord(chunk) ? chunk.choices : undefined;
	const delta = Array.isArray(choices) && isRecord(choices[0]) ? choices[0].delta : undefined;
	return isRecord(delta) ? delta : undefined;
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/**
 * Turns Copilot's `reasoning_text` deltas into one reasoning part, as the adapter does for
 * `reasoning_content`, and puts the latest `reasoning_opaque` on its end. The part stays open
 * until the stream finishes, so interleaved reasoning joins one block.
 */
function reasoningStream(
	providerName: string,
	keepRaw: boolean,
): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
	let open = false;
	let streamed = false;
	let opaque: string | undefined;
	const start = (controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) => {
		if (open) return;
		open = true;
		controller.enqueue({ type: "reasoning-start", id: REASONING_ID });
	};
	const end = (controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) => {
		if (!open) return;
		open = false;
		controller.enqueue({
			type: "reasoning-end",
			id: REASONING_ID,
			providerMetadata: {
				[providerName]: {
					...(streamed ? { reasoningField: COPILOT_REASONING_FIELD } : {}),
					...(opaque !== undefined ? { reasoningOpaque: opaque } : {}),
				},
			},
		});
	};
	return new TransformStream({
		transform(part, controller) {
			if (part.type !== "raw") {
				if (part.type === "finish" || part.type === "error") end(controller);
				controller.enqueue(part);
				return;
			}
			const delta = rawDelta(part.rawValue);
			// The adapter reads `reasoning_content` and `reasoning` itself.
			if (
				delta &&
				nonEmpty(delta.reasoning_text) &&
				!nonEmpty(delta.reasoning_content) &&
				!nonEmpty(delta.reasoning)
			) {
				start(controller);
				streamed = true;
				controller.enqueue({ type: "reasoning-delta", id: REASONING_ID, delta: delta.reasoning_text });
			}
			if (delta && nonEmpty(delta.reasoning_opaque)) {
				start(controller);
				opaque = delta.reasoning_opaque;
			}
			if (keepRaw) controller.enqueue(part);
		},
		flush(controller) {
			end(controller);
		},
	});
}

/** The chat adapter with Copilot's reasoning fields, which the adapter's chunk schema drops. */
export function withCopilotReasoning(model: LanguageModelV4, providerName: string): LanguageModelV4 {
	return wrapLanguageModel({
		model,
		middleware: {
			specificationVersion: "v4",
			wrapStream: async ({ model, params }) => {
				const result = await model.doStream({ ...params, includeRawChunks: true });
				return {
					...result,
					stream: result.stream.pipeThrough(reasoningStream(providerName, params.includeRawChunks === true)),
				};
			},
		},
	});
}
