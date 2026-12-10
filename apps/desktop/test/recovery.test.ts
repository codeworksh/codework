import { describe, expect, it } from "vite-plus/test";
import { RELEASES_URL, reinstallUrl, resolveRecoveryOffer } from "../src/recovery-offer.ts";
import {
	initialUpdateState,
	onCheckFailure,
	onDownloadComplete,
	onDownloadFailure,
	onDownloadProgress,
	onInstallFailure,
	onNoUpdate,
	onUpdateAvailable,
	type UpdateState,
} from "../src/update-state.ts";

const enabledState = (overrides: Partial<UpdateState> = {}): UpdateState => ({
	...initialUpdateState("0.6.0", "latest"),
	enabled: true,
	status: "idle",
	...overrides,
});

describe("resolveRecoveryOffer", () => {
	it("returns Checking while an enabled updater is idle or checking", () => {
		expect(resolveRecoveryOffer(enabledState({ status: "idle" }), "0.5.0")).toEqual({ _tag: "Checking" });
		expect(resolveRecoveryOffer(enabledState({ status: "checking" }), "0.5.0")).toEqual({ _tag: "Checking" });
	});

	it("returns Downloading with progress while an update is downloading", () => {
		const state = onDownloadProgress(onUpdateAvailable(enabledState(), "0.6.1", "2026-01-01T00:00:00Z"), 42);
		expect(resolveRecoveryOffer(state, "0.5.0")).toEqual({
			_tag: "Downloading",
			version: "0.6.1",
			percent: 42,
		});
	});

	it("prefers an available or downloaded update and surfaces download/install failure messages", () => {
		const available = onUpdateAvailable(enabledState(), "0.6.1", "2026-01-01T00:00:00Z");
		expect(resolveRecoveryOffer(available, "0.5.0")).toEqual({ _tag: "Update", version: "0.6.1" });

		const downloadFailed = onDownloadFailure(available, "Not enough disk space to download the update.");
		expect(resolveRecoveryOffer(downloadFailed, "0.5.0")).toEqual({
			_tag: "Update",
			version: "0.6.1",
			error: "Not enough disk space to download the update.",
			errorContext: "download",
		});

		const installFailed = onInstallFailure(
			onDownloadComplete(available, "0.6.1"),
			"Permission denied while updating.",
		);
		expect(resolveRecoveryOffer(installFailed, "0.5.0")).toEqual({
			_tag: "Update",
			version: "0.6.1",
			error: "Permission denied while updating.",
			errorContext: "install",
		});
	});

	it("skips a version that already failed to apply and falls back to Reinstall or Releases", () => {
		const state = onUpdateAvailable(enabledState({ notAppliedVersion: "0.6.1" }), "0.6.1", "2026-01-01T00:00:00Z");
		expect(resolveRecoveryOffer(state, "0.5.9")).toEqual({ _tag: "Reinstall", version: "0.5.9" });
		expect(resolveRecoveryOffer(state, "0.6.0")).toEqual({ _tag: "Releases" });
		expect(resolveRecoveryOffer(state, null)).toEqual({ _tag: "Releases" });
	});

	it("surfaces CheckFailed with error feedback and rollback fallback when update check fails", () => {
		const failed = onCheckFailure(
			enabledState(),
			"Could not reach the update server. Check your connection and try again.",
			"2026-01-01T00:00:00Z",
		);
		expect(resolveRecoveryOffer(failed, "0.5.9")).toEqual({
			_tag: "CheckFailed",
			error: "Could not reach the update server. Check your connection and try again.",
			fallbackVersion: "0.5.9",
		});
		expect(resolveRecoveryOffer(failed, "0.6.0")).toEqual({
			_tag: "CheckFailed",
			error: "Could not reach the update server. Check your connection and try again.",
			fallbackVersion: null,
		});
	});

	it("falls back to Reinstall then Releases when up-to-date or disabled", () => {
		const upToDate = onNoUpdate(enabledState(), "2026-01-01T00:00:00Z");
		expect(resolveRecoveryOffer(upToDate, "0.5.9")).toEqual({ _tag: "Reinstall", version: "0.5.9" });
		expect(resolveRecoveryOffer(upToDate, "0.6.0")).toEqual({ _tag: "Releases" });

		const disabled = initialUpdateState("0.6.0", "local");
		expect(resolveRecoveryOffer(disabled, "0.5.9")).toEqual({ _tag: "Reinstall", version: "0.5.9" });
		expect(resolveRecoveryOffer(disabled, null)).toEqual({ _tag: "Releases" });
	});
});

describe("reinstallUrl", () => {
	it("maps release channels to their published GitHub release tags", () => {
		expect(reinstallUrl("0.6.0", "latest")).toBe(`${RELEASES_URL}/tag/desktop@v0.6.0`);
		expect(reinstallUrl("0.6.0-canary.42", "latest")).toBe(RELEASES_URL);
		expect(reinstallUrl("0.6.0-dev.12", "dev")).toBe(`${RELEASES_URL}/tag/devel`);
		expect(reinstallUrl("0.6.0-canary.42", "canary")).toBe(`${RELEASES_URL}/tag/nightly`);
		expect(reinstallUrl("0.6.0", "local")).toBe(RELEASES_URL);
	});
});
