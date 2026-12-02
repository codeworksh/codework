import { Schema } from "effect";
import { NonNegativeInt, optional } from "../schema.ts";
import * as SessionSchema from "../session/schema.ts";

/** What the rollup reads of a finalised assistant envelope. `reasoning` is a subset of `output`. */
export const Assistant = Schema.fromJsonString(
	Schema.Struct({
		provider: Schema.Struct({ id: Schema.String }),
		model: Schema.String,
		thinkingLevel: Schema.String,
		usage: Schema.Struct({ ...SessionSchema.Usage.fields, reasoning: optional(NonNegativeInt) }),
		time: Schema.Struct({ created: Schema.Finite, completed: optional(Schema.Finite) }),
	}),
);

/** What the rollup reads of a committed user envelope. */
export const User = Schema.fromJsonString(Schema.Struct({ time: Schema.Struct({ created: Schema.Finite }) }));

export { edges, type TallyKind, tallyKinds } from "@codeworksh/schema/usage";

export const Durations = Schema.fromJsonString(Schema.Array(NonNegativeInt));
