import { defineConfig } from "bumpp";

// Release config for @codeworksh/schema, loaded automatically by `bumpp`.
// Pushing and publishing stay manual so prerelease validation can happen first.
export default defineConfig({
	tag: "schema@v%s",
	commit: "release: schema@v%s",
	push: false,
});
