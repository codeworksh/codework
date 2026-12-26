import { fileURLToPath } from "node:url";
import { recommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "vite-plus";

const ignoredPaths = ["dist/**", "**/dist/**", "node_modules/**", "**/node_modules/**", ".pnpm-store/**"];
const aliases = [
	{
		find: "@codeworksh/aikit/modelgen",
		replacement: fileURLToPath(new URL("../aikit/src/modelgen.ts", import.meta.url)),
	},
	{
		find: "@codeworksh/aikit/failure",
		replacement: fileURLToPath(new URL("../aikit/src/llm/failure.ts", import.meta.url)),
	},
	{ find: "@codeworksh/aikit", replacement: fileURLToPath(new URL("../aikit/src/index.ts", import.meta.url)) },
	{ find: /^@codeworksh\/schema\/(.*)$/, replacement: fileURLToPath(new URL("../schema/src/$1.ts", import.meta.url)) },
];

export default defineConfig({
	resolve: {
		alias: aliases,
	},
	run: {
		tasks: {
			// tsconfig resolves aikit and schema through their generated declarations.
			typecheck: {
				command: "tsc --noEmit",
				dependsOn: ["@codeworksh/aikit#build", "@codeworksh/schema#build"],
				cache: false,
			},
		},
	},
	pack: {
		// Every subpath in `exports`. A plugin author imports one or two of these; the harness
		// imports most of them, which is the point — both sides load the same modules.
		entry: [
			"src/connector.ts",
			"src/event.ts",
			"src/index.ts",
			"src/location.ts",
			"src/plugin.ts",
			"src/plugin/daemon.ts",
			"src/plugin/mcp.ts",
			"src/plugin/prompt.ts",
			"src/plugin/section.ts",
			"src/plugin/tool.ts",
			"src/posix.ts",
			"src/sandbox.ts",
			"src/sandbox/driver.ts",
			"src/sandbox/errors.ts",
			"src/sandbox/filesystem.ts",
			"src/sandbox/io.ts",
			"src/sandbox/pty.ts",
			"src/sandbox/resource.ts",
			"src/sandbox/shell.ts",
			"src/schema.ts",
			"src/settings.ts",
			"src/tool.ts",
			"src/tool/error.ts",
			"src/tool/progress.ts",
		],
		format: ["esm"],
		outDir: "dist/pack",
		deps: {
			dts: {
				neverBundle: true,
			},
		},
		sourcemap: true,
		clean: true,
		dts: {
			resolver: "oxc",
			tsconfig: "../../tsconfig.pack.json",
		},
	},
	test: {
		include: ["test/**/*.test.ts"],
	},
	lint: {
		...recommended,
		ignorePatterns: ignoredPaths,
		options: {
			...recommended.options,
			typeAware: true,
			typeCheck: true,
		},
	},
	fmt: {
		ignorePatterns: ignoredPaths,
		printWidth: 120,
		useTabs: true,
		tabWidth: 3,
		sortPackageJson: true,
	},
});
