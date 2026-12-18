import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vite-plus/test";

test.skipIf(process.platform === "win32")("desktop launcher reports a stopped startup task as a failure", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "codework-desktop-dev-"));
	try {
		for (const dir of ["desktop/scripts", "server", "web", "bin"]) {
			mkdirSync(path.join(root, dir), { recursive: true });
		}
		const launcher = path.join(root, "desktop/scripts/dev.mjs");
		copyFileSync(new URL("../scripts/dev.mjs", import.meta.url), launcher);
		// Fail the web task before it opens a port. The other tasks stay alive until the launcher stops them.
		writeFileSync(
			path.join(root, "bin/pnpm"),
			'#!/bin/sh\nif [ "$1" = run ]; then exit "$CODEWORK_TEST_WEB_EXIT"; fi\nexec sleep 30\n',
			{ mode: 0o755 },
		);

		const exits = [7, 0].map((webStatus) => {
			const result = spawnSync(process.execPath, [launcher], {
				env: {
					...process.env,
					PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
					CODEWORK_TEST_WEB_EXIT: String(webStatus),
				},
				encoding: "utf8",
				timeout: 5_000,
			});
			expect(result.error).toBeUndefined();
			expect(result.signal).toBeNull();
			return `Web task exited ${webStatus}, desktop launcher exited ${result.status}`;
		});
		await expect(`${exits.join("\n")}\n`).toMatchFileSnapshot("./__artifacts__/dev-startup-exit.txt");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
