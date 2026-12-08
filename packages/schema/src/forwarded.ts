import { Option, Result } from "effect";
import type { HttpServerRequest } from "effect/http";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";

// A listener speaks plain HTTP; TLS ends at a proxy in front of it, which says so in
// `X-Forwarded-Proto` or `Forwarded`. Any client can send those headers, so only a proxy's
// are believed: a peer on loopback, or in the trusted list.

const isTrusted = (address: NetAddress.IpAddress, trusted: ReadonlyArray<IpNetwork.IpNetwork>) =>
	NetAddress.isLoopback(address) || trusted.some((network) => IpNetwork.contains(network, address));

/** RFC 6598 Shared Address Space (100.64.0.0/10): CGNAT, Tailscale IPv4 and Cloudflare WARP. */
const cgnat = IpNetwork.fromStringUnsafe("100.64.0.0/10");

/** The address `request` came from, by its socket, canonical; none when it has none. */
export const peer = (request: HttpServerRequest.HttpServerRequest): NetAddress.IpAddress | undefined =>
	Option.match(request.remoteAddress, {
		onNone: () => undefined,
		onSome: (address) =>
			Result.getOrUndefined(Result.map(NetAddress.ipFromString(address), (ip) => NetAddress.toCanonical(ip))),
	});

/** Whether `request` carries proxy forwarding headers (indicating it was forwarded rather than direct). */
export const isForwarded = (request: HttpServerRequest.HttpServerRequest): boolean =>
	request.headers["x-forwarded-for"] !== undefined ||
	request.headers["forwarded"] !== undefined ||
	request.headers["x-forwarded-proto"] !== undefined ||
	request.headers["x-real-ip"] !== undefined;

/**
 * Whether `request` is a direct local request from this computer: its socket peer is loopback
 * and it carries no forwarding headers. Same-machine reverse proxies (such as `tailscale serve`,
 * NGINX, or Caddy) arrive from loopback with forwarding headers and are therefore treated as remote.
 */
export const isLocal = (request: HttpServerRequest.HttpServerRequest): boolean => {
	const from = peer(request);
	return from !== undefined && NetAddress.isLoopback(from) && !isForwarded(request);
};

/** Parses an RFC 7239 `for=` token into a canonical IP, stripping quotes, brackets and port. */
const parseForwardedForToken = (raw: string): NetAddress.IpAddress | undefined => {
	let value = raw.trim().replace(/^"|"$/g, "");
	if (value === "" || value.toLowerCase() === "unknown" || value.startsWith("_")) return undefined;
	if (value.startsWith("[")) {
		const end = value.indexOf("]");
		if (end === -1) return undefined;
		value = value.slice(1, end);
	} else {
		const colon = value.lastIndexOf(":");
		if (colon !== -1 && value.indexOf(":") === colon) {
			value = value.slice(0, colon);
		}
	}
	const ip = Result.getOrUndefined(NetAddress.ipFromString(value));
	return ip === undefined ? undefined : NetAddress.toCanonical(ip);
};

/** Extracts canonical client IPs from an RFC 7239 `Forwarded` header's `for=` parameters. */
const parseForwardedFor = (header: string): Array<NetAddress.IpAddress> => {
	const parsed: Array<NetAddress.IpAddress> = [];
	for (const element of header.split(",")) {
		for (const param of element.split(";")) {
			const eq = param.indexOf("=");
			if (eq === -1) continue;
			if (param.slice(0, eq).trim().toLowerCase() === "for") {
				const ip = parseForwardedForToken(param.slice(eq + 1));
				if (ip !== undefined) parsed.push(ip);
			}
		}
	}
	return parsed;
};

/** Extracts the client-facing `proto=` parameter from an RFC 7239 `Forwarded` header. */
const forwardedProto = (header: string | undefined): string | undefined => {
	if (header === undefined) return undefined;
	const first = header.split(",")[0];
	if (first === undefined) return undefined;
	for (const param of first.split(";")) {
		const eq = param.indexOf("=");
		if (eq === -1) continue;
		if (param.slice(0, eq).trim().toLowerCase() === "proto") {
			return param
				.slice(eq + 1)
				.trim()
				.replace(/^"|"$/g, "")
				.toLowerCase();
		}
	}
	return undefined;
};

