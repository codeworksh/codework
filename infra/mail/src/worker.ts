import { Door } from "@codeworksh/schema/door";
import { Schema } from "effect";
import { InviteEmailPayload, renderInviteEmail } from "./template.ts";

export interface SendEmailBinding {
	readonly send: (message: {
		readonly from: string;
		readonly to: string;
		readonly subject: string;
		readonly text: string;
		readonly html: string;
	}) => Promise<unknown>;
}

export interface MailEnv {
	readonly EMAIL: SendEmailBinding;
	readonly MAIL_AUTH_TOKEN?: string;
	readonly MAIL_FROM?: string;
	readonly MAIL_APP_URL?: string;
}

const DEFAULT_FROM = "CodeWork <notifications@codework.sh>";
const DEFAULT_APP_URL = "https://codework.sh/join";

const decodePayload = Schema.decodeUnknownSync(InviteEmailPayload);

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});

const extractBearer = (request: Request): string | null => {
	const header = request.headers.get("authorization");
	if (header === null) return null;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match?.[1] ?? null;
};

/**
 * Transactional email Worker backed by Cloudflare Email Service (`env.EMAIL.send`).
 * Relay calls `POST /v1/invite` with `Authorization: Bearer ${MAIL_AUTH_TOKEN}`.
 */
export default {
	async fetch(request: Request, env: MailEnv): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === "GET" && url.pathname === "/") {
			return json(200, { ok: true });
		}

		if (request.method !== "POST" || url.pathname !== "/v1/invite") {
			return json(404, { error: "Not found" });
		}

		const expected = env.MAIL_AUTH_TOKEN?.trim() ?? "";
		const presented = extractBearer(request);
		if (expected === "" || presented === null || !Door.matches(presented, expected)) {
			return json(401, { error: "Unauthorized" });
		}

		let raw: unknown;
		try {
			raw = await request.json();
		} catch {
			return json(400, { error: "Invalid JSON body" });
		}

		let payload: InviteEmailPayload;
		try {
			payload = decodePayload(raw);
		} catch {
			return json(400, { error: "Invalid invite email payload" });
		}

		const rendered = renderInviteEmail(payload, env.MAIL_APP_URL ?? DEFAULT_APP_URL);
		const from = env.MAIL_FROM?.trim() || DEFAULT_FROM;

		try {
			await env.EMAIL.send({
				from,
				to: payload.to,
				subject: rendered.subject,
				text: rendered.text,
				html: rendered.html,
			});
		} catch (cause) {
			const message = cause instanceof Error ? cause.message : String(cause);
			return json(502, { error: "Email delivery failed", detail: message });
		}

		return json(202, { ok: true });
	},
};
