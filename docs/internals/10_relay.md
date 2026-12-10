# Relay

Relay ([infra/relay](../../infra/relay)) is the cloud API and authorization server for accounts, workspaces, machines and endpoint keys. It records who belongs to a workspace, which registered machines are linked to shared workspaces, and whether each machine is online. It answers access checks for machine owners and read-only workspace members, and admits endpoints to managed `iroh-relay` hosts ([infra/iroh](../../infra/iroh)). It never runs an agent and never carries RPC payloads. This page holds the trust model and the rules that span Relay, the CLI and the desktop app.

## Registered, Linked and Paired

Three relationships stay distinct:

| Relationship | Made with                                                  | Grants                                                                                       |
| ------------ | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Paired       | a one-time code from the machine's server                  | full root authority over that server, offline and without Relay                              |
| Registered   | `codework machine register`, approved by a person          | ownership: the owner's signed-in computers get `owner` access, as a paired device, over Iroh |
| Linked       | `POST /v1/workspaces/:wid/machines` by the machine's owner | read-only view access (`view`) to that machine for members of that shared workspace          |

The machine holds no workspace state. `<home>/machine.json` stores only its UUID, its Ed25519 identity key, its optional given name, and the single Relay URL it registered with (`relay: { url, leaving? }`). Linking and unlinking happen solely in Relay; the machine is never told.

## Trust Model

Relay decides who may reach a registered machine over Iroh, and with which access:

- Relay can grant control. Registering a machine trusts Relay to say who its owner is, so a compromised Relay, or anyone who can sign in as the owner, controls every machine that account registered and that is online. We accept this so an owner never has to pair with their own machines. Pairing remains the way to grant control without Relay or an account.
- A compromised Relay or a stolen member account can read sessions on machines linked to that member's workspaces.
- The machine still holds two invariants without trusting Relay: no actor can claim root (`local` / `local`), and an unregistered machine, or one whose owner unregisters it (`codework machine unregister`), refuses every actor and stays reachable by root (loopback and paired devices) only.
- Authorization fails closed: each owner and member connection refreshes its answer from Relay at half-life and closes if Relay refuses, cannot be reached within the answer's lifetime, or grants a different access than before. While Relay is down, owner and member connections end and paired devices carry on unaffected.

## One Contract, Three Kinds of Caller

The API is declared once in [packages/schema/src/relay.ts](../../packages/schema/src/relay.ts). Relay implements it, and the CLI and desktop renderer call it with typed clients.

- **People** call with a Clerk session token as a bearer ([clerk.ts](../../infra/relay/src/clerk.ts)). `Clerk.verify` pins `authorizedParties` to the desktop renderer origins (`codework://app`, `codeworkdev://app`, overridable via `CLERK_AUTHORIZED_PARTIES`) and pins `issuer` from `CLERK_PUBLISHABLE_KEY` (or `CLERK_ISSUER`), rejecting tokens minted for any other origin or Clerk instance while keeping person, machine, and `iroh-relay` verification on separate verifiers and routes. Relay takes only the verified subject from the token and reads email and name from Clerk once on first call. Clerk being unreachable is `Unavailable`, never `Unauthorized`. CORS admits the same desktop renderer origins ([http.ts](../../infra/relay/src/http.ts)), so the renderer talks to Relay directly.
- **Machines** never hold a session. Every machine request body is one compact Ed25519 JWS ([jws.ts](../../packages/schema/src/jws.ts)) signed with the machine's identity key. Claims name the operation in `op` and carry `iat` checked against a short freshness window. `revoke` also carries a `jti` persisted in Relay's database to prevent replay across instances.
- **Managed `iroh-relay` hosts** call `POST /v1/iroh/auth` with a shared bearer token (`IROH_AUTH_TOKEN`) and `X-Iroh-Endpoint-Id`. Relay answers `200` with body `true` for a live registered machine, a live `devkey`, or a live `vouch`.
- **Anyone** may read `GET /v1/iroh/relays`, the `iroh-relay` hosts Relay's operator runs: a code default, replaced by `IROH_RELAYS`. The list is public because admission is per endpoint. Machines and the desktop app server read it from their Relay before binding their Iroh endpoint and keep the last answer (`<home>/relays.json`, the app server's `kv`), so clients name no relay host and a new region is a Relay deploy, not a client release. `CODEWORK_IROH_RELAYS` overrides it on a client; a changed list applies at the next start.

