import { defineConfig } from "vite-plus";

export default defineConfig({
	pack: {
		// Every subpath in `exports`, so a consumer loads only the modules it imports.
		entry: [
			"src/actor.ts",
			"src/common.ts",
			"src/connector.ts",
			"src/daemon.ts",
			"src/door.ts",
			"src/event.ts",
			"src/forwarded.ts",
			"src/host.ts",
			"src/host/envelope.ts",
			"src/host/part.ts",
			"src/host/principal.ts",
			"src/host/records.ts",
			"src/ids.ts",
			"src/iroh.ts",
			"src/jws.ts",
			"src/location.ts",
			"src/machine.ts",
			"src/mcp.ts",
			"src/model.ts",
			"src/pairing.ts",
			"src/project.ts",
			"src/relay.ts",
			"src/repo.ts",
			"src/sandbox/driver.ts",
			"src/sandbox/errors.ts",
			"src/sandbox/instance.ts",
			"src/session.ts",
			"src/settings.ts",
			"src/shell.ts",
			"src/space.ts",
			"src/thread.ts",
			"src/usage.ts",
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
});
