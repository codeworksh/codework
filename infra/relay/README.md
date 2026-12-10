# Relay

Relay is the cloud API and authorization server for accounts, workspaces, machines and endpoint keys, served at `relay.codework.sh`. The desktop app calls it for the signed-in person's workspaces, personal machine inventory and shared workspace links; `codework machine register` and the RPC server call it to register, heartbeat, unregister and check owner and workspace read access; managed `iroh-relay` hosts call it to admit endpoints.

Relay never runs an agent and never carries RPC traffic. Read [docs/internals/10_relay.md](../../docs/internals/10_relay.md) before changing auth, signing, links or access checks.

## Responsibilities

- Creating a person's account and personal workspace (`local`) on their first call to `/v1/me`.
- Creating shared workspaces, inviting teammates by email (with explicit accept/decline, resend and revoke), managing member roles (`owner`, `admin`, `member`), managing links between owned machines and shared workspaces, and listing personal (`GET /v1/machines`) and shared workspace (`GET /v1/workspaces/:wid/machines`) machines with online status, endpoint id and home `iroh-relay` URL.
- Running machine registration (`POST /v1/machines/challenges`, `/v1/machines`, `/v1/machines/poll`, `/v1/machines/inspect`, `/v1/machines/approve`) under stable UUIDs, with challenge-bound desktop connects, two-step identity inspection, requesting IP capture, rate limiting, and owner-only replacement of rebuilt machines.
- Accepting signed heartbeats, revokes and access checks (`POST /v1/machines/check`): owner for the machine's own account, view for linked workspace members.
- Binding desktop device keys and per-account vouches (`POST /v1/endpoints`), and answering `iroh-relay` admission callouts (`POST /v1/iroh/auth`).

People call with a Clerk session token. Machines never hold a session: every machine request is one compact JWS signed with its identity key. `iroh-relay` hosts call `/v1/iroh/auth` with a shared bearer token (`IROH_AUTH_TOKEN`). Keep the three kinds of caller apart.

## Code Map

- [`src/main.ts`](./src/main.ts) is the Node entry: it migrates, then serves on `HOST` and `PORT`.
- [`src/worker.ts`](./src/worker.ts) is the Cloudflare Workers entry, and [`alchemy.run.ts`](./alchemy.run.ts) deploys it. The Worker never migrates; [`src/migrate.ts`](./src/migrate.ts) runs before each deploy.
- [`src/http.ts`](./src/http.ts) wires the HTTP handlers, person auth and CORS.
- [`src/accounts.ts`](./src/accounts.ts) holds accounts, workspaces and membership.
- [`src/invites.ts`](./src/invites.ts) holds email invites, accept/decline, role updates and member removal.
- [`src/mailer.ts`](./src/mailer.ts) is the swappable email delivery seam (`MAIL_URL` + `MAIL_AUTH_TOKEN`, backed by [`infra/mail`](../mail)).
- [`src/machines.ts`](./src/machines.ts) holds connects, approvals, links, heartbeats and revokes.
- [`src/clerk.ts`](./src/clerk.ts) wraps the auth vendor behind token verification and profile lookup.
- [`src/db.ts`](./src/db.ts) and [`src/migrations.ts`](./src/migrations.ts) are the libSQL client and its migrations, shipped as code; [`src/sqlite.ts`](./src/sqlite.ts) holds the helpers for ids, times and booleans. Keep schema and migration changes together.
- [`test`](./test) runs real connects against a real Relay on a libSQL file. [`test/remote.test.ts`](./test/remote.test.ts) is a smoke test against a Relay someone else runs, such as the Worker.

The API contract lives in [`packages/schema/src/relay.ts`](../../packages/schema/src/relay.ts). Relay implements it, and the CLI and desktop renderer call it with typed clients. The machine side of connect lives in [`packages/codework/src/machine`](../../packages/codework/src/machine).

## Working Locally

Relay needs a Clerk secret key and publishable key (or `CLERK_ISSUER`) and nothing else: its database is a libSQL file, created on first start at `.scratch/relay/relay.db` in the repo root.

```sh
cd infra/relay
pnpm start
```

