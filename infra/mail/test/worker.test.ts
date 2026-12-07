import { describe, expect, it } from "vite-plus/test";
import worker, { type MailEnv } from "../src/worker.ts";

const makeEnv = () => {
	const sent: Array<{
		readonly from: string;
		readonly to: string;
		readonly subject: string;
		readonly text: string;
		readonly html: string;
	}> = [];
	const env: MailEnv = {
		MAIL_AUTH_TOKEN: "test-secret-token",
		MAIL_FROM: "CodeWork <notifications@codework.sh>",
		MAIL_APP_URL: "https://codework.sh/join",
		EMAIL: {
			send: async (message) => {
				sent.push(message);
				return { messageId: "msg_1" };
			},
		},
	};
	return { env, sent };
};

describe("mail worker", () => {
	it("answers health checks on GET /", async () => {
		const { env } = makeEnv();
		const res = await worker.fetch(new Request("https://mail.codework.sh/"), env);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});

	it("rejects missing or invalid bearer tokens", async () => {
		const { env, sent } = makeEnv();
		const body = JSON.stringify({
			to: "bob@example.com",
			workspaceName: "Acme",
			inviterName: "Alice",
			inviterEmail: "alice@example.com",
			role: "member",
			expiresAt: "2026-12-14T00:00:00.000Z",
		});

		const noAuth = await worker.fetch(
			new Request("https://mail.codework.sh/v1/invite", { method: "POST", body }),
			env,
		);
		expect(noAuth.status).toBe(401);

		const badAuth = await worker.fetch(
			new Request("https://mail.codework.sh/v1/invite", {
				method: "POST",
				headers: { authorization: "Bearer wrong-token" },
				body,
			}),
			env,
		);
		expect(badAuth.status).toBe(401);
		expect(sent).toHaveLength(0);
	});

	it("rejects malformed invite payloads", async () => {
		const { env, sent } = makeEnv();
		const res = await worker.fetch(
			new Request("https://mail.codework.sh/v1/invite", {
				method: "POST",
				headers: { authorization: "Bearer test-secret-token", "content-type": "application/json" },
				body: JSON.stringify({ to: "not-an-email", workspaceName: "Acme" }),
			}),
			env,
		);
		expect(res.status).toBe(400);
		expect(sent).toHaveLength(0);
	});

	it("renders escaped HTML + text invite emails and delivers via EMAIL.send", async () => {
		const { env, sent } = makeEnv();
		const res = await worker.fetch(
			new Request("https://mail.codework.sh/v1/invite", {
				method: "POST",
				headers: { authorization: "Bearer test-secret-token", "content-type": "application/json" },
				body: JSON.stringify({
					to: "  Bob@Example.com  ",
					workspaceName: "Acme <Labs> & Co",
					inviterName: "Alice <Owner>",
					inviterEmail: "alice@example.com",
					role: "admin",
					expiresAt: "2026-12-14T00:00:00.000Z",
				}),
			}),
			env,
		);

		expect(res.status).toBe(202);
		expect(sent).toHaveLength(1);
		const msg = sent[0]!;
		expect(msg.from).toBe("CodeWork <notifications@codework.sh>");
		expect(msg.to).toBe("Bob@Example.com");
		expect(msg.subject).toBe("Alice <Owner> invited you to join Acme <Labs> & Co on CodeWork");
		expect(msg.text).toContain("Sign in as Bob@Example.com to join the workspace");
		expect(msg.text).toContain("Dec 14, 2026");
		expect(msg.text).toContain("Accept invite: https://codework.sh/join");
		expect(msg.text).not.toContain("?workspace=");
		expect(msg.html).toContain("Alice &lt;Owner&gt; invited you to join Acme &lt;Labs&gt; &amp; Co on CodeWork");
		expect(msg.html).not.toContain("<Labs>");
		expect(msg.html).toContain("Accept Invite");
		expect(msg.html).toContain("Sign in as Bob@Example.com to accept. This invite expires on Dec 14, 2026.");
	});
});
