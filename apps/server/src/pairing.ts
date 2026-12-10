import { Door } from "@codeworksh/schema/door";
import { Jws } from "@codeworksh/schema/jws";
import { Pairing as Wire } from "@codeworksh/schema/pairing";
import { Clock, Effect, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/** A remote server's pairing route `path`, beside its socket: the HTTP origin of its WebSocket URL. */
const at = (url: string, path: string) => {
	const { protocol, host } = new URL(url);
	return `${protocol === "wss:" ? "https:" : "http:"}//${host}${path}`;
};

export class TooManyAttempts extends Schema.TaggedError<TooManyAttempts>()("Pairing.TooManyAttempts", {
	retryAfter: Schema.optional(Schema.Finite),
}) {}

export type InsecureReason = "tls_required" | "public_peer";

export class InsecureTransport extends Schema.TaggedError<InsecureTransport>()("Pairing.InsecureTransport", {
	reason: Schema.Literals(["tls_required", "public_peer"]),
	message: Schema.optional(Schema.String),
}) {}

const TransportRefusal = Schema.Struct({
	error: Schema.Literals(["tls_required", "public_peer"]),
	message: Schema.optional(Schema.String),
});
const decodeTransportRefusal = Schema.decodeUnknownEffect(TransportRefusal);

const readTransportRefusal = (response: HttpClientResponse.HttpClientResponse) =>
	response.json.pipe(Effect.flatMap(decodeTransportRefusal), Effect.option);

/** `request`'s answer when 200; none for a refused credential (401); TooManyAttempts on 429; InsecureTransport on 426/403 refusal; any other answer fails. */
const send = (request: HttpClientRequest.HttpClientRequest) =>
	Effect.gen(function* () {
		const response = yield* HttpClient.execute(request).pipe(Effect.timeout("10 seconds"));
		if (response.status === 401) return undefined;
		if (response.status === 429) {
			const retryAfter = Number(response.headers["retry-after"]);
			return yield* new TooManyAttempts(Number.isFinite(retryAfter) ? { retryAfter } : {});
		}
		if (response.status === 426) {
			const refusal = yield* readTransportRefusal(response);
			return yield* new InsecureTransport({
				reason: Option.isSome(refusal) ? refusal.value.error : "tls_required",
				...(Option.isSome(refusal) && refusal.value.message !== undefined
					? { message: refusal.value.message }
					: {}),
			});
		}
		if (response.status === 403) {
			const refusal = yield* readTransportRefusal(response);
			if (Option.isSome(refusal)) {
				return yield* new InsecureTransport({
					reason: refusal.value.error,
					...(refusal.value.message !== undefined ? { message: refusal.value.message } : {}),
				});
			}
		}
		return yield* HttpClientResponse.filterStatusOk(response);
	}).pipe(Effect.provide(FetchHttpClient.layer));

const decodeGrant = Schema.decodeUnknownEffect(Wire.Grant);
const decodeRefusal = Schema.decodeUnknownEffect(Wire.Refusal);
const decodeSigned = Schema.decodeUnknownEffect(Wire.Signed);

/** This app's device key paired on the server at `url` for a pairing code, under `label`; none when the code is refused. */
export const exchange = (url: string, code: string, label: string, key: Jws.PrivateKey) =>
	HttpClientRequest.post(at(url, Wire.devicesPath)).pipe(
		HttpClientRequest.bodyJsonUnsafe({ code, label, key: Jws.publicOf(key) }),
		send,
		Effect.flatMap((response) =>
			response === undefined ? Effect.succeed(undefined) : HttpClientResponse.schemaBodyJson(Wire.Device)(response),
		),
	);

/**
 * How a server answered a ticket request: a ticket; refused by the machine it paired with (revoked or
 * lapsed); refused by it with a clock past the proof window from this computer's, `skew` ms apart
 * (positive when its is ahead), which refuses every proof until one is set right; refused because
 * plain HTTP/WS is disallowed; or anything not signed for this request with the key it paired with,
 * with the `fingerprint` of the key its reply names, unverified, for people to compare.
 */
export type Answer =
	| { readonly _tag: "Ticket"; readonly ticket: string }
	| { readonly _tag: "Refused" }
	| { readonly _tag: "Clock"; readonly skew: number }
	| { readonly _tag: "Insecure"; readonly reason: InsecureReason }
	| { readonly _tag: "Stranger"; readonly fingerprint: string | null };

/** A ticket for one socket to the server at `url`, proven with `key` as `device`, signed back with `machine`'s key. */
export const ticket = Effect.fn("Pairing.ticket")(function* (
	url: string,
	device: string,
	key: Jws.PrivateKey,
	machine: Jws.PublicKey,
) {
	const nonce = yield* Door.make;
	const proof: Wire.Proof = {
		op: "ticket.create",
		aud: yield* Jws.thumbprint(machine),
		device,
		iat: yield* Clock.currentTimeMillis,
		nonce,
	};
	const jws = yield* Jws.sign(proof, key, { kid: yield* Jws.thumbprint(Jws.publicOf(key)) });
	const response = yield* HttpClient.execute(
		HttpClientRequest.post(at(url, Wire.ticketsPath)).pipe(HttpClientRequest.bodyJsonUnsafe({ jws })),
	).pipe(Effect.timeout("5 seconds"), Effect.provide(FetchHttpClient.layer));
	if (response.status === 426) {
		const refusal = yield* readTransportRefusal(response);
		return {
			_tag: "Insecure",
			reason: Option.isSome(refusal) ? refusal.value.error : "tls_required",
		} satisfies Answer;
	}
	if (response.status === 403) {
		const refusal = yield* readTransportRefusal(response);
		if (Option.isSome(refusal)) {
			return { _tag: "Insecure", reason: refusal.value.error } satisfies Answer;
		}
	}
	if (response.status !== 201 && response.status !== 401)
		return { _tag: "Stranger", fingerprint: null } satisfies Answer;
	const reply = Option.getOrUndefined(
		yield* response.json.pipe(
			Effect.flatMap(decodeSigned),
			Effect.map(({ jws }) => jws),
			Effect.option,
		),
	);
	const kid =
		reply === undefined
			? undefined
			: yield* Jws.peek(reply).pipe(
					Effect.map(({ kid }) => kid),
					Effect.orElseSucceed(() => undefined),
				);
	const stranger: Answer = { _tag: "Stranger", fingerprint: kid === undefined ? null : Jws.fingerprintOf(kid) };
	// Signed by the machine it paired with, for this proof, or by no one it knows.
	const signed = reply === undefined ? Option.none() : yield* Jws.verify(reply, machine).pipe(Effect.option);
	if (Option.isNone(signed)) return stranger;
	if (response.status === 201) {
		const grant = yield* decodeGrant(signed.value).pipe(Effect.option);
		return Option.isSome(grant) && grant.value.nonce === nonce
			? ({ _tag: "Ticket", ticket: grant.value.ticket } satisfies Answer)
			: stranger;
	}
	const refusal = yield* decodeRefusal(signed.value).pipe(Effect.option);
	if (Option.isNone(refusal) || refusal.value.nonce !== nonce) return stranger;
	const skew = refusal.value.at - (yield* Clock.currentTimeMillis);
	// Whole seconds, so the same skew answered again on each retry reads as unchanged.
	return Math.abs(skew) > Wire.proofWindow
		? ({ _tag: "Clock", skew: Math.round(skew / 1000) * 1000 } satisfies Answer)
		: ({ _tag: "Refused" } satisfies Answer);
});

export * as Pairing from "./pairing.ts";