A person's first call to `/v1/me` creates their account and a permanent personal workspace (`slug = 'local'`). `local` holds no `link` rows: personal inventory comes directly from `GET /v1/machines`, and Relay refuses linking to `local` or granting `view` through it. Team workspaces get a unique slug (`slug.ts`) and hold shared `link` rows.

## Machine Identity, Registration and Rebuilds

One Ed25519 identity key in `<home>/machine.json` ([file.ts](../../packages/codework/src/machine/file.ts)) serves every purpose: signing pairing tickets, deriving the Iroh endpoint id (lowercase hex of the 32-byte public key), and signing Relay requests. `serve` creates `machine.json` with a generated UUID and key on first start.

- **Register (`codework machine register`):** [machine/relay.ts](../../packages/codework/src/machine/relay.ts) submits the machine UUID and identity key to Relay (`POST /v1/machines`), gets a short user code, prints its key fingerprint and endpoint id, and polls with that key. Relay captures the requesting IP (`CF-Connecting-IP` on Workers, `Forwarded.client` / socket peer on Node) on the pending pairing row.
  - **Desktop-started registration (challenge-response):** The desktop app first requests a short-lived, single-use challenge bound to the signed-in account (`POST /v1/machines/challenges`) and passes it to `machine.connect`. The machine signs the challenge into its `machine.register` JWS; Relay atomically consumes the challenge and binds the pairing row to that account and challenge. `POST /v1/machines/approve` with a `challenge` succeeds only when the pairing was created with that exact challenge by the approving account, preventing silent approval of a stranger's code.
  - **Terminal code approval (inspect → confirm):** When approving a code printed in a terminal, Settings → Machines first calls `POST /v1/machines/inspect` to display the pending machine's host name, OS/arch, machine ID, key fingerprint, Iroh endpoint ID, requesting IP, and replacement flag before final confirmation. Confirming echoes the inspected `keyId` into `POST /v1/machines/approve`, which requires either `challenge` or `keyId` (`400 BadRequest` for bare `{ userCode }`), refuses any `keyId` mismatch with `409 Conflict`, and refuses another account's challenge-bound code with `403 Forbidden`.
  - **Rate limiting:** Relay enforces SQLite-backed fixed-window limits (`429 TooManyRequests`) on `POST /v1/machines` (per IP and per identity key), `POST /v1/machines/challenges` (per account), and `POST /v1/machines/inspect` / `POST /v1/machines/approve` (per account, per IP, and per-account failed code attempts).
- **Rebuilt machines (`--machine-id <uuid>`):** A home that has not registered yet may claim an existing UUID with `--machine-id <uuid>` (UUIDs only). Only that machine's existing owner may approve the replacement, which swaps the identity key and endpoint id on the existing `machine` row while keeping its workspace links intact. Relay refuses a known key under a different UUID.
- **Unregister (`codework machine unregister`):** Revokes the machine (`revoked_at` set) and deletes all of its `link` rows so the machine's UUID keeps its owner for future re-registration while owners' computers and members lose access immediately. If Relay is unreachable, the machine writes `leaving: true`, drops every owner and member connection immediately, and retries `revoke` on each heartbeat until confirmed.

## Access Check and Endpoint Keys

- **`devkey` (`POST /v1/endpoints`):** On sign-in, the desktop app server signs `{ op: "endpoint.bind", sub: accountId, iat }` with its install's `deviceKey` (embedding its public JWK) and posts it under the signed-in person's Clerk token. Relay verifies the signature, freshness, and `sub === caller.accountId` before binding that Iroh endpoint id to the account. Sign-out calls `DELETE /v1/endpoints/:endpointId`.
- **`vouch` (`POST /v1/endpoints`):** A signed-in account may vouch for paired peers' endpoint ids (capped per account) so unregistered machines can still use the managed `iroh-relay` for pairing and root access. Vouches admit to `iroh-relay` only and never authorize `check`.
- **`POST /v1/machines/check`:** The single place Relay authorizes access to a machine. The machine signs `{ endpoint, actor }`, and `endpoint` must be bound in a live `devkey` to `actor.id`. If that account owns the machine, Relay answers `owner` and asks nothing of `actor.scope`: ownership is a fact about the account and the machine, so no workspace membership or link is involved. Otherwise it answers `view` only when `actor.scope` is a shared workspace (`slug !== 'local'`) the account belongs to and the machine is linked to it, and refuses anything else. A revoked or replaced machine gets `MachineRevoked`, which tells it to clear its local `relay` state and drop every owner and member connection.

