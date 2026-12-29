import * as Model from "../model/model.ts";

export const GITHUB_COPILOT_DEFAULT_BASE_URL = "https://api.githubcopilot.com";

const PROTOCOL_DEFAULT_BASE_URLS: Partial<Record<Model.KnownProviderEnum, string>> = {
	[Model.KnownProviderEnum.anthropic]: "https://api.anthropic.com/v1",
	[Model.KnownProviderEnum.openai]: "https://api.openai.com/v1",
	[Model.KnownProviderEnum.google]: "https://generativelanguage.googleapis.com/v1beta",
	[Model.KnownProviderEnum.openrouter]: "https://openrouter.ai/api/v1",
	[Model.KnownProviderEnum.xai]: "https://api.x.ai/v1",
	[Model.KnownProviderEnum.openaiCodex]: "https://chatgpt.com/backend-api",
	[Model.KnownProviderEnum.githubCopilot]: GITHUB_COPILOT_DEFAULT_BASE_URL,
};

/** Parse an http(s) URL to its normalized `scheme://host[:port]` origin, or `undefined` if invalid. */
export function parseHttpOrigin(url: string | undefined): string | undefined {
	const trimmed = url?.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.origin.toLowerCase();
	} catch {
		return undefined;
	}
}

/** True when `url` targets a standard GitHub Copilot HTTPS host (`api.githubcopilot.com` or `*.githubcopilot.com`). */
export function isGitHubCopilotHost(url: string | undefined): boolean {
	const trimmed = url?.trim();
	if (!trimmed) return false;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "https:" || parsed.port !== "") return false;
		const host = parsed.hostname.toLowerCase();
		return host === "api.githubcopilot.com" || host.endsWith(".githubcopilot.com");
	} catch {
		return false;
	}
}

/** True when `url` targets an HTTPS Google APIs host (`googleapis.com` or `*.googleapis.com`). */
function isGoogleApisHost(url: string | undefined): boolean {
	const trimmed = url?.trim();
	if (!trimmed) return false;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "https:" || parsed.port !== "") return false;
		const host = parsed.hostname.toLowerCase();
		return host === "googleapis.com" || host.endsWith(".googleapis.com");
	} catch {
		return false;
	}
}

export function matchesProtocolDefaultOrigin(protocol: Model.KnownProviderEnum, targetURL: string): boolean {
	if (
		protocol === Model.KnownProviderEnum.googleVertex ||
		protocol === Model.KnownProviderEnum.googleVertexAnthropic
	) {
		return isGoogleApisHost(targetURL);
	}
	if (protocol === Model.KnownProviderEnum.githubCopilot) {
		return isGitHubCopilotHost(targetURL);
	}
	const defaultURL = PROTOCOL_DEFAULT_BASE_URLS[protocol];
	if (defaultURL === undefined) return true;
	const targetOrigin = parseHttpOrigin(targetURL);
	const defaultOrigin = parseHttpOrigin(defaultURL);
	return targetOrigin !== undefined && targetOrigin === defaultOrigin;
}

export function matchesModelExpectedOrigin(
	model: Pick<Model.Info, "protocol">,
	modelBaseURL: string | undefined,
	targetURL: string,
): boolean {
	if (
		model.protocol === Model.KnownProviderEnum.googleVertex ||
		model.protocol === Model.KnownProviderEnum.googleVertexAnthropic
	) {
		return isGoogleApisHost(targetURL);
	}
	const targetOrigin = parseHttpOrigin(targetURL);
	if (targetOrigin === undefined) return false;
	const expectedURL = modelBaseURL ?? PROTOCOL_DEFAULT_BASE_URLS[model.protocol];
	const expectedOrigin = parseHttpOrigin(expectedURL);
	if (model.protocol === Model.KnownProviderEnum.githubCopilot) {
		return (expectedOrigin !== undefined && targetOrigin === expectedOrigin) || isGitHubCopilotHost(targetURL);
	}
	return expectedOrigin !== undefined && targetOrigin === expectedOrigin;
}

/** True when a stored or ambient credential may be sent to `effectiveBaseURL`. */
export function isAllowedCredentialTarget(input: {
	readonly model: Pick<Model.Info, "protocol">;
	readonly effectiveBaseURL: string | undefined;
	readonly overrideBaseURL: string | undefined;
	readonly modelBaseURL: string | undefined;
	readonly credentialBaseURL: string | undefined;
}): boolean {
	const { model, effectiveBaseURL, overrideBaseURL, modelBaseURL, credentialBaseURL } = input;
	if (effectiveBaseURL === undefined) return true;
	const targetOrigin = parseHttpOrigin(effectiveBaseURL);
	if (targetOrigin === undefined) return false;

	if (credentialBaseURL !== undefined) {
		const credentialOrigin = parseHttpOrigin(credentialBaseURL);
		if (credentialOrigin === undefined) return false;
		if (targetOrigin === credentialOrigin) return true;
		if (
			overrideBaseURL === undefined &&
			model.protocol === Model.KnownProviderEnum.githubCopilot &&
			isGitHubCopilotHost(credentialBaseURL) &&
			isGitHubCopilotHost(effectiveBaseURL)
		) {
			return true;
		}
		return false;
	}

	if (
		model.protocol === Model.KnownProviderEnum.googleVertex ||
		model.protocol === Model.KnownProviderEnum.googleVertexAnthropic ||
		model.protocol === Model.KnownProviderEnum.githubCopilot ||
		PROTOCOL_DEFAULT_BASE_URLS[model.protocol] !== undefined
	) {
		return matchesProtocolDefaultOrigin(model.protocol, effectiveBaseURL);
	}
	if (overrideBaseURL !== undefined) {
		const modelOrigin = parseHttpOrigin(modelBaseURL);
		return modelOrigin !== undefined && targetOrigin === modelOrigin;
	}
	return true;
}
