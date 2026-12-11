/* @effect-diagnostics nodeBuiltinImport:off -- checks whether connections.db exists before opening it. */
import { existsSync } from "node:fs";
import { Global, ModelCatalog } from "@codeworksh/harness/effect";
import { Effect, Option } from "effect";
import { connectionsDbPath } from "../../../../connector/db.ts";
import * as ConnectorService from "../../../../connector/service.ts";
import { Cmd } from "../../cmd.ts";

/** The home `--home` names, or the default one. */
export const home = Effect.gen(function* () {
	const shared = yield* Cmd.spec;
	return (yield* Global.resolve(Option.isNone(shared.home) ? {} : { home: shared.home.value })).home;
});

/** Synced catalog overlaid with any custom provider models stored in this home's connections.db. */
export const effectiveCatalog = Effect.gen(function* () {
	const homeDir = yield* home;
	yield* ModelCatalog.sync(homeDir);
	if (!existsSync(connectionsDbPath(homeDir))) {
		return yield* ModelCatalog.models;
	}
	return yield* Effect.gen(function* () {
		const connectors = yield* ConnectorService.Service;
		return yield* ModelCatalog.effective([], connectors);
	}).pipe(Effect.scoped, Effect.provide(ConnectorService.layer({ home: homeDir })));
});