## Roles and Invites

Owners, admins and members belong to shared workspaces; personal (`local`) workspaces refuse all invite and member operations. Only a machine's owner may register a replacement for its UUID, unregister it, or link it to a shared workspace. Both the machine's owner and a workspace owner or admin may unlink it from that workspace.

- **Invites are email-only and explicit.** Owners and admins invite by email (defaulting to `member`; admins cannot invite or promote to `owner`, and duplicate pending invites return `409 Conflict` rather than silently extending expiry). Invitees never auto-join: Relay matches pending invites against the caller's Clerk-verified email addresses ([clerk.ts](../../infra/relay/src/clerk.ts)), and the invitee explicitly accepts or declines.
- **Last-owner invariant and machine cleanup.** Removing a member, leaving a workspace, or demoting a role refuses to leave a shared workspace without an owner. Removing or leaving deletes that account's `link` rows in that workspace inside the same transaction so departed members' machines are unlinked immediately.
- **Email delivery is swappable and best-effort.** [mailer.ts](../../infra/relay/src/mailer.ts) posts to `MAIL_URL` ([infra/mail](../../infra/mail)) with `MAIL_AUTH_TOKEN` when configured, or logs and succeeds when unset. Mail failures never roll back an invite.

## Heartbeats

The heartbeat runs in the RPC server ([heartbeat.ts](../../packages/codework/src/machine/heartbeat.ts)), sending one signed request per machine (carrying its current host facts and home `iroh-relay` URL). A heartbeat failure is never fatal; local work never waits on Relay. If Relay answers `MachineRevoked`, the server clears `relay` from `machine.json` and drops every owner and member connection.

## Running Relay

Relay is an Effect `HttpApi` over libSQL through `@effect/sql-libsql`, with migrations shipped as code ([migrations.ts](../../infra/relay/src/migrations.ts)). [main.ts](../../infra/relay/src/main.ts) is the Node entry for development and the E2E suite. Production is [worker.ts](../../infra/relay/src/worker.ts) on Cloudflare Workers at `relay.codework.sh`, deployed by [alchemy.run.ts](../../infra/relay/alchemy.run.ts). Both entries serve the same `routes` from [http.ts](../../infra/relay/src/http.ts), so nothing in the handlers may assume Node. Locally the database is a file (`.scratch/relay/relay.db` unless `DATABASE_URL` names another); production is a separate Turso database (`DATABASE_URL` plus `DATABASE_AUTH_TOKEN`). Remote URLs go over HTTP. On Workers, the `workerd` export condition picks `@libsql/client`'s web build, which can't open a file. Managed `iroh-relay` configuration lives in [infra/iroh](../../infra/iroh).

The Node entry migrates when it starts. The Worker never does: every cold isolate would race to apply the same migrations. The deploy runs [migrate.ts](../../infra/relay/src/migrate.ts) against the database before it uploads the Worker. The Worker that is still live runs against the new schema until the upload finishes, so a migration must leave the schema usable by the code already deployed.

SQLite shapes a few rules:

- **Serialization replaces row locks.** libSQL write transactions begin immediately and hold the database's single write lock until they commit, across every Relay instance. There are no row locks to take, so any read-then-write that must not race (activation, approval, linking, the device key and vouch caps) goes in `sql.withTransaction`. A read outside a transaction can be stale by the time a later statement runs.
- **Ids are text.** Relay generates uuidv7 ids itself, and lowercases ids from requests before querying ([sqlite.ts](../../infra/relay/src/sqlite.ts)), because text compares exactly: an id in another case would match no row.
- **Times are ISO-8601 UTC text with milliseconds**, written by `strftime` from the database clock, so comparing the text compares the times. Mix in no other format.
- **Foreign keys are enforced** by both the local client and Turso, so `ON DELETE CASCADE` holds. Relay deletes no accounts, workspaces or machines today.
