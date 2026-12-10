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

/** Parses an IP string into a canonical `IpAddress`, stripping any IPv6 zone identifier (`%...`). */
const parseIp = (raw: string): NetAddress.IpAddress | undefined => {
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	const zone = trimmed.indexOf("%");
	const cleaned = zone === -1 ? trimmed : trimmed.slice(0, zone);
	const ip = Result.getOrUndefined(NetAddress.ipFromString(cleaned));
	return ip === undefined ? undefined : NetAddress.toCanonical(ip);
};

/** The address `request` came from, by its socket, canonical; none when it has none. */
export const peer = (request: HttpServerRequest.HttpServerRequest): NetAddress.IpAddress | undefined =>
	Option.match(request.remoteAddress, {
		onNone: () => undefined,
		onSome: parseIp,
	});

/** Whether `request` carries proxy forwarding headers (indicating it was forwarded rather than direct). */
export const isForwarded = (request: HttpServerRequest.HttpServerRequest): boolean =>
	request.headers["x-forwarded-for"] !== undefined ||
	request.headers["forwarded"] !== undefined ||
	request.headers["x-forwarded-proto"] !== undefined ||
	request.headers["x-forwarded-host"] !== undefined ||
	request.headers["x-forwarded-port"] !== undefined ||
	request.headers["x-real-ip"] !== undefined ||
	request.headers["via"] !== undefined ||
	request.headers["cf-connecting-ip"] !== undefined ||
	request.headers["true-client-ip"] !== undefined;

/**
 * Whether `request` is a direct local request from this computer: its socket peer is loopback
 * and it carries no forwarding headers. Same-machine reverse proxies (such as `tailscale serve`,
 * NGINX, or Caddy) arrive from loopback with forwarding headers and are therefore treated as remote.
 */
export const isLocal = (request: HttpServerRequest.HttpServerRequest): boolean => {
	const from = peer(request);
	return from !== undefined && NetAddress.isLoopback(from) && !isForwarded(request);
};

/** Splits `input` on `delimiter`, ignoring delimiters inside double-quoted RFC 7239 strings. */
const splitHeader = (input: string, delimiter: string): Array<string> => {
	const parts: Array<string> = [];
	let current = "";
	let quoted = false;
	let escaped = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
		} else if (ch === "\\" && quoted) {
			escaped = true;
		} else if (ch === '"') {
			quoted = !quoted;
			current += ch;
		} else if (ch === delimiter && !quoted) {
			parts.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	parts.push(current);
	return parts;
};

const unquote = (raw: string): string => {
	const trimmed = raw.trim();
	return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
};

/** Parses an RFC 7239 `for=` value into a canonical IP, stripping brackets and port. */
const parseForwardedForToken = (raw: string): NetAddress.IpAddress | undefined => {
	let value = raw.trim();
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
	return parseIp(value);
};

interface ForwardedElement {
	readonly hasFor: boolean;
	readonly forIp: NetAddress.IpAddress | undefined;
	readonly proto: string | undefined;
}

/** Parses an RFC 7239 `Forwarded` header respecting quoted strings. */
const parseForwardedElements = (header: string): Array<ForwardedElement> =>
	splitHeader(header, ",")
		.map((element) => element.trim())
		.filter((element) => element !== "")
		.map((element) => {
			let hasFor = false;
			let forIp: NetAddress.IpAddress | undefined;
			let proto: string | undefined;
			for (const param of splitHeader(element, ";")) {
				const eq = param.indexOf("=");
				if (eq === -1) continue;
				const key = param.slice(0, eq).trim().toLowerCase();
				const val = unquote(param.slice(eq + 1));
				if (key === "for") {
					hasFor = true;
					forIp = parseForwardedForToken(val);
				} else if (key === "proto") {
					proto = val.toLowerCase();
				}
			}
			return { hasFor, forIp, proto };
		});

const parseXff = (header: string): Array<NetAddress.IpAddress | undefined> =>
	header
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "")
		.map(parseIp);

/**
 * Walks a forwarded IP chain right-to-left, skipping trusted proxies and returning the first
 * untrusted IP alongside how many trusted hops were skipped on the right. Stops immediately
 * (returning `undefined`) on any unparseable entry so a client-spoofed prefix can never be
 * reached past an unparseable proxy entry.
 */