`pnpm start` reads the repo root's `.env.local`, as the tests do: `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` (used to pin the Clerk JWT `iss`, overridable via `CLERK_ISSUER`), optional `CLERK_AUTHORIZED_PARTIES` (comma-separated origins; defaults to `codework://app,codeworkdev://app`), `IROH_AUTH_TOKEN`, and `DATABASE_URL` with `DATABASE_AUTH_TOKEN` when you'd rather use a Turso database than the file. `IROH_RELAYS` (comma-separated) replaces the managed `iroh-relay` hosts that `GET /v1/iroh/relays` lists, for example with a local `iroh-relay`. Variables you export win over the file.

Migrations are still edited in place before release, so a database made before one changed can fail with a missing column. Deleting `.scratch/relay/relay.db` starts over with an empty one.

It listens on `127.0.0.1:8787` by default. Set `HOST=0.0.0.0` so machines on other hosts can reach it, and point a CLI at it with `CODEWORK_RELAY_URL`.

```sh
pnpm test
pnpm typecheck
```

The tests spawn Relay on a fresh libSQL file in a temp directory backed by a local RS256 Clerk vendor so the suite stays fast and repeatable, plus a live Clerk check in `me.test.ts` (skipped when `CLERK_SECRET_KEY` or `CLERK_PUBLISHABLE_KEY` is missing).

## Running the Worker Locally

`vp run dev` runs the Workers build in a local workerd through alchemy, at `http://localhost:1337`. It reads the repo root's `.env.local`, which needs `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` (or `CLERK_ISSUER`), `IROH_AUTH_TOKEN`, and a Turso database in `DATABASE_URL` and `DATABASE_AUTH_TOKEN`: the Worker's libSQL client speaks only HTTP, so a file won't do. It applies migrations first, then starts the Worker. alchemy keeps its state in your Cloudflare account, so it needs your alchemy login (`alchemy login`), even though nothing is deployed.

With the Worker running, the smoke test drives sign-in, a machine connect and revoke, a device key and the `iroh-relay` callout against it. It reads `.env.local` like the other suites:

```sh
RELAY_URL=http://localhost:1337 vp test test/remote.test.ts
```

## Production

Production is the Worker at `https://relay.codework.sh` on Cloudflare (DNS is there too), backed by its own Turso database, never a developer's. Its secrets live in the repo root's `.env.production`:

- `DATABASE_URL`, the database's `libsql://<db>-<org>.turso.io` URL.
- `DATABASE_AUTH_TOKEN`, a token for that database that doesn't expire (`turso db tokens create <db>`).
- `CLERK_SECRET_KEY`, the Clerk production secret key.
- `CLERK_PUBLISHABLE_KEY`, the Clerk production publishable key (used to pin JWT `iss` to `https://clerk.codework.sh`; `CLERK_ISSUER` overrides it, and optional `CLERK_AUTHORIZED_PARTIES` overrides the desktop origins allowlist).
- `IROH_AUTH_TOKEN`, the bearer token the managed `iroh-relay` hosts send. It must match their `IROH_RELAY_HTTP_BEARER_TOKEN` ([infra/iroh](../iroh)).
- `MAIL_URL` and `MAIL_AUTH_TOKEN` _(optional)_, pointing at [`infra/mail`](../mail) (`https://mail.codework.sh`) and its shared bearer token for invite email delivery. When unset, invites work in-app without sending email.

To deploy, from `infra/relay` with your Cloudflare login for alchemy:

```sh
vp run deploy
```

It applies pending migrations to the production database, then deploys the `relay-live` Worker with its secrets and attaches the `relay.codework.sh` custom domain. Values in `.env.production` win over your shell here, so an exported dev variable can't leak into the deploy. Running it again with nothing changed is a no-op, apart from the migration check.

Then check the deploy. Clerk's production instance refuses to create sessions through the API, so the smoke test can't sign in there; check the routes that need no session instead:

```sh
set -a; . ../../.env.production; set +a
curl -i https://relay.codework.sh/v1/me
curl -i -X POST https://relay.codework.sh/v1/iroh/auth -H "x-iroh-endpoint-id: $(openssl rand -hex 32)"
curl -i -X POST https://relay.codework.sh/v1/iroh/auth -H "authorization: Bearer $IROH_AUTH_TOKEN" -H "x-iroh-endpoint-id: $(openssl rand -hex 32)"
```

The first two answer `401`, and the last `200` with body `false`. A real sign-in from the desktop app covers the rest.

Migrations run before the new Worker goes out, so the live Worker briefly serves against the new schema. After the first release, keep migrations additive.
