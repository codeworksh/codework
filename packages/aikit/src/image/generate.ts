import * as CallError from "../llm/call-error.ts";
import * as Model from "../model/model.ts";
import { runAISDKImage } from "./aisdk.ts";
import { runOpenRouterChatImages } from "./openrouter-chat.ts";
import { getImageTransport, registerImageTransport } from "./registry.ts";
import type { Options, Request, Result } from "./types.ts";

registerImageTransport(Model.APIMethodEnum.imageModel, runAISDKImage);
registerImageTransport(Model.APIMethodEnum.openrouterChatImages, runOpenRouterChatImages);

const ALLOWED_REQUEST_KEYS = new Set(["prompt", "images", "mask", "count", "aspectRatio", "size", "seed"]);
const ASPECT_RATIO_PATTERN = /^\d+:\d+$/;
const DIMENSIONS_PATTERN = /^\d+x\d+$/;
const RESOLUTION_PATTERN = /^(?:0\.5K|1K|2K|4K)$/;

function validateRequest(model: Model.Info, request: Request): CallError.CallError | undefined {
	if (!Model.hasCapability(model, Model.CapabilityEnum.image)) {
		return CallError.unsupportedCapability(model, Model.CapabilityEnum.image);
	}

	for (const key of Object.keys(request)) {
		if (!ALLOWED_REQUEST_KEYS.has(key) && (request as Record<string, unknown>)[key] !== undefined) {
			return CallError.unsupportedOption(model, key, `unknown image generation option "${key}"`);
		}
	}

	const hasPrompt = typeof request.prompt === "string" && request.prompt.trim().length > 0;
	const hasImages = Array.isArray(request.images) && request.images.length > 0;
	if (!hasPrompt && !hasImages) {
		return CallError.invalidInput("prompt or images must be provided", "prompt");
	}

	if (hasImages) {
		if (!model.input.includes("image")) {
			return CallError.unsupportedInput(model, "image", "model does not accept reference image inputs");
		}
		for (const [index, img] of request.images!.entries()) {
			if (!img.data || !img.mimeType) {
				return CallError.invalidInput(
					`images[${index}] must include non-empty data and mimeType`,
					`images[${index}]`,
				);
			}
		}
	}

	if (request.mask !== undefined) {
		return CallError.unsupportedOption(model, "mask", "mask editing is not supported by this model");
	}

	const cap = Model.capabilitiesOf(model).image;

	if (request.count !== undefined) {
		if (!Number.isInteger(request.count) || request.count < 1) {
			return CallError.invalidInput("count must be a positive integer", "count");
		}
		if (request.count > 1 && cap?.supportsCount === false) {
			return CallError.unsupportedOption(
				model,
				"count",
				"this model/adapter only supports generating 1 image per call",
			);
		}
	}

	if (request.aspectRatio !== undefined) {
		if (cap?.supportsAspectRatio === false) {
			return CallError.unsupportedOption(
				model,
				"aspectRatio",
				cap.supportsSize
					? "this model does not support aspectRatio; use size instead"
					: "aspectRatio is not supported",
			);
		}
		if (!ASPECT_RATIO_PATTERN.test(request.aspectRatio)) {
			return CallError.invalidInput('aspectRatio must have format "W:H" (e.g. "16:9")', "aspectRatio");
		}
	}

	if (request.size !== undefined) {
		if (cap?.supportsSize === false) {
			return CallError.unsupportedOption(
				model,
				"size",
				cap.supportsAspectRatio
					? "this model does not support size; use aspectRatio instead"
					: "size is not supported",
			);
		}
		const sizeFormat = cap?.sizeFormat ?? "dimensions";
		if (sizeFormat === "resolution") {
			if (!RESOLUTION_PATTERN.test(request.size)) {
				return CallError.invalidInput('size must be a supported resolution ("0.5K", "1K", "2K", or "4K")', "size");
			}
		} else if (!DIMENSIONS_PATTERN.test(request.size)) {
			return CallError.invalidInput('size must have format "WxH" (e.g. "1024x1024")', "size");
		}
	}

	if (request.seed !== undefined) {
		if (!Number.isInteger(request.seed)) {
			return CallError.invalidInput("seed must be an integer", "seed");
		}
		if (cap?.supportsSeed === false) {
			return CallError.unsupportedOption(model, "seed", "this model/adapter does not support seed");
		}
	}

	return undefined;
}

/**
 * Generate one or more images using an image-capable model.
 * Fails fast pre-flight on unsupported capabilities, inputs, or options without spending tokens.
 */
export async function generateImages(model: Model.Info, request: Request, options: Options = {}): Promise<Result> {
	const created = Date.now();
	const preflightError = validateRequest(model, request);
	if (preflightError) {
		return { ok: false, error: preflightError, time: { created, completed: Date.now() } };
	}

	const method = Model.capabilityApi(model, Model.CapabilityEnum.image)?.method;
	if (!method) {
		return {
			ok: false,
			error: CallError.unsupportedMethod(model, "<unset>"),
			time: { created, completed: Date.now() },
		};
	}

	const transport = getImageTransport(method);
	if (!transport) {
		return {
			ok: false,
			error: CallError.unsupportedMethod(model, method),
			time: { created, completed: Date.now() },
		};
	}

	try {
		return await transport(model, request, options, created);
	} catch (error) {
		return {
			ok: false,
			error: CallError.normalizeCallError(model, error, options.signal),
			time: { created, completed: Date.now() },
		};
	}
}
