/*
 * @file Default app-attribution headers per provider.
 *
 * Attribution identifies the calling app, not the transport, so it lives in the
 * harness rather than aikit. Defaults sit under the model's own headers, so any
 * configured header with the same name wins.
 */

import type { Model } from "@codeworksh/aikit";

const OPENROUTER_HOST = "openrouter.ai";

const isOpenRouterUrl = (url: string | undefined): boolean => {
	const trimmed = url?.trim();
	if (!trimmed) return false;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		return host === OPENROUTER_HOST || host.endsWith(`.${OPENROUTER_HOST}`);
	} catch {
		return false;
	}
};

const isOpenRouter = (model: Model.Info, baseURL?: string): boolean => {
	const effective = (baseURL ?? model.api?.url ?? model.baseUrl)?.trim();
	if (effective) return isOpenRouterUrl(effective);
	return model.provider.id === "openrouter";
};

const defaults = (model: Model.Info, baseURL?: string): Record<string, string> | undefined =>
	isOpenRouter(model, baseURL)
		? {
				"HTTP-Referer": "https://codework.sh",
				"X-OpenRouter-Title": "CodeWork",
				"X-OpenRouter-Categories": "cli-agent,personal-agent",
			}
		: undefined;

export const withAttribution = (model: Model.Info, baseURL?: string): Model.Info => {
	const headers = defaults(model, baseURL);
	return headers === undefined ? model : { ...model, headers: { ...headers, ...model.headers } };
};