/**
 * The client's address: when the socket peer is a trusted proxy (loopback or in `trusted`), the
 * rightmost untrusted IP in `X-Forwarded-For` (or RFC 7239 `Forwarded` `for=`) so a client-spoofed
 * prefix cannot override it; otherwise the socket peer itself.
 */
export const client = (
	request: HttpServerRequest.HttpServerRequest,
	trusted: ReadonlyArray<IpNetwork.IpNetwork>,
): NetAddress.IpAddress | undefined => {
	const from = peer(request);
	if (from === undefined || !isTrusted(from, trusted)) return from;
	const xff = request.headers["x-forwarded-for"];
	const fwd = request.headers["forwarded"];
	if (xff === undefined && fwd === undefined) return from;
	const parsed: Array<NetAddress.IpAddress> = [];
	if (xff !== undefined) {
		for (const entry of xff.split(",")) {
			const trimmed = entry.trim();
			if (trimmed === "") continue;
			const ip = Result.getOrUndefined(NetAddress.ipFromString(trimmed));
			if (ip !== undefined) parsed.push(NetAddress.toCanonical(ip));
		}
	} else if (fwd !== undefined) {
		parsed.push(...parseForwardedFor(fwd));
	}
	if (parsed.length === 0) return undefined;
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
	const proto =
		request.headers["x-forwarded-proto"]?.split(",")[0]?.trim().toLowerCase() ??
		forwardedProto(request.headers["forwarded"]);
	return proto === "https";
};

/**
 * Whether `address` is a non-public IP address: loopback, link-local, RFC 1918 private, IPv6 ULA
 * (`fc00::/7`, including Tailscale `fd7a:115c:a1e0::/48`), or RFC 6598 shared space (`100.64.0.0/10`).
 *
 * Note: RFC 6598 (`100.64.0.0/10`) is shared by Tailscale IPv4, WireGuard overlays, ISP CGNAT, and
 * Cloudflare WARP. It is NEVER treated as proof of encryption; it is only used to distinguish
 * private/shared peers (`tls_required`) from globally routable public peers (`public_peer`).
 */
export const isPrivateOrLocal = (address: NetAddress.IpAddress): boolean => {
	const canonical = NetAddress.toCanonical(address);
	if (NetAddress.isLoopback(canonical) || NetAddress.isLinkLocal(canonical)) return true;
	if (NetAddress.isIpv4Address(canonical)) {
		return NetAddress.isPrivate(canonical) || IpNetwork.contains(cgnat, canonical);
	}
	return NetAddress.isUniqueLocal(canonical);
};

/** Whether `address` is a public (non-loopback, non-private, non-link-local) IP address. */
export const isPublic = (address: NetAddress.IpAddress): boolean => !isPrivateOrLocal(address);

export type TransportDecision = "allowed" | "tls_required" | "public_peer";

/**
 * Evaluates transport security for an incoming HTTP or WebSocket upgrade request:
 * 1. Direct loopback with no forwarding headers is always allowed.
 * 2. TLS terminated by loopback or a trusted proxy (`X-Forwarded-Proto: https` or `Forwarded: proto=https`) is always allowed.
 * 3. When `allowInsecureHttp` is enabled (`--allow-insecure-http`), all plain HTTP/WS traffic is allowed.
 * 4. Otherwise, plain requests from public (or unparseable) client IPs are refused (`public_peer`) and
 *    plain requests from private/local/Tailscale peers are refused (`tls_required`).
 */
export const checkTransport = (
	request: HttpServerRequest.HttpServerRequest,
	options: {
		readonly trusted: ReadonlyArray<IpNetwork.IpNetwork>;
		readonly allowInsecureHttp: boolean;
	},
): TransportDecision => {
	if (isLocal(request)) return "allowed";
	if (encrypted(request, options.trusted)) return "allowed";
	if (options.allowInsecureHttp) return "allowed";
	const effective = client(request, options.trusted);
	if (effective === undefined || isPublic(effective)) return "public_peer";
	return "tls_required";
};

export * as Forwarded from "./forwarded.ts";
