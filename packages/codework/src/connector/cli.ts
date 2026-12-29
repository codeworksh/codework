/* @effect-diagnostics nodeBuiltinImport:off -- local identity key for the selected CLI login. */
import { createHash } from "node:crypto";
import { JsonGitHubCopilotAuthStorage } from "@codeworksh/aikit/oauth/github/copilot";
import {
	getOpenAICodexAccountEmail,
	getOpenAICodexAccountPlan,
	JsonOpenAICodexAuthStorage,
	OpenAICodexOAuthClient,
} from "@codeworksh/aikit/oauth/openai/codex";
import { Actor } from "@codeworksh/schema/actor";
import { AuthRequiredError, type ConnectionSummary, type ConnectorSpec, formatUid } from "@codeworksh/schema/connector";
import { Effect } from "effect";
import type { ConnectionsDb, ConnectionRow, StoredOAuthSecret } from "./db.ts";

export const codexDetails = (secret: StoredOAuthSecret) => {
	const email = getOpenAICodexAccountEmail(secret.accessToken);
	const plan = getOpenAICodexAccountPlan(secret.accessToken);
	return { accountLabel: email ?? secret.accountLabel ?? "Personal account", plan };
};

export const cliLogins = (db: ConnectionsDb, authFile: string | undefined) => {
	const file = authFile === undefined ? {} : { path: authFile };
	const codex = new OpenAICodexOAuthClient({ storage: new JsonOpenAICodexAuthStorage(file) });
	const copilot = new JsonGitHubCopilotAuthStorage(file);
	const read = Effect.fn("Connector.cliLogin")(function* (
		spec: ConnectorSpec,
		actor: Actor.ActorRef,
		rows: readonly ConnectionRow[],
		now: number,
	) {
		if (!Actor.isRoot(actor)) return undefined;
		let secret: StoredOAuthSecret;
		if (spec.id === "com.openai.codex" && spec.capabilities.provider?.providerId === "openai-codex") {
			const login = yield* Effect.promise(() => codex.storage.get());
			if (!login?.access) return undefined;
			secret = {
				type: "oauth",
				accessToken: login.access,
				accountId: login.accountId,
				expiresAt: login.expires,
				refreshToken: login.refresh,
			};
		} else if (spec.id === "com.github.copilot" && spec.capabilities.provider?.providerId === "github-copilot") {
			const login = yield* Effect.promise(() => copilot.get());
			if (!login?.access || "accountId" in login) return undefined;
			secret = {
				type: "oauth",
				accessToken: login.access,
				enterpriseUrl: login.enterpriseUrl,
				apiEndpoint: login.apiEndpoint,
				availableModelIds: login.availableModelIds,
			};
		} else return undefined;

		// Earlier builds copied auth.json into the vault. Don't offer the very same login twice.
		for (const row of rows) {
			if (row.authType !== "oauth" || !row.enabled) continue;
			const stored = db.getCredential(
				row.id,
				row.ownership === "personal" ? "user" : "app",
				row.ownership === "personal" ? actor.id : actor.scope,
			)?.secret;
			if (
				stored?.type === "oauth" &&
				(stored.accessToken === secret.accessToken ||
					(secret.refreshToken && stored.refreshToken === secret.refreshToken))
			)
				return undefined;
		}
		const isCodex = spec.id === "com.openai.codex";
		const { accountLabel, plan } = isCodex
			? codexDetails(secret)
			: { accountLabel: secret.enterpriseUrl ?? "github.com", plan: undefined };
		// A new login must not inherit another account's priority. Codex rotates its tokens; Copilot keeps its user token.
		const identity = createHash("sha256")
			.update(isCodex ? `${secret.accountId ?? ""}:${accountLabel}` : secret.accessToken)
			.digest("hex");
		const preferred = db.cliDefault(actor.scope, spec.id) === identity;
		let uid = formatUid(spec.id, "cli");
		for (let n = 2; rows.some((row) => row.uid === uid); n++) uid = formatUid(spec.id, `cli-${n}`);
		const summary: ConnectionSummary = {
			id: `cli:${spec.id}`,
			uid,
			connectorId: spec.id,
			workspaceId: actor.scope,
			label: spec.name,
			source: "catalog",
			kinds: spec.kinds,
			authType: "oauth",
			ownership: "personal",
			enabled: true,
			isDefault: preferred,
			status:
				secret.expiresAt !== undefined && secret.expiresAt <= now && !secret.refreshToken ? "expired" : "active",
			sourceLabel: "CLI",
			cliLogin: true,
			...(accountLabel ? { accountLabel } : {}),
			...(plan ? { plan } : {}),
			...(secret.expiresAt !== undefined && secret.expiresAt > 0 ? { expiresAt: secret.expiresAt } : {}),
			allowedHosts: spec.allowedHosts,
			config: {},
			readOnly: true,
			createdAt: 0,
			updatedAt: 0,
		};
		return { summary, identity, secret, preferred };
	});
	const refresh = Effect.fn("Connector.cliRefresh")(function* (summary: ConnectionSummary) {
		const fallbackMessage = "Sign in again with codework auth login openai-codex";
		const authError = (message: string) =>
			new AuthRequiredError({
				connectionId: summary.id,
				connectorId: summary.connectorId,
				uid: summary.uid,
				reason: "expired",
				message,
			});
		const login = yield* Effect.tryPromise({
			try: (signal) => codex.getCredentials({ signal }),
			catch: (cause) =>
				authError(cause instanceof Error && cause.message.trim().length > 0 ? cause.message : fallbackMessage),
		});
		if (!login) return yield* authError(fallbackMessage);
		return {
			type: "oauth" as const,
			accessToken: login.access,
			accountId: login.accountId,
			expiresAt: login.expires,
		};
	});
	const dispose = Effect.promise(() => codex.dispose());
	return { read, refresh, dispose };
};
