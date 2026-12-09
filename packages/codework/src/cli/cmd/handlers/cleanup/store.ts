import { Database } from "@codeworksh/harness/effect";
import { shellQuoted } from "@codeworksh/schema/shell";
import { Effect, FileSystem, Option, Schema } from "effect";
import * as Runtime from "../../../../framework/runtime.ts";
import * as Discovery from "../../../../server/discovery.ts";
import { InvalidInputError, reportFailure } from "../../../error.ts";
import { writeJson, writeOut } from "../../../output.ts";
import * as Service from "../../../service.ts";
import { Cmd } from "../../cmd.ts";

const CleanupStoreOutput = Schema.Struct({
	dbPath: Schema.String,
	removed: Schema.Array(Schema.String),
});

const storeCandidates = (dbPath: string) => [
	dbPath,
	`${dbPath}-wal`,
	`${dbPath}-shm`,
	`${dbPath}.restore-pending`,
	Database.Backup.defaultBackupRoot(dbPath),
];

export default Runtime.handler(
	Cmd.commands.cleanup.commands.store,
	Effect.fn("CLI.cleanup.store")(function* ({ force, json }) {
		const spec = yield* Cmd.spec;
		const paths = yield* Service.home(spec);
		const dbPath = Option.isSome(spec.database)
			? Database.resolveDatabaseLocation(spec.database.value, paths.data)
			: yield* Database.path(paths.data);

		if (dbPath === ":memory:") {
			return yield* new InvalidInputError({
				message: "Cannot clean up an in-memory database (:memory:)",
			});
		}

		const flagSuffix = [
			...(Option.isSome(spec.home) ? [`--home ${shellQuoted(spec.home.value)}`] : []),
			...(Option.isSome(spec.database) ? [`--database ${shellQuoted(spec.database.value)}`] : []),
		].join(" ");
		const flags = flagSuffix.length > 0 ? ` ${flagSuffix}` : "";
		const homeFlag = Option.match(spec.home, {
			onNone: () => "",
			onSome: (home) => ` --home ${shellQuoted(home)}`,
		});

		if ((yield* Discovery.discover(paths.home)) !== undefined) {
			return yield* new InvalidInputError({
				message: `Stop this home's server before cleaning its store: codework service stop${homeFlag}`,
			});
		}

		const fs = yield* FileSystem.FileSystem;
		const existing: Array<string> = [];
		for (const candidate of storeCandidates(dbPath)) {
			if (yield* fs.exists(candidate)) existing.push(candidate);
		}

		if (existing.length === 0) {
			if (json) {
				yield* writeJson(CleanupStoreOutput, { dbPath, removed: [] });
				return;
			}
			yield* writeOut(`No SQLite store found at ${dbPath}\n`);
			return;
		}

		if (!force) {
			return yield* new InvalidInputError({
				message: [
					`This will delete the SQLite store at ${dbPath} (and its WAL/SHM/backups). Credentials, settings, machine identity, and paired devices are kept.`,
					`hint: Pass --force to confirm: codework cleanup store --force${flags}`,
				].join("\n"),
			});
		}

		const result = yield* Database.Backup.cleanupStore(dbPath);
		if (json) {
			yield* writeJson(CleanupStoreOutput, result);
			return;
		}
		yield* writeOut(
			`Removed SQLite store at ${result.dbPath} (${result.removed.length} item${result.removed.length === 1 ? "" : "s"})\n`,
		);
	}, Effect.catch(reportFailure)),
);
