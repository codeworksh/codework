import { Door } from "@codeworksh/schema/door";
import { Forwarded } from "@codeworksh/schema/forwarded";
import { Relay } from "@codeworksh/schema/relay";
import { Config, Context, Effect, Layer, Option, Redacted, Result } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as NetAddress from "effect/net/NetAddress";
import { Accounts } from "./accounts.ts";
import { Clerk, desktopOrigins } from "./clerk.ts";
import { home } from "./home.ts";
import { Invites } from "./invites.ts";
import { Machines } from "./machines.ts";
import { Mailer } from "./mailer.ts";

/** True only on Cloudflare Workers, where Cloudflare guarantees `CF-Connecting-IP` cannot be spoofed. */
export const TrustCloudflareIp = Context.Reference<boolean>("relay/TrustCloudflareIp", {
	defaultValue: () => false,
});

const parseIp = (raw: string): string | null => {
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	const zone = trimmed.indexOf("%");
	const cleaned = zone === -1 ? trimmed : trimmed.slice(0, zone);
	const ip = Result.getOrUndefined(NetAddress.ipFromString(cleaned));
	return ip === undefined ? null : NetAddress.formatIp(NetAddress.toCanonical(ip));
};

/** Best-effort canonical client IP: `CF-Connecting-IP` on Workers, `Forwarded.client` / socket peer on Node. */
const clientIpOf = (request: HttpServerRequest.HttpServerRequest, trustCloudflare: boolean): string | null => {
	if (trustCloudflare) {
		const cf = request.headers["cf-connecting-ip"];
		if (cf !== undefined) {
			const parsed = parseIp(cf);
			if (parsed !== null) return parsed;
		}
	}
	const resolved = Forwarded.client(request, []) ?? Forwarded.peer(request);
	return resolved === undefined ? null : NetAddress.formatIp(resolved);
};

const PersonAuthLayer = Layer.effect(
	Relay.PersonAuth,
	Effect.gen(function* () {
		const clerk = yield* Clerk;
		return Relay.PersonAuth.of({
			bearer: Effect.fn("PersonAuth.bearer")(function* (httpEffect, { credential }) {
				const authId = yield* clerk.verify(Redacted.value(credential));
				return yield* Effect.provideService(httpEffect, Relay.Person, { authId });
			}),
		});
	}),
);

const IrohAuthLayer = Layer.effect(
	Relay.IrohAuth,
	Effect.gen(function* () {
		const token = yield* Config.String("IROH_AUTH_TOKEN").pipe(Config.option);
		return Relay.IrohAuth.of({
			bearer: Effect.fn("IrohAuth.bearer")(function* (httpEffect, { credential }) {
				if (Option.isNone(token) || token.value === "" || !Door.matches(Redacted.value(credential), token.value)) {
					return yield* new Relay.Unauthorized({ message: "Unauthorized iroh-relay callout" });
				}
				return yield* httpEffect;
			}),
		});
	}),
);

const MeHandlers = HttpApiBuilder.group(
	Relay.Api,
	"me",
	Effect.fn(function* (handlers) {
		const accounts = yield* Accounts;
		const invites = yield* Invites;
		const machines = yield* Machines;
		return handlers
			.handle("get", ({ query }) =>
				Effect.gen(function* () {
					return yield* accounts.ensure((yield* Relay.Person).authId, query.personalWorkspaceName);
				}),
			)
			.handle("machines", () =>
				Effect.gen(function* () {
					return yield* machines.listOwned((yield* Relay.Person).authId);
				}),
			)
			.handle("challenge", () =>
				Effect.gen(function* () {
					return yield* machines.challenge((yield* Relay.Person).authId);
				}),
			)
			.handle("inspect", ({ payload, request }) =>
				Effect.gen(function* () {
					const trustCloudflare = yield* TrustCloudflareIp;
					return yield* machines.inspect(
						(yield* Relay.Person).authId,
						payload.userCode,
						clientIpOf(request, trustCloudflare),
					);
				}),
			)
			.handle("approve", ({ payload, request }) =>
				Effect.gen(function* () {
					const trustCloudflare = yield* TrustCloudflareIp;
					return yield* machines.approve(
						(yield* Relay.Person).authId,
						payload,
						clientIpOf(request, trustCloudflare),
					);
				}),
			)
			.handle("remove", ({ params }) =>
				Effect.gen(function* () {
					return yield* machines.removeOwned((yield* Relay.Person).authId, params.machineId);
				}),
			)
			.handle("endpoints", ({ payload }) =>
				Effect.gen(function* () {
					return yield* machines.endpoints((yield* Relay.Person).authId, payload);
				}),
			)
			.handle("unbind", ({ params }) =>
				Effect.gen(function* () {
					return yield* machines.unbind((yield* Relay.Person).authId, params.endpointId);
				}),
			)
			.handle("invites", () =>
				Effect.gen(function* () {
					return yield* invites.listMyInvites((yield* Relay.Person).authId);
				}),
			)
			.handle("accept", ({ params }) =>
				Effect.gen(function* () {
					return yield* invites.acceptInvite((yield* Relay.Person).authId, params.inviteId);
				}),
			)
			.handle("decline", ({ params }) =>
				Effect.gen(function* () {
					return yield* invites.declineInvite((yield* Relay.Person).authId, params.inviteId);
				}),
			);
	}),
).pipe(Layer.provide(PersonAuthLayer));

