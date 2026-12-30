/**
 * Shared helpers for OAuth credential modules: environment access, the
 * codework auth.json path, a cross-process locked JSON file store that
 * understands both flat credential files and per-provider maps, and a
 * process-wide tracker for in-flight OAuth token refreshes.
 */

export function readEnv(name: string): string | undefined {
	if (typeof process === "undefined") return undefined;
	return process.env[name];
}

function joinPath(...parts: string[]): string {
	return parts.filter(Boolean).join("/").replaceAll(/\/+/g, "/");
}

function expandHome(path: string): string {
	if (path === "~") return homeDirectory();
	if (path.startsWith("~/")) return joinPath(homeDirectory(), path.slice(2));
	return path;
}

function homeDirectory(): string {
	const home = readEnv("HOME") ?? readEnv("USERPROFILE");
	if (!home) {
		throw new Error("unable to resolve home directory for OAuth credential storage");
	}
	return home;
}

function codeworkHomeDirectory(): string {
	const override = readEnv("CODEWORK_HOME_DIR");
	if (override) return expandHome(override);
	return joinPath(homeDirectory(), ".codework");
}

function defaultAuthFilePath(): string {
	const authFile = readEnv("CODEWORK_CREDENTIALS");
	if (authFile) return expandHome(authFile);
	return joinPath(codeworkHomeDirectory(), "aikit", "auth.json");
}

export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate an external URL before opening or displaying it; only http(s) URLs are accepted. */
export function parseTrustedHttpUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
	return parsed.href;
}

/** Build an Error for an aborted signal, preserving non-default custom Error reasons. */
export function abortError(signal: AbortSignal, fallbackMessage: string): Error {
	if (signal.reason instanceof Error && signal.reason.name !== "AbortError") {
		return signal.reason;
	}
	return new Error(fallbackMessage);
}

/** Race a promise against an AbortSignal without leaving dangling listeners. */
export function raceWithAbortSignal<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
	fallbackMessage = "Operation cancelled",
): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(abortError(signal, fallbackMessage));

	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(abortError(signal, fallbackMessage));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

function sleepAbortable(ms: number, signal: AbortSignal | undefined, cancelMessage: string): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError(signal, cancelMessage));
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(abortError(signal!, cancelMessage));
		};
		const timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

const pendingOAuthRefreshes = new Set<Promise<void>>();

/** Register an already-started OAuth refresh+persist so graceful shutdown can await it. */
export function trackPendingOAuthRefresh(promise: Promise<unknown>): void {
	const settled = promise.then(
		() => undefined,
		() => undefined,
	);
	pendingOAuthRefreshes.add(settled);
	void settled.finally(() => {
		pendingOAuthRefreshes.delete(settled);
	});
}

/** Wait for all already-started OAuth refreshes and credential writes in this process to settle. */
export async function settlePendingOAuthRefreshes(): Promise<void> {
	while (pendingOAuthRefreshes.size > 0) {
		await Promise.all([...pendingOAuthRefreshes]);
	}
}

export type AuthStorageOperationOptions = {
	signal?: AbortSignal | undefined;
};

export type JsonAuthStorageOptions<T> = {
	path?: string;
	providerId: string;
	isCredentials: (value: unknown) => value is T;
};

const inProcessChains = new Map<string, Promise<unknown>>();
const LOCK_STALE_MS = 30_000;
const LOCK_MAX_DELAY_MS = 2_000;
const MAX_WIN32_EPERM_RETRIES = 5;

function retryableLockErrorCode(error: unknown): "ELOCKED" | "EPERM" | undefined {
	const code = isObject(error) ? error.code : undefined;
	if (code === "ELOCKED") return "ELOCKED";
	if (code === "EPERM" && process.platform === "win32") return "EPERM";
	return undefined;
}

async function resolveLockTargets(filePath: string): Promise<{
	canonicalPath: string;
	lockTargetDir: string;
	lockfilePath: string;
}> {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");
	const dir = path.dirname(filePath);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const realDir = await fs.realpath(dir);
	let canonicalPath: string;
	try {
		canonicalPath = await fs.realpath(filePath);
	} catch (error) {
		if (isObject(error) && error.code === "ENOENT") {
			canonicalPath = path.join(realDir, path.basename(filePath));
		} else {
			throw error;
		}
	}
	return {
		canonicalPath,
		lockTargetDir: path.dirname(canonicalPath),
		lockfilePath: `${canonicalPath}.lock`,
	};
}

