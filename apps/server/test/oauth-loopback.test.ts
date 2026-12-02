/* @effect-diagnostics asyncFunction:off -- vitest test bodies are async. */
/* @effect-diagnostics preferSchemaOverJson:off -- test artifacts serialize plain JSON. */
import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import { acquireLoopback } from "../src/oauth-loopback.ts";

it("desktop oauth loopback enforces per-server paths, preserves localhost rewrites, and escapes error HTML", async () => {
	const artifact = await Effect.gen(function* () {
		const loopback = yield* acquireLoopback({
			host: "127.0.0.1",
			redirectHost: "127.0.0.1",
			port: 0,
			path: "/oauth/callback",
		});
		const base = new URL(loopback.redirectUrl);

		// 1. Per-server path accepted and preserves full callback URL (code + state + iss)
		const perPath = "/oauth/callback/-zkQPH0u2sKR";
		const waitPer = loopback.wait("state-per", perPath);
		const perUrl = new URL(perPath, base);
		perUrl.searchParams.set("code", "code-per");
		perUrl.searchParams.set("state", "state-per");
		const perRes = yield* Effect.promise(() => fetch(perUrl.href));
		const perCallback = yield* waitPer;

		// 2. Wrong path with valid state is rejected
		const waitWrong = loopback.wait("state-wrong", perPath);
		const wrongUrl = new URL("/oauth/callback", base);
		wrongUrl.searchParams.set("code", "code-wrong");
		wrongUrl.searchParams.set("state", "state-wrong");
		const wrongRes = yield* Effect.promise(() => fetch(wrongUrl.href));
		const wrongErr = yield* waitWrong.pipe(Effect.flip);

		// 3. Clerk `127.0.0.1` -> `localhost` rewrite is preserved in observed callback URL
		const waitLocalhost = loopback.wait("state-local", "/oauth/callback");
		const localUrl = new URL("/oauth/callback", base);
		localUrl.hostname = "localhost";
		localUrl.searchParams.set("code", "code-local");
		localUrl.searchParams.set("state", "state-local");
		localUrl.searchParams.set("iss", "https://clerk.example");
		const localRes = yield* Effect.promise(() => fetch(localUrl.href));
		const localCallback = new URL(yield* waitLocalhost);

		// 4. Error description is HTML-escaped on the browser page
		const waitErr = loopback.wait("state-xss", "/oauth/callback");
		const xssUrl = new URL("/oauth/callback", base);
		xssUrl.searchParams.set("state", "state-xss");
		xssUrl.searchParams.set("error", "access_denied");
		xssUrl.searchParams.set("error_description", "<script>alert(1)</script>");
		const xssRes = yield* Effect.promise(() => fetch(xssUrl.href));
		const xssHtml = yield* Effect.promise(() => xssRes.text());
		const xssErr = yield* waitErr.pipe(Effect.flip);

		return {
			perStatus: perRes.status,
			perPath: new URL(perCallback).pathname,
			perCode: new URL(perCallback).searchParams.get("code"),
			wrongStatus: wrongRes.status,
			wrongErr,
			localStatus: localRes.status,
			localHost: localCallback.hostname,
			localIss: localCallback.searchParams.get("iss"),
			xssEscaped: !xssHtml.includes("<script>") && xssHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"),
			xssErr,
		};
	}).pipe(Effect.scoped, Effect.runPromise);

	expect(artifact.perStatus).toBe(200);
	expect(artifact.perPath).toBe("/oauth/callback/-zkQPH0u2sKR");
	expect(artifact.wrongStatus).toBe(400);
	expect(artifact.localHost).toBe("localhost");
	expect(artifact.localIss).toBe("https://clerk.example");
	expect(artifact.xssEscaped).toBe(true);
	await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/oauth-loopback.json");
});
