/*
 * A third-party tool plugin, vendored as a worked example and test reference for `ctx.models`.
 * It uses only the public plugin, tool and sandbox surfaces, and default-exports one plugin
 * object — what the loader imports.
 *
 * Two entries: one names the module, the next configures its default image model by package name.
 *
 *   { "plugins": ["@acme/codework-tool-image@1.0.0",
 *                 { "package": "@acme/codework-tool-image",
 *                   "options": { "provider": "google", "model": "gemini-nano-banana-3" } }] }
 *
 * In this repository the module entry is a path, because this example ships TypeScript and Node
 * refuses to strip types under `node_modules`. A plugin package published for real ships built
 * JavaScript; see the README.
 */
import { Plugin, Tool } from "@codeworksh/plugin";
import { SandboxIO } from "@codeworksh/plugin/sandbox";
import { Effect, Schema } from "effect";

const MIME_BY_EXTENSION: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

const sniffImageMime = (bytes: Uint8Array, filePath: string): string | undefined => {
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
		return "image/gif";
	}
	const sep = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
	const dot = filePath.lastIndexOf(".");
	const ext = dot > sep + 1 ? filePath.slice(dot).toLowerCase() : "";
	return MIME_BY_EXTENSION[ext];
};

const indexedOutputPath = (basePath: string, index: number, total: number): string => {
	if (total <= 1) return basePath;
	const sep = Math.max(basePath.lastIndexOf("/"), basePath.lastIndexOf("\\"));
	const dot = basePath.lastIndexOf(".");
	if (dot <= sep + 1) return `${basePath}-${index + 1}`;
	return `${basePath.slice(0, dot)}-${index + 1}${basePath.slice(dot)}`;
};

/**
 * The plugin's own configuration block. The harness never inspects it, so every field is
 * checked here and a malformed one falls back rather than failing the boot.
 */
const readDefaults = (options: Plugin.PluginOptions): { readonly provider?: string; readonly model?: string } => {
	const provider =
		typeof options["provider"] === "string" && options["provider"].trim().length > 0
			? options["provider"].trim()
			: undefined;
	const model =
		typeof options["model"] === "string" && options["model"].trim().length > 0 ? options["model"].trim() : undefined;
	return {
		...(provider !== undefined ? { provider } : {}),
		...(model !== undefined ? { model } : {}),
	};
};

const ListImageModelsParams = Schema.Struct({
	provider: Schema.optional(
		Schema.String.annotate({
			description: "Optional provider ID to filter by (e.g. 'google', 'openai', 'openrouter').",
		}),
	),
});

const ImageModelSummary = Schema.Struct({
	provider: Schema.String,
	id: Schema.String,
	name: Schema.String,
	acceptsReferenceImages: Schema.Boolean,
	supportsAspectRatio: Schema.Boolean,
	supportsSize: Schema.Boolean,
	sizeFormat: Schema.optional(Schema.String),
	supportsCount: Schema.Boolean,
	supportsSeed: Schema.Boolean,
	imageOutputUsdPerMillion: Schema.optional(Schema.Finite),
});

const ListImageModelsSuccess = Schema.Struct({
	models: Schema.Array(ImageModelSummary),
});

const GenerateImageParams = Schema.Struct({
	prompt: Schema.String.annotate({ description: "Detailed description of the image to generate or edit." }),
	provider: Schema.optional(
		Schema.String.annotate({ description: "Optional provider ID (e.g. 'google', 'openai', 'openrouter')." }),
	),
	model: Schema.optional(
		Schema.String.annotate({ description: "Optional image model ID (e.g. 'gemini-nano-banana-3')." }),
	),
	aspectRatio: Schema.optional(
		Schema.String.annotate({ description: "Optional aspect ratio such as '1:1' or '16:9' (when supported)." }),
	),
	size: Schema.optional(
		Schema.String.annotate({
			description: "Optional size ('1024x1024' for dimensions models, or '1K'/'2K'/'4K' for resolution models).",
		}),
	),
	count: Schema.optional(
		Schema.Finite.annotate({ description: "Optional number of images to generate (default 1)." }),
	),
	seed: Schema.optional(Schema.Finite.annotate({ description: "Optional integer seed (when supported)." })),
	inputPaths: Schema.optional(
		Schema.Array(Schema.String).annotate({
			description: "Optional sandbox file paths of reference images for editing or conditioning.",
		}),
	),
	outputPath: Schema.optional(
		Schema.String.annotate({
			description:
				"Optional sandbox file path to save the generated image. When count > 1, files are suffixed -1, -2, etc. Omit to return images in memory only.",
		}),
	),
});

const GeneratedImageMeta = Schema.Struct({
	mimeType: Schema.String,
	bytes: Schema.Finite,
	data: Schema.String,
});

const GenerateImageSuccess = Schema.Struct({
	provider: Schema.String,
	model: Schema.String,
	images: Schema.Array(GeneratedImageMeta),
	savedPaths: Schema.Array(Schema.String),
	costUsd: Schema.Finite,
	inputTokens: Schema.Finite,
	outputTokens: Schema.Finite,
	imageOutputTokens: Schema.Finite,
});

