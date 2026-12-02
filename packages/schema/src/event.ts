import { Schema } from "effect";
import { uuidv7 } from "uuidv7";
import { optional, withStatics } from "./common.ts";

export const ID = Schema.String.pipe(
	Schema.brand("Event.ID"),
	withStatics((schema) => ({
		create: () => schema.make(`evt_${uuidv7()}`),
	})),
);
export type ID = typeof ID.Type;

export type Definition<
	Type extends string = string,
	DataSchema extends Schema.Codec<unknown, unknown> = Schema.Codec<unknown, unknown>,
> = Schema.Top & {
	readonly type: Type;
	readonly durable?: {
		readonly version: number; // event versioning for decoding in later time
		readonly aggregate: string;
	};
	readonly data: DataSchema;
};

export type Data<D extends Definition> = Schema.Schema.Type<D["data"]>;

/** Publish-time options. Lives beside the definition so the plugin-facing publisher can name it. */
export interface PublishOptions {
	/** Caller-supplied event ID. Publishing the same ID twice is a defect, not an upsert. */
	readonly id?: ID;
	/**
	 * Publish-time context — correlation, tracing — carried to projectors on the
	 * in-memory payload and deliberately not stored in the event row. A projector
	 * persists it into its own projection if it means something there; the log
	 * records what happened, not who asked. It therefore does not survive a
	 * durable reread or a rebuild, which `event.test.ts` pins explicitly.
	 */
	readonly metadata?: Record<string, string>;
}

export type Payload<D extends Definition = Definition> = {
	readonly id: ID;
	readonly type: D["type"];
	readonly data: Data<D>;
	readonly durable?: {
		readonly aggregateId: string;
		readonly seq: number;
		readonly version: number;
	};
	readonly metadata?: Record<string, string>;
};

export function define<
	const Type extends string,
	const Fields extends Readonly<Record<PropertyKey, Schema.Codec<unknown, unknown>>>,
>(input: {
	readonly type: Type;
	readonly durable?: {
		readonly version: number;
		readonly aggregate: string;
	};
	readonly schema: Fields;
}) {
	const data = Schema.Struct(input.schema);
	return Schema.Struct({
		id: ID,
		metadata: optional(Schema.Record(Schema.String, Schema.String)),
		type: Schema.Literal(input.type),
		durable: optional(Schema.Struct({ aggregateId: Schema.String, seq: Schema.Int, version: Schema.Int })),
		data,
	})
		.annotate({ identifier: input.type })
		.pipe(
			withStatics(() => ({
				type: input.type,
				...(input.durable === undefined ? {} : { durable: input.durable }),
				data,
			})),
		) satisfies Definition<Type, typeof data>;
}

export class SubscriptionOverflowError extends Schema.TaggedError<SubscriptionOverflowError>()(
	"SubscriptionOverflowError",
	{ capacity: Schema.Int },
) {}

export * as EventSchema from "./event.ts";
