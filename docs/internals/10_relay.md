# Relay

Relay ([infra/relay](../../infra/relay)) is the cloud API and authorization server for accounts, workspaces, machines and endpoint keys. It records who belongs to a workspace, which registered machines are linked to shared workspaces, and whether each machine is online. It answers access checks for read-only workspace members and admits endpoints to managed `iroh-relay` hosts ([infra/iroh](../../infra/iroh)). It never runs an agent and never carries RPC payloads. This page holds the trust model and the rules that span Relay, the CLI and the desktop app.

## Registered, Linked and Paired

Three relationships stay distinct:

| Relationship | Made with                                                  | Grants                                                                              |
| ------------ | ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Paired       | a one-time code from the machine's server                  | full root authority over that server, offline and without Relay                     |
| Registered   | `codework connect`, approved by a person                   | ownership of a machine UUID in Relay (personal inventory across devices)            |
| Linked       | `POST /v1/workspaces/:wid/machines` by the machine's owner | read-only view access (`view`) to that machine for members of that shared workspace |

The machine holds no workspace state. `<home>/machine.json` stores only its UUID, its Ed25519 identity key, its optional given name, and the single Relay URL it registered with (`relay: { url, leaving? }`). Linking and unlinking happen solely in Relay; the machine is never told.

## Trust Model

Relay decides who may view a registered machine over Iroh:

- A compromised Relay or a stolen member account can read sessions on registered machines that are online.
- The machine enforces two invariants without trusting Relay: any actor Relay admits can call only the read allowlist (`server.info`, `index.sync`, `thread.sync`, `thread.page`), and no actor can claim root (`local` / `local`).
- An unregistered machine, or one whose owner deregisters it (`codework disconnect`), refuses all actor connections and stays reachable by root (loopback and paired devices) only.
- Authorization fails closed: each actor connection refreshes its answer from Relay at half-life and closes if Relay refuses or cannot be reached within the answer's lifetime. While Relay is down, member connections end and root carries on unaffected.

## One Contract, Three Kinds of Caller

The API is declared once in [packages/schema/src/relay.ts](../../packages/schema/src/relay.ts). Relay implements it, and the CLI and desktop renderer call it with typed clients.

- **People** call with a Clerk session token as a bearer ([clerk.ts](../../infra/relay/src/clerk.ts)). Relay takes only the verified subject from it and reads email and name from Clerk once on first call. Clerk being unreachable is `Unavailable`, never `Unauthorized`. CORS admits only the desktop renderer's origins ([http.ts](../../infra/relay/src/http.ts)), so the renderer talks to Relay directly.
- **Machines** never hold a session. Every machine request body is one compact Ed25519 JWS ([jws.ts](../../packages/schema/src/jws.ts)) signed with the machine's identity key. Claims name the operation in `op` and carry `iat` checked against a short freshness window. `revoke` also carries a `jti` persisted in Relay's database to prevent replay across instances.
- **Managed `iroh-relay` hosts** call `POST /v1/iroh/auth` with a shared bearer token (`IROH_AUTH_TOKEN`) and `X-Iroh-Endpoint-Id`. Relay answers `200` with body `true` for a live registered machine, a live `devkey`, or a live `vouch`.
- **Anyone** may read `GET /v1/iroh/relays`, the `iroh-relay` hosts Relay's operator runs: a code default, replaced by `IROH_RELAYS`. The list is public because admission is per endpoint. Machines and the desktop app server read it from their Relay before binding their Iroh endpoint and keep the last answer (`<home>/relays.json`, the app server's `kv`), so clients name no relay host and a new region is a Relay deploy, not a client release. `CODEWORK_IROH_RELAYS` overrides it on a client; a changed list applies at the next start.

A person's first call to `/v1/me` creates their account and a permanent personal workspace (`slug = 'local'`). `local` holds no `link` rows: personal inventory comes directly from `GET /v1/machines`, and Relay refuses linking to or checking against `local`. Team workspaces get a unique slug (`slug.ts`) and hold shared `link` rows.

## Machine Identity, Registration and Rebuilds

One Ed25519 identity key in `<home>/machine.json` ([file.ts](../../packages/codework/src/machine/file.ts)) serves every purpose: signing pairing tickets, deriving the Iroh endpoint id (lowercase hex of the 32-byte public key), and signing Relay requests. `serve` creates `machine.json` with a generated UUID and key on first start.