const resolveChain = (
	entries: ReadonlyArray<NetAddress.IpAddress | undefined>,
	trusted: ReadonlyArray<IpNetwork.IpNetwork>,
): { readonly ip: NetAddress.IpAddress | undefined; readonly trustedHops: number } => {
	if (entries.length === 0) return { ip: undefined, trustedHops: 0 };
	let trustedHops = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry === undefined) return { ip: undefined, trustedHops };
		if (!isTrusted(entry, trusted)) return { ip: entry, trustedHops };
		trustedHops += 1;
	}
	return { ip: entries[0], trustedHops: Math.max(0, trustedHops - 1) };
};

/**
 * The client's address: when the socket peer is a trusted proxy (loopback or in `trusted`), the
 * rightmost untrusted IP in `X-Forwarded-For` / RFC 7239 `Forwarded` `for=` (or `X-Real-IP`),
 * failing closed (`undefined`) on unparseable or conflicting forwarding headers; otherwise the
 * socket peer itself.
 */
export const client = (
	request: HttpServerRequest.HttpServerRequest,
	trusted: ReadonlyArray<IpNetwork.IpNetwork>,
): NetAddress.IpAddress | undefined => {
	const from = peer(request);
	if (from === undefined || !isTrusted(from, trusted)) return from;
	const xff = request.headers["x-forwarded-for"];
	const fwd = request.headers["forwarded"];
	const fwdFor = fwd === undefined ? [] : parseForwardedElements(fwd).filter((e) => e.hasFor);

	if (xff !== undefined && fwdFor.length > 0) {
		const xffIp = resolveChain(parseXff(xff), trusted).ip;
		const fwdIp = resolveChain(
			fwdFor.map((e) => e.forIp),
			trusted,
		).ip;
		if (xffIp === undefined || fwdIp === undefined) return undefined;
		return NetAddress.formatIp(xffIp) === NetAddress.formatIp(fwdIp) ? xffIp : undefined;
	}
	if (xff !== undefined) return resolveChain(parseXff(xff), trusted).ip;
	if (fwdFor.length > 0)
		return resolveChain(
			fwdFor.map((e) => e.forIp),
			trusted,
		).ip;
	const realIp = request.headers["x-real-ip"];
	if (realIp !== undefined) return parseIp(realIp);
	return from;
};

/**
 * Whether `request` reached the trusted proxy chain in front of this listener over TLS.
 * Reads from the rightmost trusted boundary (so an untrusted client cannot spoof a leftmost
 * `X-Forwarded-Proto: https` or `Forwarded: proto=https` prefix through an appending proxy),
 * and fails closed if both headers are present and disagree.
 */
export const encrypted = (
	request: HttpServerRequest.HttpServerRequest,
	trusted: ReadonlyArray<IpNetwork.IpNetwork>,
): boolean => {
	const from = peer(request);
	if (from === undefined || !isTrusted(from, trusted)) return false;

	const xff = request.headers["x-forwarded-for"];
	const xfp = request.headers["x-forwarded-proto"];
	const fwd = request.headers["forwarded"];

	const xfpValues =
		xfp === undefined
			? []
			: xfp
					.split(",")
					.map((v) => v.trim().toLowerCase())
					.filter((v) => v !== "");
	const fwdElements = fwd === undefined ? [] : parseForwardedElements(fwd);
	const hasFwdProto = fwdElements.some((e) => e.proto !== undefined);

	if (xfpValues.length === 0 && !hasFwdProto) return false;

	if (xfpValues.length > 0) {
		const hops = xff === undefined ? 0 : resolveChain(parseXff(xff), trusted).trustedHops;
		const needed = hops + 1;
		if (xfpValues.length < needed) return false;
		const trustedProtos = xfpValues.slice(xfpValues.length - needed);
		if (!trustedProtos.every((proto) => proto === "https")) return false;
	}

	if (hasFwdProto) {
		const fwdFor = fwdElements.filter((e) => e.hasFor);
		const hops =
			fwdFor.length === 0
				? 0
				: resolveChain(
						fwdFor.map((e) => e.forIp),
						trusted,
					).trustedHops;
		const needed = hops + 1;
		if (fwdElements.length < needed) return false;
		const trustedElems = fwdElements.slice(fwdElements.length - needed);
		if (!trustedElems.every((e) => e.proto === "https")) return false;
	}

	return true;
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
