import { Option, Result } from "effect";
import type { HttpServerRequest } from "effect/http";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";

// A listener speaks plain HTTP; TLS ends at a proxy in front of it, which says so in
// `X-Forwarded-Proto`. Any client can send that header, so only a proxy's is believed: a peer on
// loopback, or in the trusted list.

const isTrusted = (address: NetAddress.IpAddress, trusted: ReadonlyArray<IpNetwork.IpNetwork>) =>
	NetAddress.isLoopback(address) || trusted.some((network) => IpNetwork.contains(network, address));

/** The address `request` came from, by its socket, canonical; none when it has none. */
export const peer = (request: HttpServerRequest.HttpServerRequest): NetAddress.IpAddress | undefined =>
	Option.match(request.remoteAddress, {
		onNone: () => undefined,
		onSome: (address) =>
			Result.getOrUndefined(Result.map(NetAddress.ipFromString(address), (ip) => NetAddress.toCanonical(ip))),
	});

/**
 * The client's address: when the socket peer is a trusted proxy (loopback or in `trusted`), the
 * rightmost untrusted IP in `X-Forwarded-For` so a client-spoofed prefix cannot override it;
 * otherwise the socket peer itself.
 */
export const client = (
	request: HttpServerRequest.HttpServerRequest,
	trusted: ReadonlyArray<IpNetwork.IpNetwork>,
): NetAddress.IpAddress | undefined => {
	const from = peer(request);
	if (from === undefined || !isTrusted(from, trusted)) return from;
	const header = request.headers["x-forwarded-for"];
	if (header === undefined) return from;
	const parsed: Array<NetAddress.IpAddress> = [];
	for (const entry of header.split(",")) {
		const trimmed = entry.trim();
		if (trimmed === "") continue;
		const ip = Result.getOrUndefined(NetAddress.ipFromString(trimmed));
		if (ip !== undefined) parsed.push(NetAddress.toCanonical(ip));
	}
	if (parsed.length === 0) return from;
	for (let i = parsed.length - 1; i >= 0; i--) {
		if (!isTrusted(parsed[i]!, trusted)) return parsed[i]!;
	}
	return parsed[0]!;
};

/** Whether `request` reached the proxy in front of this listener over TLS, by a proxy on loopback or in `trusted`. */
export const encrypted = (
	request: HttpServerRequest.HttpServerRequest,
	trusted: ReadonlyArray<IpNetwork.IpNetwork>,
): boolean => {
	const from = peer(request);
	if (from === undefined || !isTrusted(from, trusted)) return false;
	// A chain of proxies appends; the first is the one the client reached.
	return request.headers["x-forwarded-proto"]?.split(",")[0]?.trim().toLowerCase() === "https";
};

export * as Forwarded from "./forwarded.ts";