/** Model-visible failure so the LLM can adjust options, pick another model, or report the issue clearly. */
class ImageGenerationFailed extends Schema.TaggedError<ImageGenerationFailed>()("ImageGenerationFailed", {
	code: Schema.String,
	detail: Schema.String,
}) {
	override get message(): string {
		return this.detail;
	}
}

const pickModel = (
	providers: ReadonlyArray<Plugin.AvailableProvider>,
	preferredProvider?: string,
	preferredModel?: string,
): Plugin.ModelRef | undefined => {
	if (preferredProvider !== undefined && preferredModel !== undefined) {
		return { provider: preferredProvider, id: preferredModel };
	}
	if (preferredProvider !== undefined) {
		const match = providers.find((provider) => provider.id === preferredProvider);
		const firstId = match ? Object.keys(match.models)[0] : undefined;
		return firstId !== undefined ? { provider: preferredProvider, id: firstId } : undefined;
	}
	if (preferredModel !== undefined) {
		const match = providers.find((provider) => preferredModel in provider.models);
		return match !== undefined ? { provider: match.id, id: preferredModel } : undefined;
	}
	const google = providers.find((provider) => provider.id === "google");
	if (google && "gemini-nano-banana-3" in google.models) {
		return { provider: "google", id: "gemini-nano-banana-3" };
	}
	for (const provider of providers) {
		const firstId = Object.keys(provider.models)[0];
		if (firstId !== undefined) return { provider: provider.id, id: firstId };
	}
	return undefined;
};