async function acquireCrossProcessLock(
	lockTargetDir: string,
	lockfilePath: string,
	signal: AbortSignal | undefined,
	onCompromised: (error: Error) => void,
): Promise<() => Promise<void>> {
	const { default: lockfile } = await import("proper-lockfile");
	const deadline = Date.now() + LOCK_STALE_MS;
	let retry = 0;
	let epermRetries = 0;

	while (true) {
		if (signal?.aborted) throw abortError(signal, "Credential lock wait cancelled");
		let release: (() => Promise<void>) | undefined;
		try {
			release = await lockfile.lock(lockTargetDir, {
				lockfilePath,
				realpath: false,
				retries: 0,
				stale: LOCK_STALE_MS,
				onCompromised,
			});
		} catch (error) {
			if (signal?.aborted) throw abortError(signal, "Credential lock wait cancelled");
			const code = retryableLockErrorCode(error);
			const remainingMs = deadline - Date.now();
			if (!code || remainingMs <= 0) throw error;
			if (code === "EPERM" && ++epermRetries > MAX_WIN32_EPERM_RETRIES) throw error;
			const baseDelayMs = Math.min(10 * 2 ** retry, LOCK_MAX_DELAY_MS / 2);
			retry += 1;
			const delayMs = Math.min(Math.round(baseDelayMs * (1 + Math.random())), remainingMs);
			await sleepAbortable(delayMs, signal, "Credential lock wait cancelled");
			continue;
		}
		if (signal?.aborted) {
			await release().catch(() => undefined);
			throw abortError(signal, "Credential lock wait cancelled");
		}
		return release;
	}
}

/**
 * Provider-scoped credentials inside a shared JSON file.
 *
 * Reads tolerate three layouts: the whole file being the credentials, a
 * top-level `providerId` key, or `providers[providerId]`. Writes always take
 * the top-level key and leave unrelated entries untouched.
 *
 * Mutations (`set`, `clear`, `modify`) serialize in-process per canonical path
 * and cross-process via `proper-lockfile` so concurrent requests and processes
 * cannot clobber each other or double-refresh a rotating token.
 */
export class JsonAuthStorage<T> {
	readonly path: string;
	readonly providerId: string;
	private readonly isCredentials: (value: unknown) => value is T;

	constructor(options: JsonAuthStorageOptions<T>) {
		this.path = options.path ? expandHome(options.path) : defaultAuthFilePath();
		this.providerId = options.providerId;
		this.isCredentials = options.isCredentials;
	}

	async get(): Promise<T | undefined> {
		// A read falls through to the next credential source, so an unreadable
		// file is simply "no credentials here". A write must not: see readFile.
		const file = await this.readFile().catch(() => undefined);
		return this.extractCredentials(file);
	}

	async set(credentials: T, options?: AuthStorageOperationOptions): Promise<void> {
		await this.withFileLock(async (filePath, throwIfCompromised) => {
			const current = await this.readFile(filePath);
			throwIfCompromised();
			const next = isObject(current) && !this.isCredentials(current) ? current : {};
			next[this.providerId] = credentials;
			await this.writeFile(next, filePath);
			throwIfCompromised();
		}, options);
	}

	async clear(options?: AuthStorageOperationOptions): Promise<void> {
		await this.withFileLock(async (filePath, throwIfCompromised) => {
			const current = await this.readFile(filePath);
			if (!current) return;

			throwIfCompromised();
			if (this.isCredentials(current)) {
				await this.writeFile({}, filePath);
				throwIfCompromised();
				return;
			}

			delete current[this.providerId];
			const providers = current.providers;
			if (isObject(providers)) delete providers[this.providerId];
			await this.writeFile(current, filePath);
			throwIfCompromised();
		}, options);
	}

