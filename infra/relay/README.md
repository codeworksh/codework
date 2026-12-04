# Relay

Relay is the cloud API and authorization server for accounts, workspaces, machines and endpoint keys, served at `relay.codework.sh`. The desktop app calls it for the signed-in person's workspaces, personal machine inventory and shared workspace links; `codework connect` and the RPC server call it to register, heartbeat, deregister and check workspace read access; managed `iroh-relay` hosts call it to admit endpoints.

Relay never runs an agent and never carries RPC traffic. Read [docs/internals/10_relay.md](../../docs/internals/10_relay.md) before changing auth, signing, links or access checks.

## Responsibilities

- Creating a person's account and personal workspace (`local`) on their first call to `/v1/me`.
- Creating shared workspaces, managing links between owned machines and shared workspaces, and listing personal (`GET /v1/machines`) and shared workspace (`GET /v1/workspaces/:wid/machines`) machines with online status, endpoint id and home `iroh-relay` URL.
- Running machine registration (`POST /v1/machines`, `/v1/machines/poll`, `/v1/machines/approve`) under stable UUIDs, including owner-only replacement of rebuilt machines.
- Accepting signed heartbeats, revokes and read-access checks (`POST /v1/machines/check`).
- Binding desktop device keys and per-account vouches (`POST /v1/endpoints`), and answering `iroh-relay` admission callouts (`POST /v1/iroh/auth`).

People call with a Clerk session token. Machines never hold a session: every machine request is one compact JWS signed with its identity key. `iroh-relay` hosts call `/v1/iroh/auth` with a shared bearer token (`IROH_AUTH_TOKEN`). Keep the three kinds of caller apart.

## Code Map

- [`src/main.ts`](./src/main.ts) is the Node entry: it migrates, then serves on `HOST` and `PORT`.
- [`src/http.ts`](./src/http.ts) wires the HTTP handlers, person auth and CORS.
- [`src/accounts.ts`](./src/accounts.ts) holds accounts, workspaces and membership.
- [`src/machines.ts`](./src/machines.ts) holds connects, approvals, links, heartbeats and revokes.
- [`src/clerk.ts`](./src/clerk.ts) wraps the auth vendor behind token verification and profile lookup.
- [`src/db.ts`](./src/db.ts) and [`src/migrations.ts`](./src/migrations.ts) are the Postgres client and its migrations, shipped as code. Keep schema and migration changes together.
- [`test`](./test) runs real connects against a real Relay and Postgres.

The API contract lives in [`packages/schema/src/relay.ts`](../../packages/schema/src/relay.ts). Relay implements it, and the CLI and desktop renderer call it with typed clients. The machine side of connect lives in [`packages/codework/src/machine`](../../packages/codework/src/machine).

## Working Locally

Relay needs Postgres and a Clerk secret key. `pnpm db` starts the local Postgres from [`compose.yaml`](./compose.yaml) on port 55432, and `pnpm start` serves Relay on it:

```sh
cd infra/relay
pnpm db
pnpm start
```

`pnpm start` reads `CLERK_SECRET_KEY` from the repo root's `.env.local`, as the tests do, and uses the compose database unless `DATABASE_URL` says otherwise. Variables you export win over the file.

Migrations are still edited in place before release, so a database made before one changed can fail with a missing column. `docker compose down -v`, then `pnpm db`, starts over with an empty one.

It listens on `127.0.0.1:8787` by default. Set `HOST=0.0.0.0` so machines on other hosts can reach it, and point a CLI at it with `CODEWORK_RELAY_URL`.

```sh
pnpm test
pnpm typecheck
```

The tests start Postgres in Docker, spawn Relay on a fresh database and create a Clerk test user. They take `CLERK_SECRET_KEY` from the environment or the repo root `.env.local`, and skip when it is missing.
