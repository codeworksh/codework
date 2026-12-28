import { LoadAPIKeyError } from "@ai-sdk/provider";
import { isGitHubCopilotHost, parseHttpOrigin } from "../../llm/runtime.ts";
import { applyCopilotHeaders, type GitHubCopilotInteractionType } from "./copilot-headers.ts";

export type GitHubCopilotApiKey = string | (() => string | PromiseLike<string | undefined> | undefined);

export type CopilotFetchOptions = {
	/** Static token or async resolver — e.g. `() => getGitHubCopilotApiKey()`. */
	apiKey?: GitHubCopilotApiKey;
	/** Upstream fetch implementation; defaults to `globalThis.fetch`. */
	fetch?: typeof globalThis.fetch;
	/** Sent as `X-Interaction-Id` so Copilot can group requests by session. */
	sessionId?: string;
	interactionType?: GitHubCopilotInteractionType;
	/** Bound Copilot API base URL; requests to a different origin are refused before attaching credentials. */
	baseURL?: string;
};

// Only the Copilot-specific variable: GITHUB_TOKEN and GH_TOKEN are usually set
// for git or `gh` and have no Copilot access.
const API_KEY_ENV = "COPILOT_GITHUB_TOKEN";

async function resolveToken(apiKey: GitHubCopilotApiKey | undefined, requestUrl: string): Promise<string> {
	const resolved = typeof apiKey === "function" ? await apiKey() : apiKey;
	if (resolved) return resolved;
	if (!isGitHubCopilotHost(requestUrl)) {
		throw new LoadAPIKeyError({
			message: `Refusing to send ambient ${API_KEY_ENV} credentials to custom host "${requestUrl}". Pass an explicit 'apiKey' option for this host or sign in with GitHub Copilot for that endpoint.`,
		});
	}
	const fromEnv = typeof process === "undefined" ? undefined : process.env[API_KEY_ENV];
	if (fromEnv) return fromEnv;
	throw new LoadAPIKeyError({
		message: `GitHub Copilot API key is missing. Set ${API_KEY_ENV}, pass an apiKey, or authenticate with GitHub Copilot.`,
	});
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * Wrap an upstream fetch with Copilot auth and request metadata. The wrapped
 * call replaces adapter-set auth headers, injects the Copilot identity
 * headers, and derives `x-initiator` / `Copilot-Vision-Request` from the
 * serialized JSON body without consuming it.
 */
export function createCopilotFetch(options: CopilotFetchOptions = {}): typeof globalThis.fetch {
	const upstream = options.fetch ?? globalThis.fetch;
	const boundOrigin = options.baseURL !== undefined ? parseHttpOrigin(options.baseURL) : undefined;
	if (options.baseURL !== undefined && boundOrigin === undefined) {
		throw new LoadAPIKeyError({
			message: `Invalid GitHub Copilot baseURL "${options.baseURL}". Expected an http:// or https:// URL.`,
		});
	}
	return async (input, init) => {
		const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
		if (boundOrigin !== undefined && parseHttpOrigin(url) !== boundOrigin) {
			throw new LoadAPIKeyError({
				message: `Refusing to send GitHub Copilot credentials to "${url}" because this client is bound to "${options.baseURL}".`,
			});
		}
		const token = await resolveToken(options.apiKey, url);
		const headers = new Headers(init?.headers);
		const body = typeof init?.body === "string" ? parseJson(init.body) : undefined;
		applyCopilotHeaders(headers, {
			token,
			url,
			body,
			...(options.sessionId !== undefined && { sessionId: options.sessionId }),
			...(options.interactionType !== undefined && { interactionType: options.interactionType }),
		});
		return upstream(input, { ...init, headers });
	};
}
