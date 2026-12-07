import { Jws } from "@codeworksh/schema/jws";
import { Relay } from "@codeworksh/schema/relay";
import { Effect, Schema } from "effect";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidv7 } from "uuidv7";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { clerkUser, newRun, secretKey, startRelay } from "./utils.ts";

const run = newRun();
const decodeMe = Schema.decodeUnknownSync(Relay.Me);
const decodeWorkspace = Schema.decodeUnknownSync(Relay.Workspace);
const decodeMember = Schema.decodeUnknownSync(Relay.Member);
const decodeMembers = Schema.decodeUnknownSync(Schema.Array(Relay.Member));
const decodeInvite = Schema.decodeUnknownSync(Relay.Invite);
const decodeInvites = Schema.decodeUnknownSync(Schema.Array(Relay.Invite));
const decodePending = Schema.decodeUnknownSync(Schema.Array(Relay.PendingInvite));
const decodeError = Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String, message: Schema.String }));

interface ReceivedMail {
	readonly auth: string | undefined;
	readonly to: string;
	readonly workspaceName: string;
	readonly role: string;
}

describe.skipIf(secretKey === undefined)("relay workspace invites and members", () => {
	let relay: Awaited<ReturnType<typeof startRelay>>;
	let owner: Awaited<ReturnType<typeof clerkUser>>;
	let alice: Awaited<ReturnType<typeof clerkUser>>;
	let bob: Awaited<ReturnType<typeof clerkUser>>;
	let mailServer: ReturnType<typeof createServer>;
	const mails: Array<ReceivedMail> = [];

	const authed = async (
		user: Awaited<ReturnType<typeof clerkUser>>,
		path: string,
		init: RequestInit = {},
	): Promise<Response> =>
		fetch(`${relay.base}${path}`, {
			...init,
			headers: {
				authorization: `Bearer ${await user.token()}`,
				...(init.body === undefined ? {} : { "content-type": "application/json" }),
				...init.headers,
			},
		});

	beforeAll(async () => {
		mailServer = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk: Buffer) => {
				body += chunk.toString("utf8");
			});
			req.on("end", () => {
				const parsed = JSON.parse(body) as { to: string; workspaceName: string; role: string };
				mails.push({
					auth: req.headers.authorization,
					to: parsed.to,
					workspaceName: parsed.workspaceName,
					role: parsed.role,
				});
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
			});
		});
		await new Promise<void>((ready) => mailServer.listen(0, "127.0.0.1", ready));
		const mailPort = (mailServer.address() as AddressInfo).port;
		relay = await startRelay(run, {
			MAIL_URL: `http://127.0.0.1:${mailPort}`,
			MAIL_AUTH_TOKEN: "mail-test-token",
		});
		[owner, alice, bob] = await Promise.all([clerkUser(`${run}o`), clerkUser(`${run}a`), clerkUser(`${run}b`)]);
	}, 60_000);

	afterAll(async () => {
		await Promise.all([owner?.remove(), alice?.remove(), bob?.remove()]);
		relay?.stop();
		mailServer?.close();
	});

	it("enforces email-bound invites, roles, resend/revoke, last-owner protection, and machine unlinking on removal", async () => {
		const ownerMe = decodeMe(await (await authed(owner, "/v1/me")).json());
		const aliceMe = decodeMe(await (await authed(alice, "/v1/me")).json());
		const bobMe = decodeMe(await (await authed(bob, "/v1/me")).json());
		const personalWs = ownerMe.workspaces.find(Relay.isPersonalWorkspace)!;

		// Personal workspace cannot have members managed or invites created.
		const personalInvite = await authed(owner, `/v1/workspaces/${personalWs.id}/invites`, {
			method: "POST",
			body: JSON.stringify({ email: aliceMe.account.email }),
		});
		const personalMembers = await authed(owner, `/v1/workspaces/${personalWs.id}/members`);

		// Owner creates a shared workspace.
		const ws = decodeWorkspace(
			await (
				await authed(owner, "/v1/workspaces", {
					method: "POST",
					body: JSON.stringify({ name: "Design Team" }),
				})
			).json(),
		);

		// Invite Alice (defaults to member), mixed case email is normalized.
		const inviteRes = await authed(owner, `/v1/workspaces/${ws.id}/invites`, {
			method: "POST",
			body: JSON.stringify({ email: `  ${aliceMe.account.email.toUpperCase()}  ` }),
		});
		expect(inviteRes.status).toBe(200);
		const aliceInvite = decodeInvite(await inviteRes.json());
		expect(aliceInvite.role).toBe("member");
		expect(aliceInvite.email).toBe(aliceMe.account.email.toLowerCase());

		// Duplicate pending invite returns 409 Conflict ("Already invited"), not extending silently.
		const dupRes = await authed(owner, `/v1/workspaces/${ws.id}/invites`, {
			method: "POST",
			body: JSON.stringify({ email: aliceMe.account.email }),
		});
		const dupErr = decodeError(await dupRes.json());

		// Immediate resend is rate-limited by the per-invite cooldown.
		const cooldownRes = await authed(owner, `/v1/workspaces/${ws.id}/invites/${aliceInvite.id}/resend`, {
			method: "POST",
		});
		expect(cooldownRes.status).toBe(429);

		// Once cooldown has elapsed, resend extends expiry and triggers Mailer again.
		relay.query(`UPDATE invite SET last_sent_at = '2020-01-01T00:00:00.000Z' WHERE id = '${aliceInvite.id}'`);
		const resendRes = await authed(owner, `/v1/workspaces/${ws.id}/invites/${aliceInvite.id}/resend`, {
			method: "POST",
		});
		expect(resendRes.status).toBe(200);
		const resent = decodeInvite(await resendRes.json());
		expect(resent.expiresAt >= aliceInvite.expiresAt).toBe(true);

		// Bob (wrong email) does not see Alice's invite and cannot accept or decline it.
		const bobPending = decodePending(await (await authed(bob, "/v1/invites")).json());
		const bobAcceptAttempt = await authed(bob, `/v1/invites/${aliceInvite.id}/accept`, { method: "POST" });
		const bobDeclineAttempt = await authed(bob, `/v1/invites/${aliceInvite.id}/decline`, { method: "POST" });

		// Alice sees the invite with memberCount = 1 and accepts it.
		const alicePending = decodePending(await (await authed(alice, "/v1/invites")).json());
		expect(alicePending).toHaveLength(1);
		const acceptRes = await authed(alice, `/v1/invites/${aliceInvite.id}/accept`, { method: "POST" });
		expect(acceptRes.status).toBe(200);
		const joined = decodeWorkspace(await acceptRes.json());

		// Double accept fails with 409; re-inviting an active member fails with 409.
		const doubleAccept = await authed(alice, `/v1/invites/${aliceInvite.id}/accept`, { method: "POST" });
		const reinviteMember = await authed(owner, `/v1/workspaces/${ws.id}/invites`, {
			method: "POST",
			body: JSON.stringify({ email: aliceMe.account.email }),
		});

		// Alice as `member` can list members, but cannot invite or list workspace invites.
		const aliceMembers = decodeMembers(await (await authed(alice, `/v1/workspaces/${ws.id}/members`)).json());
		const memberListInvites = await authed(alice, `/v1/workspaces/${ws.id}/invites`);
		const memberInviteAttempt = await authed(alice, `/v1/workspaces/${ws.id}/invites`, {
			method: "POST",
			body: JSON.stringify({ email: bobMe.account.email }),
		});

		// Owner promotes Alice to admin.
		const promoteRes = await authed(owner, `/v1/workspaces/${ws.id}/members/${aliceMe.account.id}`, {
			method: "PATCH",
			body: JSON.stringify({ role: "admin" }),
		});
		expect(promoteRes.status).toBe(200);
		const promoted = decodeMember(await promoteRes.json());

		// Admin cannot invite as owner or demote/remove owner.
		const adminInviteOwner = await authed(alice, `/v1/workspaces/${ws.id}/invites`, {
			method: "POST",
			body: JSON.stringify({ email: bobMe.account.email, role: "owner" }),
		});
		const adminDemoteOwner = await authed(alice, `/v1/workspaces/${ws.id}/members/${ownerMe.account.id}`, {
			method: "PATCH",
			body: JSON.stringify({ role: "member" }),
		});
		const adminRemoveOwner = await authed(alice, `/v1/workspaces/${ws.id}/members/${ownerMe.account.id}`, {
			method: "DELETE",
		});

		// Last owner cannot demote self or leave.
		const lastOwnerDemote = await authed(owner, `/v1/workspaces/${ws.id}/members/${ownerMe.account.id}`, {
			method: "PATCH",
			body: JSON.stringify({ role: "admin" }),
		});
		const lastOwnerLeave = await authed(owner, `/v1/workspaces/${ws.id}/members/${ownerMe.account.id}`, {
			method: "DELETE",
		});

		// Admin invites Bob; Bob declines; Admin re-invites Bob, then revokes; Bob cannot accept revoked invite.
		const bobInvite1 = decodeInvite(
			await (
				await authed(alice, `/v1/workspaces/${ws.id}/invites`, {
					method: "POST",
					body: JSON.stringify({ email: bobMe.account.email, role: "member" }),
				})
			).json(),
		);
		const bobDecline = await authed(bob, `/v1/invites/${bobInvite1.id}/decline`, { method: "POST" });
		const bobInvite2 = decodeInvite(
			await (
				await authed(alice, `/v1/workspaces/${ws.id}/invites`, {
					method: "POST",
					body: JSON.stringify({ email: bobMe.account.email, role: "member" }),
				})
			).json(),
		);
		const pendingList = decodeInvites(await (await authed(alice, `/v1/workspaces/${ws.id}/invites`)).json());
		const revokeRes = await authed(alice, `/v1/workspaces/${ws.id}/invites/${bobInvite2.id}`, {
			method: "DELETE",
		});
		const acceptRevoked = await authed(bob, `/v1/invites/${bobInvite2.id}/accept`, { method: "POST" });

		// Expired pending invite cannot be accepted and allows creating a fresh invite.
		const bobInvite3 = decodeInvite(
			await (
				await authed(owner, `/v1/workspaces/${ws.id}/invites`, {
					method: "POST",
					body: JSON.stringify({ email: bobMe.account.email, role: "member" }),
				})
			).json(),
		);
		relay.query(`UPDATE invite SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = '${bobInvite3.id}'`);
		const acceptExpired = await authed(bob, `/v1/invites/${bobInvite3.id}/accept`, { method: "POST" });
		const reinviteAfterExpired = await authed(owner, `/v1/workspaces/${ws.id}/invites`, {
			method: "POST",
			body: JSON.stringify({ email: bobMe.account.email, role: "member" }),
		});

		// Alice registers and links a machine to Design Team, then owner removes Alice -> her machine link is deleted!
		const machineId = uuidv7();
		const machineKey = await Effect.runPromise(Jws.generate());
		const machinePub = Jws.publicOf(machineKey);
		const regJws = await Effect.runPromise(
			Jws.sign(
				{
					op: "machine.register",
					iat: Date.now(),
					machine: {
						id: machineId,
						source: "generated",
						localHostName: "alice-box",
						givenName: "Alice Box",
						os: "darwin",
						arch: "arm64",
						version: "0.10.0",
						irohRelayUrl: null,
					},
				},
				machineKey,
				{ embed: true },
			),
		);
		const regRes = await fetch(`${relay.base}/v1/machines`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jws: regJws }),
		});
		const { userCode } = (await regRes.json()) as { userCode: string };
		expect(
			(await authed(alice, "/v1/machines/approve", { method: "POST", body: JSON.stringify({ userCode }) })).status,
		).toBe(200);
		const pollJws = await Effect.runPromise(
			Jws.sign({ op: "machine.poll", iat: Date.now(), userCode }, machineKey, {
				kid: await Effect.runPromise(Jws.thumbprint(machinePub)),
			}),
		);
		expect(
			(
				await fetch(`${relay.base}/v1/machines/poll`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ jws: pollJws }),
				})
			).status,
		).toBe(200);
		expect(
			(
				await authed(alice, `/v1/workspaces/${ws.id}/machines`, {
					method: "POST",
					body: JSON.stringify({ machineId }),
				})
			).status,
		).toBe(200);
		const machinesBeforeRemove = (await (
			await authed(owner, `/v1/workspaces/${ws.id}/machines`)
		).json()) as Array<unknown>;

		const removeAlice = await authed(owner, `/v1/workspaces/${ws.id}/members/${aliceMe.account.id}`, {
			method: "DELETE",
		});
		const machinesAfterRemove = (await (
			await authed(owner, `/v1/workspaces/${ws.id}/machines`)
		).json()) as Array<unknown>;

		const artifact = {
			personalRefused: { invite: personalInvite.status, members: personalMembers.status },
			createAndDuplicate: {
				role: aliceInvite.role,
				duplicateStatus: dupRes.status,
				duplicateTag: dupErr._tag,
				duplicateMessage: dupErr.message,
			},
			mailerCalls: mails.map((m) => ({
				authOk: m.auth === "Bearer mail-test-token",
				workspaceName: m.workspaceName,
				role: m.role,
			})),
			wrongEmailBlocked: {
				bobPendingCount: bobPending.length,
				acceptStatus: bobAcceptAttempt.status,
				declineStatus: bobDeclineAttempt.status,
			},
			acceptFlow: {
				pendingCountBefore: alicePending.length,
				memberCountBefore: alicePending[0]?.memberCount,
				joinedRole: joined.role,
				doubleAcceptStatus: doubleAccept.status,
				reinviteMemberStatus: reinviteMember.status,
			},
			permissions: {
				memberListCount: aliceMembers.length,
				memberListInvitesStatus: memberListInvites.status,
				memberInviteStatus: memberInviteAttempt.status,
				promotedRole: promoted.role,
				adminInviteOwnerStatus: adminInviteOwner.status,
				adminDemoteOwnerStatus: adminDemoteOwner.status,
				adminRemoveOwnerStatus: adminRemoveOwner.status,
				lastOwnerDemoteStatus: lastOwnerDemote.status,
				lastOwnerLeaveStatus: lastOwnerLeave.status,
			},
			declineRevokeExpire: {
				declineStatus: bobDecline.status,
				pendingListCount: pendingList.length,
				revokeStatus: revokeRes.status,
				acceptRevokedStatus: acceptRevoked.status,
				acceptExpiredStatus: acceptExpired.status,
				reinviteAfterExpiredStatus: reinviteAfterExpired.status,
			},
			autoUnlinkOnRemove: {
				machinesBefore: machinesBeforeRemove.length,
				removeStatus: removeAlice.status,
				machinesAfter: machinesAfterRemove.length,
			},
		};
		await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot("./__artifacts__/invites.json");
	}, 60_000);

	it("rate-limits invite creation and resends by cooldown, pending cap, and hourly workspace/account budgets", async () => {
		const mailPort = (mailServer.address() as AddressInfo).port;
		const limited = await startRelay(`${run}rl`, {
			MAIL_URL: `http://127.0.0.1:${mailPort}`,
			MAIL_AUTH_TOKEN: "mail-test-token",
			INVITE_MAX_PENDING: "2",
			INVITE_RESEND_COOLDOWN_SECONDS: "60",
			INVITE_HOURLY_WORKSPACE_LIMIT: "3",
			INVITE_HOURLY_ACCOUNT_LIMIT: "4",
		});
		const call = async (path: string, init: RequestInit = {}) =>
			fetch(`${limited.base}${path}`, {
				...init,
				headers: {
					authorization: `Bearer ${await owner.token()}`,
					...(init.body === undefined ? {} : { "content-type": "application/json" }),
					...init.headers,
				},
			});
		try {
			const ws1 = decodeWorkspace(
				await (
					await call("/v1/workspaces", { method: "POST", body: JSON.stringify({ name: "Rate Team 1" }) })
				).json(),
			);
			const ws2 = decodeWorkspace(
				await (
					await call("/v1/workspaces", { method: "POST", body: JSON.stringify({ name: "Rate Team 2" }) })
				).json(),
			);

			// Create 2 pending invites (reaches INVITE_MAX_PENDING=2).
			const inv1Res = await call(`/v1/workspaces/${ws1.id}/invites`, {
				method: "POST",
				body: JSON.stringify({ email: "one@example.com" }),
			});
			const inv1 = decodeInvite(await inv1Res.json());
			const inv2Res = await call(`/v1/workspaces/${ws1.id}/invites`, {
				method: "POST",
				body: JSON.stringify({ email: "two@example.com" }),
			});
			const inv2 = decodeInvite(await inv2Res.json());

			// 3rd pending invite is refused by pending cap (429).
			const pendingCapRes = await call(`/v1/workspaces/${ws1.id}/invites`, {
				method: "POST",
				body: JSON.stringify({ email: "three@example.com" }),
			});
			const pendingCapErr = decodeError(await pendingCapRes.json());

			// Immediate resend is refused by per-invite cooldown (429).
			const cooldownRes = await call(`/v1/workspaces/${ws1.id}/invites/${inv1.id}/resend`, { method: "POST" });
			const cooldownErr = decodeError(await cooldownRes.json());

			// After cooldown elapses, resend succeeds (3rd send in ws1 -> hits INVITE_HOURLY_WORKSPACE_LIMIT=3).
			limited.query(`UPDATE invite SET last_sent_at = '2020-01-01T00:00:00.000Z' WHERE id = '${inv1.id}'`);
			const resendAfterCooldown = await call(`/v1/workspaces/${ws1.id}/invites/${inv1.id}/resend`, {
				method: "POST",
			});

			// Revoke inv2 to free a pending slot; next create in ws1 is still blocked by hourly workspace limit.
			await call(`/v1/workspaces/${ws1.id}/invites/${inv2.id}`, { method: "DELETE" });
			const workspaceHourlyRes = await call(`/v1/workspaces/${ws1.id}/invites`, {
				method: "POST",
				body: JSON.stringify({ email: "four@example.com" }),
			});
			const workspaceHourlyErr = decodeError(await workspaceHourlyRes.json());

			// Workspace 2 still has budget (4th send for owner -> hits INVITE_HOURLY_ACCOUNT_LIMIT=4).
			const ws2FirstRes = await call(`/v1/workspaces/${ws2.id}/invites`, {
				method: "POST",
				body: JSON.stringify({ email: "five@example.com" }),
			});

			// 5th send by owner across workspaces is refused by hourly account limit (429).
			const accountHourlyRes = await call(`/v1/workspaces/${ws2.id}/invites`, {
				method: "POST",
				body: JSON.stringify({ email: "six@example.com" }),
			});
			const accountHourlyErr = decodeError(await accountHourlyRes.json());

			const artifact = {
				initialCreates: [inv1Res.status, inv2Res.status],
				pendingCap: {
					status: pendingCapRes.status,
					tag: pendingCapErr._tag,
					message: pendingCapErr.message,
				},
				resendCooldown: {
					status: cooldownRes.status,
					tag: cooldownErr._tag,
					message: cooldownErr.message,
					afterElapsedStatus: resendAfterCooldown.status,
				},
				workspaceHourly: {
					status: workspaceHourlyRes.status,
					tag: workspaceHourlyErr._tag,
					message: workspaceHourlyErr.message,
				},
				accountHourly: {
					otherWorkspaceBeforeLimitStatus: ws2FirstRes.status,
					status: accountHourlyRes.status,
					tag: accountHourlyErr._tag,
					message: accountHourlyErr.message,
				},
			};
			await expect(`${JSON.stringify(artifact, null, "\t")}\n`).toMatchFileSnapshot(
				"./__artifacts__/invites-rate-limit.json",
			);
		} finally {
			limited.stop();
		}
	}, 60_000);
});
