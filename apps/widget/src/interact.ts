import { createContext, useContext } from "react";

export type Params = Readonly<Record<string, unknown>>;

export type PromptFailReason = "cancelled" | "timeout" | "disconnected" | "unsupported" | "busy" | "failed";

export type PromptResult<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly why: PromptFailReason; readonly detail?: string };

export type IconName =
	| "check"
	| "warning"
	| "error"
	| "info"
	| "sparkle"
	| "terminal"
	| "git"
	| "folder"
	| "file"
	| "gear"
	| "session"
	| "thread"
	| "machine"
	| "plus"
	| "split"
	| "pin"
	| "trash";

export interface PromptScope {
	readonly sessionId?: string;
}

export interface InputOptions {
	readonly title: string;
	readonly placeholder?: string;
	readonly value?: string;
	readonly confirm?: string;
	readonly restoreDefault?: { readonly label: string; readonly value: string };
	readonly timeout?: number;
	readonly scope?: PromptScope;
}

export interface PickOption {
	readonly id: string;
	readonly title?: string;
	readonly subtitle?: string;
	readonly icon?: IconName;
	readonly detail?: string;
	readonly selected?: boolean;
}

export type PickItem = string | PickOption;

export interface PickOptions {
	readonly title: string;
	readonly items: ReadonlyArray<PickItem>;
	readonly placeholder?: string;
	readonly value?: string;
	readonly confirm?: string;
	readonly multiple?: boolean;
	readonly allowOther?: boolean;
	readonly timeout?: number;
	readonly scope?: PromptScope;
}

export type PickValue = string | ReadonlyArray<string> | { readonly text: string };

export interface ConfirmOptions {
	readonly title: string;
	readonly description?: string;
	readonly confirm?: string;
	readonly cancel?: string;
	readonly danger?: boolean;
	readonly timeout?: number;
	readonly scope?: PromptScope;
}

export interface NotifyOptions {
	readonly title: string;
	readonly body?: string;
	readonly tone?: "info" | "success" | "warning" | "error";
	readonly action?: { readonly label: string; run(): void };
}

export type MenuAction =
	| { readonly type: "separator" }
	| {
			readonly type?: "item";
			readonly id: string;
			readonly label: string;
			readonly shortcut?: string;
			readonly destructive?: boolean;
			readonly disabled?: boolean;
			readonly checked?: boolean;
			readonly icon?: IconName;
			readonly run?: () => void;
			readonly children?: ReadonlyArray<MenuAction>;
	  };

export interface Point {
	readonly x: number;
	readonly y: number;
}

export interface Interact {
	input(options: InputOptions): Promise<PromptResult<string>>;
	pick(options: PickOptions): Promise<PromptResult<PickValue>>;
	confirm(options: ConfirmOptions): Promise<PromptResult<boolean>>;
	notify(options: NotifyOptions): void;
	menu(items: ReadonlyArray<MenuAction>, anchor: Point | HTMLElement): void;
}

export type OpenWhere = "tab" | "split-right" | "split-down" | "right" | "bottom" | "current";

export interface OpenOptions {
	readonly where?: OpenWhere;
	readonly focus?: boolean;
	readonly params?: Params;
}

export type StatusScope = { readonly sessionId: string } | { readonly paneId: string } | "app";

export type StatusState = "idle" | "working" | "blocked" | "done" | "error" | "clear";

export type StatusKind = "approval" | "question" | "auth";

export interface StatusRecord {
	readonly scope: StatusScope;
	readonly id: string;
	readonly state: StatusState;
	readonly kind?: StatusKind;
	readonly msg?: string;
	readonly progress?: number;
}

export interface ShellStatus {
	set(record: StatusRecord): void;
	clear(scope: StatusScope, id?: string): void;
}

export interface ShellApi {
	open(address: string, options?: OpenOptions): void;
	queue(command: string, args?: Record<string, unknown>): void;
	readonly status: ShellStatus;
}

export interface MountedSession {
	readonly sessionId: string;
	readonly threadId?: string;
	readonly machineId?: string;
	readonly spaceId?: string;
	readonly projectId?: string;
	readonly hostDir?: string;
	readonly readOnly: boolean;
}

export interface ScreenComposer {
	readonly available: boolean;
	quote(text: string): void;
	attach(path: string): void;
	send(text: string): void;
	focus(): void;
}

export interface ScreenComments {
	add(file: string, range: { readonly start: number; readonly end?: number }, body: string): void;
}

export interface ScreenApi {
	readonly paneId: string;
	readonly session?: MountedSession;
	readonly composer: ScreenComposer;
	readonly comments: ScreenComments;
}

export const InteractContext = createContext<Interact | null>(null);
export const ShellContext = createContext<ShellApi | null>(null);
export const ScreenContext = createContext<ScreenApi | null>(null);

export function required<T>(value: T | null, name: string): T {
	if (value === null) throw new Error(`${name} must be used inside the CodeWork desktop shell`);
	return value;
}

export const useInteract = (): Interact => required(useContext(InteractContext), "useInteract");
export const useShell = (): ShellApi => required(useContext(ShellContext), "useShell");
export const useScreen = (): ScreenApi => required(useContext(ScreenContext), "useScreen");
export const useMountedSession = (): MountedSession | undefined => useContext(ScreenContext)?.session;