	/**
	 * Serialized read-modify-write under both the in-process and cross-process
	 * locks. `options.signal` cancels only waiting for the lock; once `fn` runs,
	 * any returned credentials are persisted before releasing the lock.
	 * Returning `undefined` leaves the file untouched and resolves with the
	 * current stored credentials.
	 */
	async modify(
		fn: (current: T | undefined) => Promise<T | undefined>,
		options?: AuthStorageOperationOptions,
	): Promise<T | undefined> {
		return this.withFileLock(async (filePath, throwIfCompromised) => {
			const currentFile = await this.readFile(filePath);
			const current = this.extractCredentials(currentFile);
			const updated = await fn(current);
			if (updated === undefined) return current;

			throwIfCompromised();
			const next = isObject(currentFile) && !this.isCredentials(currentFile) ? currentFile : {};
			next[this.providerId] = updated;
			await this.writeFile(next, filePath);
			throwIfCompromised();
			return updated;
		}, options);
	}

	private extractCredentials(file: AuthFile | undefined): T | undefined {
		if (!file) return undefined;
		if (this.isCredentials(file)) return file;

		const direct = file[this.providerId];
		if (this.isCredentials(direct)) return direct;

		const providers = file.providers;
		const nested = isObject(providers) ? providers[this.providerId] : undefined;
		if (this.isCredentials(nested)) {
			return nested;
		}
		return undefined;
	}

	private async withFileLock<R>(
		fn: (filePath: string, throwIfCompromised: () => void) => Promise<R>,
		options?: AuthStorageOperationOptions,
	): Promise<R> {
		const signal = options?.signal;
		if (signal?.aborted) throw abortError(signal, "Credential lock wait cancelled");

		const { canonicalPath, lockTargetDir, lockfilePath } = await resolveLockTargets(this.path);
		if (signal?.aborted) throw abortError(signal, "Credential lock wait cancelled");

		const previous = inProcessChains.get(canonicalPath) ?? Promise.resolve();
		const queued = (async (): Promise<R> => {
			await previous.catch(() => undefined);
			if (signal?.aborted) throw abortError(signal, "Credential lock wait cancelled");

			let release: (() => Promise<void>) | undefined;
			let compromised = false;
			let compromisedError: Error | undefined;
			const throwIfCompromised = () => {
				if (compromised) {
					throw compromisedError ?? new Error("OAuth credential storage lock was compromised");
				}
			};

			try {
				release = await acquireCrossProcessLock(lockTargetDir, lockfilePath, signal, (error) => {
					compromised = true;
					compromisedError = error;
				});
				throwIfCompromised();
				if (signal?.aborted) throw abortError(signal, "Credential lock wait cancelled");
				return await fn(canonicalPath, throwIfCompromised);
			} finally {
				if (release) {
					await release().catch(() => undefined);
				}
			}
		})();

		const tail = queued.catch(() => undefined);
		inProcessChains.set(canonicalPath, tail);
		void tail.then(() => {
			if (inProcessChains.get(canonicalPath) === tail) {
				inProcessChains.delete(canonicalPath);
			}
		});

		return raceWithAbortSignal(queued, signal, "Credential lock wait cancelled");
	}

	/**
	 * Undefined means the file is genuinely absent or holds no credential map.
	 * Anything else -- unparseable JSON, a permission error -- throws, because
	 * `set`, `clear`, and `modify` rewrite the whole file: treating an
	 * unreadable file as empty would drop every other provider's credentials on
	 * the next login.
	 */
	private async readFile(filePath: string = this.path): Promise<AuthFile | undefined> {
		const fs = await import("node:fs/promises");
		let text: string;
		try {
			text = await fs.readFile(filePath, "utf8");
		} catch (error) {
			if (isObject(error) && error.code === "ENOENT") return undefined;
			throw error;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new Error(
				`credentials file ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return isObject(parsed) ? parsed : undefined;
	}

	private async writeFile(value: AuthFile, filePath: string = this.path): Promise<void> {
		const fs = await import("node:fs/promises");
		const path = await import("node:path");
		await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
		const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
		try {
			await fs.writeFile(tempPath, `${JSON.stringify(value, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
			await fs.chmod(tempPath, 0o600);
			await fs.rename(tempPath, filePath);
		} catch (error) {
			await fs.unlink(tempPath).catch(() => undefined);
			throw error;
		}
	}
}

type AuthFile = Record<string, unknown>;
