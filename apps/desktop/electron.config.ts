import { existsSync } from "node:fs";
import type { Configuration } from "electron-builder";

// One identity per channel, so channels install side by side with their own data. The version
// is the run's, passed by scripts/package.mjs.
const CHANNELS = {
	latest: {
		productName: "CodeWork",
		appId: "sh.codework.desktop",
		packageName: "codework-desktop",
		updateUrl: "https://github.com/codeworksh/codework/releases/download/desktop-latest",
	},
	dev: {
		productName: "CodeWork(Dev)",
		appId: "sh.codework.desktop.dev",
		packageName: "codework-desktop-dev",
		updateUrl: "https://github.com/codeworksh/codework/releases/download/devel",
	},
	canary: {
		productName: "CodeWork(Canary)",
		appId: "sh.codework.desktop.canary",
		packageName: "codework-desktop-canary",
		updateUrl: "https://github.com/codeworksh/codework/releases/download/nightly",
	},
} as const;

const channel = process.env.CODEWORK_CHANNEL;
if (channel !== "latest" && channel !== "dev" && channel !== "canary") {
	throw new Error(`CODEWORK_CHANNEL must be latest, dev or canary, not ${channel}`);
}
const { productName, appId, packageName, updateUrl } = CHANNELS[channel];

// A Developer ID certificate, from CSC_LINK in CI or CSC_NAME in the local keychain, signs with the
// hardened runtime, and the APPLE_API_* key notarizes. Without one the app is signed ad hoc, which
// Apple silicon needs to run it, and a downloaded build needs its quarantine flag removed.
const signed = Boolean(process.env.CSC_LINK || process.env.CSC_NAME);

export default {
	appId,
	productName,
	// The same name on every channel; the release a file sits in says which channel it is.
	artifactName: "codework-desktop-${os}-${arch}.${ext}",
	// Nothing native to rebuild: the app server uses node:sqlite.
	npmRebuild: false,
	// The app is in English, so Chromium's other locales are left out of every installer.
	electronLanguages: ["en-US"],
	copyright: "Copyright © CodeWork",
	directories: { output: "dist", buildResources: "resources" },
	protocols: [{ name: "CodeWork", schemes: ["codework"] }],
	// appId too: on Windows the app takes it as its AppUserModelID, the one the installer gives its shortcuts.
	// channel: the app keeps its data in the CodeWork home under desktop/<channel>.
	extraMetadata: { name: packageName, productName, appId, channel, homepage: "https://www.codework.sh" },
	// The app is its two bundles and its icon; Electron is the only dependency, and it is the runtime.
	files: ["out/*.cjs", "resources/icon.png", "package.json"],
	// The app server runs as its own process from Resources, so it sits outside the asar archive.
	// Optional native addons (such as @number0/iroh) are staged beside it in server/node_modules.
	extraResources: [
		{ from: "../server/dist/index.mjs", to: "server/index.mjs" },
		...(existsSync(new URL("../server/dist/node_modules", import.meta.url))
			? [{ from: "../server/dist/node_modules", to: "server/node_modules" }]
			: []),
		{ from: "../web/dist", to: "web" },
	],
	mac: {
		target: [
			{ target: "dmg", arch: "arm64" },
			{ target: "zip", arch: "arm64" },
		],
		category: "public.app-category.developer-tools",
		// A prebuilt icns: electron-builder's own PNG conversion garbles the small sizes, which the
		// DMG title bar shows.
		icon: "resources/icon.icns",
		...(signed
			? {
					hardenedRuntime: true,
					entitlements: "resources/entitlements.mac.plist",
					entitlementsInherit: "resources/entitlements.mac.plist",
					notarize: true,
				}
			: { identity: "-", hardenedRuntime: false, notarize: false }),
		// macOS 26 offers Messages and Mail codes in every text field unless the app opts out.
		extendInfo: { NSAutoFillRequiresTextContentTypeForOneTimeCodeOnMac: true },
	},
	dmg: { icon: "resources/icon.icns" },
	linux: {
		// Each format names x64 and arm64 its own way (x86_64, amd64, aarch64); one name for all,
		// from the arch scripts/package.mjs builds for.
		artifactName: "codework-desktop-linux-${env.CODEWORK_ARCH}.${ext}",
		target: ["AppImage", "deb"],
		category: "Development",
		icon: "resources/icon.png",
		maintainer: "CodeWork",
		executableName: packageName,
	},
	deb: {
		packageName,
		// electron-builder's list misses ALSA and GBM, which Electron loads; Debian 13 and Ubuntu 24.04
		// renamed some to 64-bit-time names, so the old names stay as fallbacks.
		depends: [
			"libasound2t64 | libasound2",
			"libatspi2.0-0t64 | libatspi2.0-0",
			"libgbm1",
			"libgtk-3-0t64 | libgtk-3-0",
			"libnotify4",
			"libnss3",
			"libsecret-1-0",
			"libuuid1",
			"libxss1",
			"libxtst6",
			"xdg-utils",
		],
	},
	win: {
		// One installer per run, for the arch scripts/package.mjs builds for.
		target: "nsis",
		icon: "resources/icon.ico",
	},
	// The static AppImage runtime, so it runs without libfuse2.
	toolsets: { appimage: "1.0.3" },
	// Generic provider against the channel's fixed GitHub Release download URL avoids releases.atom
	// crowding from CLI/package releases while preserving the fixed installer URLs on codework.sh.
	publish: [
		{
			provider: "generic",
			url: process.env.CODEWORK_UPDATE_URL ?? updateUrl,
			channel,
		},
	],
} satisfies Configuration;
