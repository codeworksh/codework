/**
 * Terminal affordances an interactive OAuth login needs: open the
 * authorization URL, read a pasted code back, and the page the browser
 * shows after the callback.
 *
 * Shared so the aikit CLI and anything built on these flows behave the same —
 * they previously kept private copies, and the copies drifted.
 */

import dedent from "dedent";

/**
 * Open a URL in the platform browser.
 *
 * `spawn` reports a missing launcher asynchronously, as an `error` event rather
 * than a throw or a rejected promise, so an unhandled one takes the process
 * down — on a box without `xdg-open`, printing a URL would become a crash.
 * `onError` receives that instead.
 */
export async function openBrowser(url: string, onError?: (error: Error) => void): Promise<void> {
	const { spawn } = await import("node:child_process");
	const command =
		process.platform === "darwin"
			? { file: "open", args: [url] }
			: process.platform === "win32"
				? { file: "cmd", args: ["/c", "start", "", url] }
				: { file: "xdg-open", args: [url] };

	const child = spawn(command.file, command.args, { detached: true, stdio: "ignore" });
	child.on("error", (error) => onError?.(error));
	child.unref();
}

/** Read one line from stdin, prompting on stdout. Closes cleanly if `signal` aborts. */
export async function promptLine(message: string, options: { signal?: AbortSignal | undefined } = {}): Promise<string> {
	const { createInterface } = await import("node:readline/promises");
	const readline = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return await readline.question(`${message} `, options.signal ? { signal: options.signal } : {});
	} finally {
		readline.close();
	}
}

function oauthPage(options: {
	ok: boolean;
	title: string;
	heading: string;
	message: string;
	details?: string;
}): string {
	const escapeHtml = (value: string) =>
		value
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;")
			.replaceAll("'", "&#39;");
	const details = options.details ? escapeHtml(options.details) : undefined;
	const icon = options.ok
		? `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.5 10.5L8.25 14.25L15.5 6.25" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`
		: `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5.75 5.75L14.25 14.25M14.25 5.75L5.75 14.25" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>`;
	const tone = options.ok ? "light-dark(#16a34a, #4cb782)" : "light-dark(#dc2626, #eb5757)";

	return dedent`
	<!doctype html>
	<html lang="en">
	<head>
		<meta charset="utf-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1" />
		<title>${escapeHtml(options.title)}</title>
		<style>
			:root {
				color-scheme: light dark;
				--bg: light-dark(#f9f9fa, #09090a);
				--ink: light-dark(#1b1b1b, #f7f8f8);
				--muted: light-dark(#5e5e60, #959597);
				--edge: light-dark(#e2e2e2, #212224);
				--tone: ${tone};
			}
			* { box-sizing: border-box; }
			body {
				margin: 0;
				min-height: 100dvh;
				display: grid;
				place-items: center;
				padding: 24px 24px 8vh;
				background: var(--bg);
				color: var(--ink);
				font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
				-webkit-font-smoothing: antialiased;
				text-align: center;
			}
			main { width: 100%; max-width: 360px; display: flex; flex-direction: column; align-items: center; }
			.mark { color: var(--tone); margin-bottom: 14px; display: grid; place-items: center; }
			h1 { margin: 0 0 6px; font-size: 17px; font-weight: 560; letter-spacing: -0.02em; line-height: 1.3; text-wrap: balance; }
			p { margin: 0; font-size: 13.5px; line-height: 1.55; color: var(--muted); text-wrap: balance; }
			.details { margin-top: 16px; padding-top: 12px; width: 100%; border-top: 1px solid var(--edge); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); white-space: pre-wrap; word-break: break-word; }
		</style>
	</head>
	<body>
		<main>
			<div class="mark">${icon}</div>
			<h1>${escapeHtml(options.heading)}</h1>
			<p>${escapeHtml(options.message)}</p>
			${details ? `<p class="details">${details}</p>` : ""}
		</main>
	</body>
	</html>
	`;
}

/** The browser page an OAuth callback answers with after a sign-in. */
export function oauthSuccessHtml(message: string): string {
	return oauthPage({
		ok: true,
		title: "Connected to CodeWork",
		heading: "Connected to CodeWork",
		message,
	});
}

/** The browser page an OAuth callback answers with when a sign-in failed. */
export function oauthErrorHtml(message: string, details?: string): string {
	return oauthPage({
		ok: false,
		title: "Authentication failed",
		heading: "Authentication failed",
		message,
		...(details !== undefined && { details }),
	});
}
