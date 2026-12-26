import { recommended } from "@effect/tsgo/oxlint-presets";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { configDefaults } from "vite-plus/test/config";

const ignoredPaths = [
	"dist/**",
	"**/dist/**",
	"node_modules/**",
	"**/node_modules/**",
	".pnpm-store/**",
	".zed/**",
	".idea/**",
	".vscode/**",
	".vercel/**",
	"**/.vercel/**",
];
const aliases = [
	// `@codeworksh/plugin` is the published plugin SDK; in this repo it resolves to source,
	// so a change to the contract is visible to the harness and the example plugins at once.
	{ find: /^@codeworksh\/plugin$/, replacement: fileURLToPath(new URL("../plugin/src/index.ts", import.meta.url)) },
	{
		find: /^@codeworksh\/plugin\/(.*)$/,
		replacement: fileURLToPath(new URL("../plugin/src/$1.ts", import.meta.url)),
	},
	{ find: /^@codeworksh\/schema\/(.*)$/, replacement: fileURLToPath(new URL("../schema/src/$1.ts", import.meta.url)) },
	{ find: "@codeworksh/harness/sandbox", replacement: fileURLToPath(new URL("src/sandbox.ts", import.meta.url)) },
	{
		find: "@codeworksh/aikit/modelgen",
		replacement: fileURLToPath(new URL("../aikit/src/modelgen.ts", import.meta.url)),
	},
	{
		find: "@codeworksh/aikit/failure",
		replacement: fileURLToPath(new URL("../aikit/src/llm/failure.ts", import.meta.url)),
	},
	{
		find: /^@codeworksh\/aikit\/(oauth\/.+)$/,
		replacement: fileURLToPath(new URL("../aikit/src/$1.ts", import.meta.url)),
	},
	{ find: "@codeworksh/aikit", replacement: fileURLToPath(new URL("../aikit/src/index.ts", import.meta.url)) },
	{ find: "@codeworksh/vt", replacement: fileURLToPath(new URL("../vt/src/index.ts", import.meta.url)) },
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
		entry: [
			"src/index.ts",
			"src/effect.ts",
			"src/sandbox.ts",
			"src/sandboxes/daytona/index.ts",
			"src/sandboxes/vercel/index.ts",
			"src/tool/image/worker.ts",
		],
		format: ["esm"],
		outDir: "dist/pack",
		copy: [{ from: "../vt/vendor/ghostty-vt.wasm", to: "dist/pack" }],
		deps: {
			alwaysBundle: ["@codeworksh/vt"],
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
		include: ["test/**/*.test.ts", "tests/**/*.test.ts"],
		exclude:
			process.env.CODEWORK_SANDBOX_E2E_REQUIRED === "1"
				? configDefaults.exclude
				: [...configDefaults.exclude, "test/**/*.e2e.test.ts"],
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
