/** Where a provider's API key may come from: its catalog `key` and `env` variable names. */
export type ApiKeyProvider = {
	env?: string[];
	key?: string;
};

export function mergeHeaders(
	...headerSources: (Record<string, string | null> | undefined)[]
): Record<string, string | null> {
	const merged: Record<string, string | null> = {};
	for (const headers of headerSources) {
		if (headers) {
			Object.assign(merged, headers);
		}
	}
	return merged;
}

/** The provider's API key and env var name from the environment, checking its `key` then each `env` name. */
export function getEnvApiKeyMatch(provider: ApiKeyProvider): { name: string; value: string } | undefined {
	if (typeof process === "undefined") return;

	const candidates = [provider.key, ...(provider.env ?? [])].filter((name): name is string => Boolean(name));
	for (const name of candidates) {
		const value = process.env[name];
		if (value) return { name, value };
	}
}

/** The provider's API key from the environment, checking its `key` then each `env` name. */
export function getEnvApiKey(provider: ApiKeyProvider): string | undefined {
	return getEnvApiKeyMatch(provider)?.value;
}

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
export function isGoogleApisHost(url: string | undefined): boolean {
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

export function formatThrownError(error: unknown): string {
	if (error instanceof Error) {
		return error.stack || error.message || error.name;
	}
	if (typeof error === "string") {
		return error;
	}
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}
