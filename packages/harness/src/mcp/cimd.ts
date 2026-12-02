/**
 * Client ID Metadata Document (CIMD) identity rules shared by MCP sign-in and Connectors.
 *
 * When an authorization server supports CIMD for public clients, CodeWork identifies itself with
 * `https://codework.sh/oauth/client.json` (or a per-resource document when the server does not
 * advertise RFC 9207 `iss` in authorization responses, isolating callback paths per RFC 9700 §4.4.2.2).
 */

import { Effect } from "effect";
import { crypto as hostCrypto } from "../host.ts";

export const CLIENT_NAME = "CodeWork";
export const CLIENT_URI = "https://codework.sh";
export const LOGO_URI = "https://codework.sh/brand/icon.png";
export const CIMD_BASE_URL = "https://codework.sh/oauth";
export const CALLBACK_HOST = "127.0.0.1";
export const CALLBACK_PATH = "/oauth/callback";
export const DEFAULT_REDIRECT_URL = `http://${CALLBACK_HOST}${CALLBACK_PATH}`;

const encoder = new TextEncoder();

export interface CimdServerMetadata {
	readonly client_id_metadata_document_supported?: boolean | undefined;
	readonly token_endpoint_auth_methods_supported?: ReadonlyArray<string> | undefined;
	readonly authorization_response_iss_parameter_supported?: boolean | undefined;
}

export interface ClientMetadataDocumentChoice {
	readonly clientId: string;
	readonly redirectUrl: string;
}

/** 12-character base64url fingerprint identifying a resource URL in per-server CIMD and callback paths. */
export const callbackId = (resourceUrl: string): string => {
	const url = new URL(resourceUrl);
	url.hash = "";
	const digest = Effect.runSync(hostCrypto.digest("SHA-256", encoder.encode(url.href)));
	return Buffer.from(digest.subarray(0, 9)).toString("base64url");
};

/** Path of a per-server CIMD redirect URI: `<path>/<callbackId>`. */
export const serverSpecificPath = (path: string, resourceUrl: string): string =>
	`${path.replace(/\/$/, "")}/${callbackId(resourceUrl)}`;

/** Whether CodeWork's hosted CIMD lists `redirectUrl` (RFC 8252 §7.3 allows any loopback port). */
export const listsRedirectUrl = (redirectUrl: string): boolean => {
	if (!URL.canParse(redirectUrl)) return false;
	const url = new URL(redirectUrl);
	return (
		url.protocol === "http:" &&
		(url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
		url.pathname === CALLBACK_PATH &&
		url.search === "" &&
		url.hash === ""
	);
};

/**
 * Whether a sign-in may identify via CodeWork's CIMD rather than a pre-registered client or DCR.
 * Any configured `clientId`, custom `clientName`, or unlisted redirect URI disables CIMD.
 */
export const offersClientMetadataDocument = (input: {
	readonly clientId?: string | undefined;
	readonly clientName?: string | undefined;
	readonly redirectUrl: string;
}): boolean =>
	input.clientId === undefined &&
	(input.clientName === undefined || input.clientName.length === 0) &&
	listsRedirectUrl(input.redirectUrl);

/**
 * Selects the shared or per-server CIMD when the authorization server supports public CIMD clients,
 * otherwise returns `undefined` to fall back to Dynamic Client Registration.
 */
export const selectClientMetadataDocument = (input: {
	readonly resourceUrl: string;
	readonly redirectUrl: string;
	readonly metadata: CimdServerMetadata | undefined;
}): ClientMetadataDocumentChoice | undefined => {
	const { metadata, resourceUrl, redirectUrl } = input;
	if (
		metadata?.client_id_metadata_document_supported !== true ||
		!metadata.token_endpoint_auth_methods_supported?.includes("none")
	) {
		return undefined;
	}
	if (metadata.authorization_response_iss_parameter_supported === true) {
		return { clientId: `${CIMD_BASE_URL}/client.json`, redirectUrl };
	}
	const redirect = new URL(redirectUrl);
	redirect.pathname = serverSpecificPath(redirect.pathname, resourceUrl);
	return {
		clientId: `${CIMD_BASE_URL}/${callbackId(resourceUrl)}/client.json`,
		redirectUrl: redirect.href,
	};
};

/**
 * Validates that an observed callback URL matches the expected redirect URI (exact protocol, port,
 * and path; allows `127.0.0.1` -> `localhost` rewrite by servers such as Clerk). Returns the exact
 * observed `redirect_uri` without query/hash for the token exchange, or `undefined` on mismatch.
 */
export const matchCallbackRedirect = (actualUrl: URL, expectedRedirectUrl: URL): string | undefined => {
	if (actualUrl.protocol !== expectedRedirectUrl.protocol) return undefined;
	if (actualUrl.port !== expectedRedirectUrl.port) return undefined;
	if (actualUrl.pathname !== expectedRedirectUrl.pathname) return undefined;
	const hostMatches =
		actualUrl.hostname === expectedRedirectUrl.hostname ||
		(expectedRedirectUrl.hostname === "127.0.0.1" && actualUrl.hostname === "localhost");
	if (!hostMatches) return undefined;
	return `${actualUrl.origin}${actualUrl.pathname}`;
};
