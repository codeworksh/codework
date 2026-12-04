/** The page a browser gets at `/`: Relay is an API, so it only says what this host is. */
export const home = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>CodeWork Relay</title>
<style>
	:root { --bg: #000; --fg: #d4d4d4; --dim: #6b6b6b; --line: #1f1f1f; --accent: #4ade80; }
	* { box-sizing: border-box; }
	html, body { margin: 0; background: var(--bg); color: var(--fg); }
	body {
		font: 14px/1.7 ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
		-webkit-font-smoothing: antialiased;
		padding: 12vh 16px 64px;
	}
	main { max-width: 640px; margin: 0 auto; }
	h1 { font-size: 14px; font-weight: 600; margin: 0; display: flex; justify-content: space-between; gap: 16px; }
	.ok { color: var(--accent); font-weight: 400; }
	hr { border: 0; border-top: 1px solid var(--line); margin: 16px 0 24px; }
	p { margin: 0 0 32px; }
	.dim { color: var(--dim); }
	.prompt { color: var(--accent); user-select: none; }
	a { color: var(--fg); text-decoration: underline; text-decoration-color: var(--dim); text-underline-offset: 3px; }
	a:hover { text-decoration-color: var(--fg); }
	footer { color: var(--dim); }
</style>
</head>
<body>
<main>
	<h1><span>codework relay</span><span class="ok">● up</span></h1>
	<hr>
	<p><span class="prompt">$ </span>curl https://relay.codework.sh/v1/me<br><span class="dim">{"_tag":"Relay.Unauthorized", ...}</span></p>
	<footer><a href="https://codework.sh">codework.sh</a> · <a href="https://github.com/codeworksh/codework/tree/canary/infra/relay">source</a> · MIT</footer>
</main>
</body>
</html>
`;