const WorkspaceHandlers = HttpApiBuilder.group(
	Relay.Api,
	"workspace",
	Effect.fn(function* (handlers) {
		const machines = yield* Machines;
		const accounts = yield* Accounts;
		const invites = yield* Invites;
		return handlers
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					return yield* accounts.createWorkspace((yield* Relay.Person).authId, payload.name);
				}),
			)
			.handle("machines", ({ params }) =>
				Effect.gen(function* () {
					return yield* machines.listWorkspace((yield* Relay.Person).authId, params.workspaceId);
				}),
			)
			.handle("link", ({ params, payload }) =>
				Effect.gen(function* () {
					return yield* machines.link((yield* Relay.Person).authId, params.workspaceId, payload.machineId);
				}),
			)
			.handle("unlink", ({ params }) =>
				Effect.gen(function* () {
					return yield* machines.unlink((yield* Relay.Person).authId, params.workspaceId, params.machineId);
				}),
			)
			.handle("members", ({ params }) =>
				Effect.gen(function* () {
					return yield* invites.listMembers((yield* Relay.Person).authId, params.workspaceId);
				}),
			)
			.handle("role", ({ params, payload }) =>
				Effect.gen(function* () {
					return yield* invites.updateRole(
						(yield* Relay.Person).authId,
						params.workspaceId,
						params.accountId,
						payload.role,
					);
				}),
			)
			.handle("remove", ({ params }) =>
				Effect.gen(function* () {
					return yield* invites.removeMember((yield* Relay.Person).authId, params.workspaceId, params.accountId);
				}),
			)
			.handle("invites", ({ params }) =>
				Effect.gen(function* () {
					return yield* invites.listWorkspaceInvites((yield* Relay.Person).authId, params.workspaceId);
				}),
			)
			.handle("invite", ({ params, payload }) =>
				Effect.gen(function* () {
					return yield* invites.createInvite(
						(yield* Relay.Person).authId,
						params.workspaceId,
						payload.email,
						payload.role,
					);
				}),
			)
			.handle("resend", ({ params }) =>
				Effect.gen(function* () {
					return yield* invites.resendInvite((yield* Relay.Person).authId, params.workspaceId, params.inviteId);
				}),
			)
			.handle("revoke", ({ params }) =>
				Effect.gen(function* () {
					return yield* invites.revokeInvite((yield* Relay.Person).authId, params.workspaceId, params.inviteId);
				}),
			);
	}),
).pipe(Layer.provide(PersonAuthLayer));

const MachineHandlers = HttpApiBuilder.group(
	Relay.Api,
	"machine",
	Effect.fn(function* (handlers) {
		const machines = yield* Machines;
		return handlers
			.handle("register", ({ payload, request }) =>
				Effect.gen(function* () {
					const trustCloudflare = yield* TrustCloudflareIp;
					return yield* machines.register(payload.jws, clientIpOf(request, trustCloudflare));
				}),
			)
			.handle("poll", ({ payload }) => machines.poll(payload.jws))
			.handle("heartbeat", ({ payload }) => machines.heartbeat(payload.jws))
			.handle("revoke", ({ payload }) => machines.revoke(payload.jws))
			.handle("check", ({ payload }) => machines.check(payload.jws));
	}),
);

/** CodeWork's managed `iroh-relay` hosts. `IROH_RELAYS` (comma-separated) replaces them for a local or self-hosted Relay. */
const managedRelays = ["https://iroh.sg.codework.sh"];

const irohRelays = Config.String("IROH_RELAYS").pipe(
	Config.map((value) =>
		value
			.split(",")
			.map((url) => url.trim())
			.filter((url) => url !== ""),
	),
	Config.withDefault(managedRelays),
);

const IrohHandlers = HttpApiBuilder.group(
	Relay.Api,
	"iroh",
	Effect.fn(function* (handlers) {
		const machines = yield* Machines;
		const relays = yield* irohRelays;
		return handlers
			.handle("auth", ({ headers }) => machines.irohAuth(headers["x-iroh-endpoint-id"]))
			.handle("relays", () => Effect.succeed({ relays }));
	}),
).pipe(Layer.provide(IrohAuthLayer));

/** The relay's routes, independent of the runtime that serves them. Requires `SqlClient`. */
export const routes = Layer.mergeAll(
	HttpApiBuilder.layer(Relay.Api).pipe(
		Layer.provide([MeHandlers, WorkspaceHandlers, MachineHandlers, IrohHandlers]),
		Layer.provide(Invites.layer),
		Layer.provide(Mailer.layer),
		Layer.provide(Machines.layer),
		Layer.provideMerge(Accounts.layer),
		Layer.provide(Clerk.layer),
	),
	HttpRouter.add("GET", "/", HttpServerResponse.html(home)),
	HttpRouter.cors({
		allowedOrigins: [...desktopOrigins],
		allowedMethods: ["GET", "POST", "PATCH", "DELETE"],
		// Effect's HTTP client also sends trace context with every request.
		allowedHeaders: ["authorization", "content-type", "b3", "traceparent", "tracestate"],
	}),
);