export default Plugin.define({
	id: "acme.tool.image",
	kind: "tool",
	setup: Effect.fn("ImageToolPlugin.setup")(function* (ctx, options) {
		// Read and write optional reference/output images through the sandbox filesystem,
		// so the tool works in local, container, and remote sandboxes alike.
		const fs = yield* SandboxIO.FileSystem;
		const defaults = readDefaults(options);

		ctx.plugin.tools.add(
			Tool.register(
				Tool.make({
					name: "list_image_models",
					label: "image models",
					promptSnippet: "List available image-generation models and their supported options.",
					description:
						"List image-capable models configured with credentials on this host, along with their " +
						"supported options (`aspectRatio`, `size` format, `count`, `seed`, reference image inputs).",
					parameters: ListImageModelsParams,
					success: ListImageModelsSuccess,
					failure: ImageGenerationFailed,
					encodeContent: (success) => {
						if (success.models.length === 0) {
							return [
								{ type: "text", text: "No image-capable models are currently configured with credentials." },
							];
						}
						const lines = success.models.map((entry) => {
							const opts = [
								entry.supportsAspectRatio ? "aspectRatio" : null,
								entry.supportsSize ? `size(${entry.sizeFormat ?? "dimensions"})` : null,
								entry.supportsCount ? "count" : "count=1",
								entry.supportsSeed ? "seed" : null,
								entry.acceptsReferenceImages ? "inputPaths" : null,
							].filter((item): item is string => item !== null);
							const price =
								entry.imageOutputUsdPerMillion !== undefined
									? ` [imageOut: $${entry.imageOutputUsdPerMillion}/M]`
									: "";
							return `- ${entry.provider}/${entry.id} (${entry.name}): ${opts.join(", ")}${price}`;
						});
						return [{ type: "text", text: lines.join("\n") }];
					},
					handler: (params) =>
						Effect.gen(function* () {
							const providers = yield* ctx.models
								.available({
									capability: "image",
									...(params.provider !== undefined ? { provider: params.provider } : {}),
								})
								.pipe(
									Effect.mapError((err) => new ImageGenerationFailed({ code: err._tag, detail: err.message })),
								);

							const models: Array<typeof ImageModelSummary.Type> = [];
							for (const provider of providers) {
								for (const info of Object.values(provider.models)) {
									const cap = info.capabilities?.image;
									models.push({
										provider: provider.id,
										id: info.id,
										name: info.name,
										acceptsReferenceImages: info.input.includes("image"),
										supportsAspectRatio: cap?.supportsAspectRatio !== false,
										supportsSize: cap?.supportsSize !== false,
										...(cap?.sizeFormat !== undefined ? { sizeFormat: cap.sizeFormat } : {}),
										supportsCount: cap?.supportsCount !== false,
										supportsSeed: cap?.supportsSeed !== false,
										...(info.cost.imageOutput !== undefined
											? { imageOutputUsdPerMillion: info.cost.imageOutput }
											: {}),
									});
								}
							}
							return { models } satisfies typeof ListImageModelsSuccess.Type;
						}),
				}),
			),
		);

		ctx.plugin.tools.add(
			Tool.register(
				Tool.make({
					name: "generate_image",
					label: "generate image",
					promptSnippet: "Generate or edit images using a configured image-capable model.",
					description:
						"Generate one or more images from a text prompt (and optional reference image files) using " +
						"an image-capable model via the host catalog. Returns generated images in memory and only " +
						"writes files to the workspace when `outputPath` is explicitly provided.",
					parameters: GenerateImageParams,
					success: GenerateImageSuccess,
					failure: ImageGenerationFailed,
					encodeContent: (success) => [
						{
							type: "text",
							text: [
								`Generated ${success.images.length} image(s) with ${success.provider}/${success.model}.`,
								`Tokens: input=${success.inputTokens}, output=${success.outputTokens}, imageOutput=${success.imageOutputTokens}.`,
								`Cost: $${success.costUsd.toFixed(6)}.`,
								...(success.savedPaths.length > 0 ? [`Saved: ${success.savedPaths.join(", ")}.`] : []),
							].join(" "),
						},
						...success.images.map((img) => ({
							type: "image" as const,
							mimeType: img.mimeType,
							data: img.data,
						})),
					],
					encodeDetails: (success) => ({
						provider: success.provider,
						model: success.model,
						count: success.images.length,
						mimeTypes: success.images.map((img) => img.mimeType),
						bytes: success.images.map((img) => img.bytes),
						savedPaths: success.savedPaths,
						costUsd: success.costUsd,
						inputTokens: success.inputTokens,
						outputTokens: success.outputTokens,
						imageOutputTokens: success.imageOutputTokens,
					}),
					encodeFailureContent: (failure) => [{ type: "text", text: `[${failure.code}] ${failure.detail}` }],
					handler: (params, callCtx) =>
						Effect.gen(function* () {
							// Never cross-pair a caller-supplied provider with a default model from a different provider.
							const requestedProvider =
								params.provider ?? (params.model === undefined ? defaults.provider : undefined);
							const requestedModel =
								params.model ??
								(params.provider === undefined || params.provider === defaults.provider
									? defaults.model
									: undefined);
							const ref =
								requestedProvider !== undefined && requestedModel !== undefined
									? { provider: requestedProvider, id: requestedModel }
									: pickModel(
											yield* ctx.models
												.available({ capability: "image" })
												.pipe(
													Effect.mapError(
														(err) => new ImageGenerationFailed({ code: err._tag, detail: err.message }),
													),
												),
											requestedProvider,
											requestedModel,
										);
							if (ref === undefined) {
								return yield* new ImageGenerationFailed({
									code: "NoImageModelAvailable",
									detail:
										"No image-capable model is configured with credentials. Run list_image_models or configure a provider key.",
								});
							}

							const referenceImages: Array<{
								readonly type: "image";
								readonly data: string;
								readonly mimeType: string;
							}> = [];
							for (const inputPath of params.inputPaths ?? []) {
								const raw = yield* fs.readFileBuffer(inputPath).pipe(
									Effect.mapError(
										(err) =>
											new ImageGenerationFailed({
												code: err._tag,
												detail: `failed to read reference image "${inputPath}": ${err.message}`,
											}),
									),
								);
								const mimeType = sniffImageMime(raw, inputPath);
								if (mimeType === undefined) {
									return yield* new ImageGenerationFailed({
										code: "UnsupportedReferenceImage",
										detail: `could not determine image format for "${inputPath}" (expected PNG, JPEG, WebP, or GIF)`,
									});
								}
								referenceImages.push({
									type: "image",
									data: Buffer.from(raw).toString("base64"),
									mimeType,
								});
							}

							const generated = yield* ctx.models
								.generateImages(
									ref,
									{
										prompt: params.prompt,
										...(referenceImages.length > 0 ? { images: referenceImages } : {}),
										...(params.aspectRatio !== undefined ? { aspectRatio: params.aspectRatio } : {}),
										...(params.size !== undefined ? { size: params.size } : {}),
										...(params.count !== undefined ? { count: params.count } : {}),
										...(params.seed !== undefined ? { seed: params.seed } : {}),
									},
									{ callID: callCtx.callID },
								)
								.pipe(
									Effect.mapError((err) => new ImageGenerationFailed({ code: err._tag, detail: err.message })),
								);

							const decoded = generated.images.map((img) => ({
								mimeType: img.mimeType,
								data: img.data,
								buffer: Buffer.from(img.data, "base64"),
							}));

							const savedPaths: string[] = [];
							if (params.outputPath !== undefined) {
								for (const [index, img] of decoded.entries()) {
									const targetPath = indexedOutputPath(params.outputPath, index, decoded.length);
									yield* fs.writeFile(targetPath, img.buffer).pipe(
										Effect.mapError(
											(err) =>
												new ImageGenerationFailed({
													code: err._tag,
													detail: `failed to save image to "${targetPath}": ${err.message}`,
												}),
										),
									);
									savedPaths.push(targetPath);
								}
							}

							return {
								provider: ref.provider,
								model: ref.id,
								images: decoded.map((img) => ({
									mimeType: img.mimeType,
									bytes: img.buffer.byteLength,
									data: img.data,
								})),
								savedPaths,
								costUsd: generated.usage.cost.total,
								inputTokens: generated.usage.input,
								outputTokens: generated.usage.output,
								imageOutputTokens: generated.usage.imageOutput ?? 0,
							} satisfies typeof GenerateImageSuccess.Type;
						}),
				}),
			),
		);
	}),
});
