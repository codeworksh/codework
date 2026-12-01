const ORIGIN = "https://codework.sh";
const CALLBACK_ID = /^\/oauth\/([A-Za-z0-9_-]{12})\/client\.json$/;

const CORS_HEADERS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, HEAD, OPTIONS",
};

interface Env {
	readonly ASSETS: {
		fetch: (request: Request) => Promise<Response>;
	};
}

function clientMetadataDocument(callbackId?: string) {
	const suffix = callbackId === undefined ? "" : `/${callbackId}`;
	return {
		client_id: `${ORIGIN}/oauth${suffix}/client.json`,
		client_name: "CodeWork",
		client_uri: ORIGIN,
		logo_uri: `${ORIGIN}/brand/icon.png`,
		application_type: "native",
		redirect_uris: [`http://127.0.0.1/oauth/callback${suffix}`, `http://localhost/oauth/callback${suffix}`],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
		token_endpoint_auth_methods_supported: ["none"],
	};
}

function handleOAuth(request: Request, pathname: string): Response {
	if (request.method === "OPTIONS") {
		return new Response(null, { status: 204, headers: CORS_HEADERS });
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { ...CORS_HEADERS, allow: "GET, HEAD, OPTIONS" },
		});
	}

	let callbackId: string | undefined;
	if (pathname !== "/oauth/client.json") {
		const match = CALLBACK_ID.exec(pathname);
		if (match === null) {
			return new Response("Not Found", {
				status: 404,
				headers: { ...CORS_HEADERS, "content-type": "text/plain; charset=utf-8" },
			});
		}
		callbackId = match[1];
	}

	const body = request.method === "HEAD" ? null : `${JSON.stringify(clientMetadataDocument(callbackId), null, 2)}\n`;
	return new Response(body, {
		status: 200,
		headers: {
			...CORS_HEADERS,
			"content-type": "application/json; charset=utf-8",
			"cache-control": "public, max-age=3600",
		},
	});
}

export default {
	fetch(request: Request, env: Env): Promise<Response> | Response {
		const { pathname } = new URL(request.url);
		if (pathname === "/oauth" || pathname.startsWith("/oauth/")) {
			return handleOAuth(request, pathname);
		}
		return env.ASSETS.fetch(request);
	},
};
