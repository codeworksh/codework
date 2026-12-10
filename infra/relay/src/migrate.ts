import { NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";
import * as Db from "./db.ts";

// Applies pending migrations to DATABASE_URL and exits. The deploy runs it before the Worker goes out,
// since the Worker never migrates.
Db.migrate.pipe(Effect.provide(Db.layer), Effect.asVoid, NodeRuntime.runMain);
