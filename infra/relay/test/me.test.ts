import { Relay } from "@codeworksh/schema/relay";
import { Schema } from "effect";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { clerkUser, newRun, secretKey, startRelay } from "./utils.ts";

const run = newRun();
const decodeMe = Schema.decodeUnknownSync(Relay.Me);
const decodeWorkspace = Schema.decodeUnknownSync(Relay.Workspace);
const decodeError = Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String }));

let relay: Awaited<ReturnType<typeof startRelay>>;
let user: Awaited<ReturnType<typeof clerkUser>>;

const me = (bearer?: string, personalWorkspaceName?: string) => {
	const url =
		personalWorkspaceName === undefined
			? `${relay.base}/v1/me`
			: `${relay.base}/v1/me?personalWorkspaceName=${encodeURIComponent(personalWorkspaceName)}`;
	return fetch(url, bearer === undefined ? {} : { headers: { authorization: `Bearer ${bearer}` } });
};

describe.skipIf(secretKey === undefined)("relay /v1/me", () => {
	beforeAll(async () => {
		relay = await startRelay(run);
		user = await clerkUser(run);
	});

	afterAll(async () => {
		await user?.remove();
		relay?.stop();
	});

	it("refuses a session signed by a key the vendor no longer lists", async () => {
		const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const keys = [{ ...publicKey.export({ format: "jwk" }), kid: "replacement", alg: "RS256" }];
		const vendor = createServer((_request, response) => {
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys }));
		});
		await new Promise<void>((ready) => vendor.listen(0, "127.0.0.1", ready));
		try {
			const rotated = await startRelay(`${run}r`, {
				CLERK_API_URL: `http://127.0.0.1:${(vendor.address() as AddressInfo).port}`,
			});
			try {
				const response = await fetch(`${rotated.base}/v1/me`, {
					headers: { authorization: `Bearer ${await user.token()}` },
				});
				const result = { status: response.status, tag: decodeError(await response.json())._tag };
				expect(result).toEqual({ status: 401, tag: "Relay.Unauthorized" });
				await expect(`${JSON.stringify(result, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/rotated.json");
			} finally {
				rotated.stop();
			}
		} finally {
			vendor.close();
		}
	});

	it("creates one account and default workspace, even for concurrent first calls", async () => {
		const missing = await me();
		const forged = await me("not-a-token");

		const token = await user.token();
		const [first, second] = await Promise.all([me(token), me(token)]);
		const again = await me(token);
		const bodies = (await Promise.all([first.json(), second.json(), again.json()])).map((json) => decodeMe(json));

		expect([first.status, second.status, again.status]).toEqual([200, 200, 200]);
		expect(bodies[1]).toEqual(bodies[0]);
		expect(bodies[2]).toEqual(bodies[0]);

		const body = bodies[0]!;

		// A person who deletes their sign-in and signs up again with the same email is a new account.
		// When the client supplies `personalWorkspaceName`, Relay names the personal workspace after it.
		await user.remove();
		user = await clerkUser(run);
		const resignup = await me(await user.token(), "Sanchit K");
		const resignupBody = resignup.status === 200 ? decodeMe(await resignup.json()) : undefined;

		// With the sign-in vendor out of reach a good token is "try again" (503), not "signed out" (401).
		const down = await startRelay(`${run}d`, { CLERK_API_URL: "http://127.0.0.1:9" });
		const vendorDown = await fetch(`${down.base}/v1/me`, {
			headers: { authorization: `Bearer ${await user.token()}` },
		});
		const vendorDownForged = await fetch(`${down.base}/v1/me`, { headers: { authorization: "Bearer not-a-token" } });
		const vendorDownBodies = [await vendorDown.json(), await vendorDownForged.json()].map((body) =>
			decodeError(body),
		);
		down.stop();

		const artifact = {
			missingToken: { status: missing.status, tag: decodeError(await missing.json())._tag },
			forgedToken: { status: forged.status, tag: decodeError(await forged.json())._tag },
			me: {
				account: { id: "<account>", email: body.account.email.replace(run, "<run>"), name: body.account.name },
				workspaces: body.workspaces.map((workspace, index) => ({
					id: `<workspace-${index}>`,
					slug: workspace.slug,
					name: workspace.name,
					role: workspace.role,
				})),
			},
			resignup: {
				status: resignup.status,
				differentAccount: resignupBody !== undefined && resignupBody.account.id !== body.account.id,
				sameEmail: resignupBody?.account.email === body.account.email,
				personalWorkspace: resignupBody?.workspaces[0]
					? { slug: resignupBody.workspaces[0].slug, name: resignupBody.workspaces[0].name }
					: undefined,
			},
			vendorDown: {
				token: { status: vendorDown.status, tag: vendorDownBodies[0]!._tag },
				forgedToken: { status: vendorDownForged.status, tag: vendorDownBodies[1]!._tag },
			},
			rows: {
				account: Number(relay.query("SELECT count(*) FROM account")),
				workspace: Number(relay.query("SELECT count(*) FROM workspace")),
				member: Number(relay.query("SELECT count(*) FROM member")),
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/me.json");
	});

	it("generates unique slugs for team workspaces and refuses local", async () => {
		const post = async (name: string) =>
			fetch(`${relay.base}/v1/workspaces`, {
				method: "POST",
				headers: { authorization: `Bearer ${await user.token()}`, "content-type": "application/json" },
				body: JSON.stringify({ name }),
			});

		const reserved = await post("Local");
		const first = await post("Acme Corp");
		const second = await post("Acme Corp");

		const firstWs = decodeWorkspace(await first.json());
		const secondWs = decodeWorkspace(await second.json());
		const meRes = await me(await user.token());
		const current = decodeMe(await meRes.json());

		const artifact = {
			reserved: { status: reserved.status, tag: decodeError(await reserved.json())._tag },
			created: [firstWs, secondWs].map((ws) => ({
				validSlug: Schema.is(Relay.WorkspaceSlug)(ws.slug),
				endsWithIdTail: ws.slug.endsWith(`-${ws.id.slice(-8)}`),
				name: ws.name,
				role: ws.role,
			})),
			distinctSlugs: firstWs.slug !== secondWs.slug,
			order: current.workspaces.map((ws) => ({
				slug: Relay.isPersonalWorkspace(ws) ? ws.slug : "<generated>",
				name: ws.name,
				personal: Relay.isPersonalWorkspace(ws),
			})),
		};
		expect(artifact.reserved).toEqual({ status: 400, tag: "Relay.BadRequest" });
		expect(artifact.distinctSlugs).toBe(true);
		expect(artifact.created).toEqual([
			{ validSlug: true, endsWithIdTail: true, name: "Acme Corp", role: "owner" },
			{ validSlug: true, endsWithIdTail: true, name: "Acme Corp", role: "owner" },
		]);
		expect(artifact.order[0]).toEqual({ slug: "local", name: "Sanchit K", personal: true });
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/workspaces.json");
	});
});
