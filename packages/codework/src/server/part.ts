import { Part } from "@codeworksh/schema/host/part";
import { Schema } from "effect";

/** A stored part row's JSON, or none when it is not a part a client renders. */
export const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Part));
