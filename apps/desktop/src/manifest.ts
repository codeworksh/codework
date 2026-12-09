import { app } from "electron";
import { readFileSync } from "node:fs";
import path from "node:path";

export type ReleaseChannel = "latest" | "dev" | "canary";
export type Channel = ReleaseChannel | "local";

/** A packaged app's package.json, as electron.config.ts writes it. */
export const manifest = () =>
	JSON.parse(readFileSync(path.join(app.getAppPath(), "package.json"), "utf8")) as {
		readonly appId: string;
		readonly channel: ReleaseChannel;
		readonly productName?: string;
		readonly version: string;
	};

/** Where this build comes from: its release channel when packaged, `local` running from the repo. */
export const channel = (): Channel => (app.isPackaged ? manifest().channel : "local");

const CHANNEL_NAMES: Record<Channel, string> = {
	latest: "CodeWork",
	dev: "CodeWork(Dev)",
	canary: "CodeWork(Canary)",
	local: "CodeWork(Local)",
};

/** Display name and Application Support directory name for the running channel. */
export const appName = (): string => CHANNEL_NAMES[channel()];
