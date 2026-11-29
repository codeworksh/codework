import type { RunState, ThreadRun } from "@codeworksh/schema/host/records";

export type { Api } from "@codeworksh/schema/host";
export * from "@codeworksh/schema/host/records";

/** What a client calls a thread its first prompt has not named yet. */
export const UNTITLED = "Session";

/** Whether the thread's open run was asked to stop by the user: `session.execution.stopping` landed, its end not yet. */
export const stopping = (thread: { readonly runState: RunState; readonly lastRun?: ThreadRun | undefined }) =>
	thread.runState !== "idle" &&
	thread.lastRun?.error?._tag === "interrupted" &&
	thread.lastRun.error.reason === "user";

export * as Codework from "./codework.ts";
