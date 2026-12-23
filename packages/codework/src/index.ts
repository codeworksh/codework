#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import type { CliError } from "effect/cli";
import pkg from "../package.json" with { type: "json" };
import { Cmd } from "./cli/cmd/cmd.ts";
import * as Runtime from "./framework/runtime.ts";

const Handlers = Runtime.handlers(Cmd, {
	auth: {
		login: () => import("./cli/cmd/handlers/auth/login.ts"),
		status: () => import("./cli/cmd/handlers/auth/status.ts"),
		refresh: () => import("./cli/cmd/handlers/auth/refresh.ts"),
		logout: () => import("./cli/cmd/handlers/auth/logout.ts"),
	},
	mcp: {
		add: () => import("./cli/cmd/handlers/mcp/add.ts"),
		remove: () => import("./cli/cmd/handlers/mcp/remove.ts"),
		list: () => import("./cli/cmd/handlers/mcp/list.ts"),
		login: () => import("./cli/cmd/handlers/mcp/login.ts"),
		logout: () => import("./cli/cmd/handlers/mcp/logout.ts"),
		reconnect: () => import("./cli/cmd/handlers/mcp/reconnect.ts"),
		disconnect: () => import("./cli/cmd/handlers/mcp/disconnect.ts"),
		view: () => import("./cli/cmd/handlers/mcp/view.ts"),
		off: () => import("./cli/cmd/handlers/mcp/off.ts"),
		on: () => import("./cli/cmd/handlers/mcp/on.ts"),
		attach: () => import("./cli/cmd/handlers/mcp/attach.ts"),
		detach: () => import("./cli/cmd/handlers/mcp/detach.ts"),
		account: () => import("./cli/cmd/handlers/mcp/account.ts"),
		reset: () => import("./cli/cmd/handlers/mcp/reset.ts"),
	},
	connector: {
		discover: () => import("./cli/cmd/handlers/connector/discover.ts"),
		categories: () => import("./cli/cmd/handlers/connector/categories.ts"),
		create: () => import("./cli/cmd/handlers/connector/create.ts"),
		add: {
			provider: () => import("./cli/cmd/handlers/connector/provider/add.ts"),
			model: () => import("./cli/cmd/handlers/connector/model/add.ts"),
		},
		login: () => import("./cli/cmd/handlers/connector/login.ts"),
		list: () => import("./cli/cmd/handlers/connector/list.ts"),
		status: () => import("./cli/cmd/handlers/connector/status.ts"),
		disconnect: () => import("./cli/cmd/handlers/connector/disconnect.ts"),
		remove: () => import("./cli/cmd/handlers/connector/remove.ts"),
	},
	machine: {
		register: () => import("./cli/cmd/handlers/machine/register.ts"),
		unregister: () => import("./cli/cmd/handlers/machine/unregister.ts"),
		pair: () => import("./cli/cmd/handlers/machine/pair.ts"),
		devices: () => import("./cli/cmd/handlers/machine/devices.ts"),
		revoke: () => import("./cli/cmd/handlers/machine/revoke.ts"),
		reset: () => import("./cli/cmd/handlers/machine/reset.ts"),
	},
	run: () => import("./cli/cmd/handlers/run.ts"),
	serve: () => import("./cli/cmd/handlers/serve.ts"),
	service: {
		start: () => import("./cli/cmd/handlers/service/start.ts"),
		restart: () => import("./cli/cmd/handlers/service/restart.ts"),
		status: () => import("./cli/cmd/handlers/service/status.ts"),
		stop: () => import("./cli/cmd/handlers/service/stop.ts"),
	},
	session: {
		link: () => import("./cli/cmd/handlers/session/link.ts"),
		relink: () => import("./cli/cmd/handlers/session/relink.ts"),
	},
	thread: {
		list: () => import("./cli/cmd/handlers/thread/list.ts"),
		fork: () => import("./cli/cmd/handlers/thread/fork.ts"),
	},
	worktree: {
		list: () => import("./cli/cmd/handlers/worktree/list.ts"),
		refresh: () => import("./cli/cmd/handlers/worktree/refresh.ts"),
		create: () => import("./cli/cmd/handlers/worktree/create.ts"),
		remove: () => import("./cli/cmd/handlers/worktree/remove.ts"),
	},
	cleanup: {
		store: () => import("./cli/cmd/handlers/cleanup/store.ts"),
	},
	acp: () => import("./cli/cmd/handlers/acp.ts"),
	plugin: {
		add: () => import("./cli/cmd/handlers/plugin/add.ts"),
		check: () => import("./cli/cmd/handlers/plugin/check.ts"),
		install: () => import("./cli/cmd/handlers/plugin/install.ts"),
		list: () => import("./cli/cmd/handlers/plugin/list.ts"),
		reload: () => import("./cli/cmd/handlers/plugin/reload.ts"),
		remove: () => import("./cli/cmd/handlers/plugin/remove.ts"),
		update: () => import("./cli/cmd/handlers/plugin/update.ts"),
	},
	models: {
		$: () => import("./cli/cmd/handlers/models/list.ts"),
		providers: () => import("./cli/cmd/handlers/models/providers.ts"),
		refresh: () => import("./cli/cmd/handlers/models/refresh.ts"),
	},
});

export const main: Effect.Effect<void, CliError.CliError> = Runtime.run(Cmd, Handlers, {
	version: pkg.version,
}).pipe(Effect.provide(NodeServices.layer));

NodeRuntime.runMain(main);