- **Register (`codework connect`):** [machine/relay.ts](../../packages/codework/src/machine/relay.ts) submits the machine UUID and identity key to Relay, gets a short user code, and polls with that key. A signed-in person approves the code and becomes the machine's owner; the machine's next signed poll activates the row and saves `relay.url`.
- **Rebuilt machines (`--machine-id <uuid>`):** A home that has not registered yet may claim an existing UUID with `--machine-id <uuid>` (UUIDs only). Only that machine's existing owner may approve the replacement, which swaps the identity key and endpoint id on the existing `machine` row while keeping its workspace links intact. Relay refuses a known key under a different UUID.
- **Deregister (`codework disconnect`):** Revokes the machine (`revoked_at` set) and deletes all of its `link` rows so the machine's UUID keeps its owner for future re-registration while members lose access immediately. If Relay is unreachable, the machine writes `leaving: true`, drops all open actor connections immediately, and retries `revoke` on each heartbeat until confirmed.

## Access Check and Endpoint Keys

- **`devkey` (`POST /v1/endpoints`):** On sign-in, the desktop app server signs `{ op: "endpoint.bind", sub: accountId, iat }` with its install's `deviceKey` (embedding its public JWK) and posts it under the signed-in person's Clerk token. Relay verifies the signature, freshness, and `sub === caller.accountId` before binding that Iroh endpoint id to the account. Sign-out calls `DELETE /v1/endpoints/:endpointId`.
- **`vouch` (`POST /v1/endpoints`):** A signed-in account may vouch for paired peers' endpoint ids (capped per account) so unlinked machines can still use the managed `iroh-relay` for owner-only pairing and root access. Vouches admit to `iroh-relay` only and never authorize `check`.
- **`POST /v1/machines/check`:** The single place workspace read authorization lives. Given a machine's signed `{ endpoint, actor, action }`, Relay returns `{ allowed: true, name }` only when the machine is registered (not revoked), `endpoint` is bound in `devkey` to `actor.id`, `actor.scope` is a shared workspace (`slug !== 'local'`) the account belongs to, and the machine is linked to that workspace. A `MachineRevoked` response tells an outdated or replaced machine to clear its local `relay` state and drop open actor connections.

## Roles

Owners, admins and members belong to shared workspaces. Only a machine's owner may register a replacement for its UUID, deregister it, or link it to a shared workspace. Both the machine's owner and a workspace owner or admin may unlink it from that workspace.

## Heartbeats

The heartbeat runs in the RPC server ([heartbeat.ts](../../packages/codework/src/machine/heartbeat.ts)), sending one signed request per machine (carrying its current host facts and home `iroh-relay` URL). A heartbeat failure is never fatal; local work never waits on Relay. If Relay answers `MachineRevoked`, the server clears `relay` from `machine.json` and drops open actor connections.

## Running Relay

Relay is an Effect `HttpApi` over libSQL through `@effect/sql-libsql`, with migrations shipped as code ([migrations.ts](../../infra/relay/src/migrations.ts)). [main.ts](../../infra/relay/src/main.ts) is the Node entry for development and the E2E suite. Production is [worker.ts](../../infra/relay/src/worker.ts) on Cloudflare Workers at `relay.codework.sh`, deployed by [alchemy.run.ts](../../infra/relay/alchemy.run.ts). Both entries serve the same `routes` from [http.ts](../../infra/relay/src/http.ts), so nothing in the handlers may assume Node. Locally the database is a file (`.scratch/relay/relay.db` unless `DATABASE_URL` names another); production is a separate Turso database (`DATABASE_URL` plus `DATABASE_AUTH_TOKEN`). Remote URLs go over HTTP. On Workers, the `workerd` export condition picks `@libsql/client`'s web build, which can't open a file. Managed `iroh-relay` configuration lives in [infra/iroh](../../infra/iroh).

The Node entry migrates when it starts. The Worker never does: every cold isolate would race to apply the same migrations. The deploy runs [migrate.ts](../../infra/relay/src/migrate.ts) against the database before it uploads the Worker. The Worker that is still live runs against the new schema until the upload finishes, so a migration must leave the schema usable by the code already deployed.

SQLite shapes a few rules that Postgres used to enforce for us:

- **Serialization replaces row locks.** libSQL write transactions begin immediately and hold the database's single write lock until they commit, across every Relay instance. That is why there is no `FOR UPDATE` anywhere: any read-then-write that must not race (activation, approval, linking, the device key and vouch caps) goes in `sql.withTransaction`. A read outside a transaction can be stale by the time a later statement runs.
- **Ids are text.** Relay generates uuidv7 ids itself, and lowercases ids from requests before querying ([sqlite.ts](../../infra/relay/src/sqlite.ts)), because text compares exactly where Postgres's `uuid` type folded case.
- **Times are ISO-8601 UTC text with milliseconds**, written by `strftime` from the database clock, so comparing the text compares the times. Mix in no other format.
- **Foreign keys are enforced** by both the local client and Turso, so `ON DELETE CASCADE` holds. Relay deletes no accounts, workspaces or machines today.
