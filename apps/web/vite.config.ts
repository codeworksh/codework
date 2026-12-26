import { tanstackRouter } from "@tanstack/router-plugin/vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		// The desktop app signs everyone in, so a dev server or build without Clerk's key stops here rather
		// than start an app that can't. Tests load this config too, and need no key.
		{
			name: "codework:require-clerk-key",
			configResolved(config) {
				if (config.mode === "test") return;
				const key: unknown = config.env.CLERK_PUBLISHABLE_KEY;
				if (typeof key !== "string" || key.trim() === "") {
					throw new Error(
						`CLERK_PUBLISHABLE_KEY is not set. Add it to ${fileURLToPath(new URL("../../.env.local", import.meta.url))}, or export it, and start again.`,
					);
				}
				const rawRelay: unknown = config.env.CODEWORK_RELAY_URL;
				const relayUrl =
					typeof rawRelay === "string" && rawRelay.trim() !== ""
						? rawRelay.trim().replace(/\/+$/, "")
						: "https://relay.codework.sh";
				if (
					config.command === "build" &&
					relayUrl === "https://relay.codework.sh" &&
					key.trim().startsWith("pk_test_")
				) {
					throw new Error(
						"Refusing to build against production Relay (https://relay.codework.sh) with a Clerk development key (pk_test_*). Set CLERK_PUBLISHABLE_KEY to the production publishable key (pk_live_*).",
					);
				}
			},
		},
		// Guard production builds against circular ES chunk graphs that cause runtime TDZ crashes or bloat.
		{
			name: "codework:chunk-cycle-guard",
			generateBundle(_options, bundle) {
				const graph = new Map<string, readonly string[]>();
				for (const [fileName, output] of Object.entries(bundle)) {
					if (output.type === "chunk") {
						graph.set(fileName, output.imports);
					}
				}
				const visited = new Set<string>();
				const stack = new Set<string>();
				const cycles: string[] = [];
				const visit = (node: string, trail: string[]) => {
					if (stack.has(node)) {
						const start = trail.indexOf(node);
						cycles.push([...trail.slice(start), node].join(" -> "));
						return;
					}
					if (visited.has(node)) return;
					visited.add(node);
					stack.add(node);
					for (const next of graph.get(node) ?? []) {
						if (graph.has(next)) visit(next, [...trail, next]);
					}
					stack.delete(node);
				};
				for (const node of graph.keys()) {
					if (!visited.has(node)) visit(node, [node]);
				}
				if (cycles.length > 0) {
					this.warn(`Circular chunk imports detected (${cycles.length}):\n  ${cycles.slice(0, 5).join("\n  ")}`);
				}
			},
		},
		// Route components load as split chunks so feature code stays out of the
		// cold-start payload; the router prefetches them on navigation intent.
		tanstackRouter({ autoCodeSplitting: true }),
		react({ compiler: true }),
		tailwindcss(),
	],
	// App imports use "@/", and @codeworksh/schema resolves to source; tsconfig.json declares the same.
	resolve: {
		alias: [
			{ find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
			{
				find: /^@codeworksh\/schema\/(.*)$/,
				replacement: fileURLToPath(new URL("../../packages/schema/src/$1.ts", import.meta.url)),
			},
			{
				find: /^@codeworksh\/vt\/wasm(\?.*)?$/,
				replacement: `${fileURLToPath(new URL("../../packages/vt/vendor/ghostty-vt.wasm", import.meta.url))}$1`,
			},
			{
				find: /^@codeworksh\/vt$/,
				replacement: fileURLToPath(new URL("../../packages/vt/src/index.ts", import.meta.url)),
			},
		],
	},
	// The repo root's .env.local supplies the Clerk publishable key and, in development, the relay URL.
	// The prefixes admit only those public values, never CLERK_SECRET_KEY or any other secret.
	envDir: fileURLToPath(new URL("../..", import.meta.url)),
	envPrefix: ["VITE_", "CLERK_PUBLISHABLE_KEY", "CODEWORK_RELAY_URL"],
	// The diff highlighter's worker loads grammars on demand, which a classic worker bundle cannot split.
	worker: { format: "es" },
	// Pinned so the desktop shell can proxy to a fixed address; `localhost`
	// may bind IPv6-only, which Electron's 127.0.0.1 lookup then misses.
	server: {
		host: "127.0.0.1",
		port: 5173,
		strictPort: true,
		warmup: {
			clientFiles: [
				"./src/main.tsx",
				"./src/shell/shell.tsx",
				"./src/widgets/session/view.tsx",
				"./src/widgets/session/markdown.tsx",
			],
		},
	},
});
