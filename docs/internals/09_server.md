# Server

The RPC server (`codework serve`) is the only place an agent runs. It serves one home's harness over Effect RPC on two transports: a local/direct WebSocket listener and an optional peer-to-peer Iroh QUIC listener (`ALPN = "codeworkrpc/1"`). The CLI, the desktop app server and widget backends are all its clients. This page holds the rules for the contract, who may call it, how clients find it and how it stops.

## One Contract

The contract is [host.ts](../../packages/schema/src/host.ts) in `@codeworksh/schema`, with its wire data records split into [records.ts](../../packages/schema/src/host/records.ts), event envelopes in [envelope.ts](../../packages/schema/src/host/envelope.ts), message parts in [part.ts](../../packages/schema/src/host/part.ts) and the door's middleware and errors in [principal.ts](../../packages/schema/src/host/principal.ts). It is served at a versioned path. The version moves only with a breaking wire change.

The server, the CLI and the desktop app server all import that one `Host.Api` declaration. Wire records live in `host/records.ts` (re-exported by `host.ts` and `@codeworksh/widget/codework`) so the desktop renderer, app contract and widgets load them without pulling in `effect/rpc`, `Host.Api` or server errors. The harness error classes in the contract's error unions live in `packages/schema` beside it, and the harness re-exports them. What runs on the server stays in [packages/codework/src/server](../../packages/codework/src/server): encoding events against the harness's registry, the home's token and the door's implementation.

Event `data` crosses the wire in its encoded form and is decoded lazily on the client against its own registry. Decoded payloads are not wire-safe, and a server may know event types a client does not, such as ones a plugin registers. A client skips a type it cannot decode. It must never fail on one.

Handlers in [handlers.ts](../../packages/codework/src/server/handlers.ts) stay thin and call harness services. Logic written into a handler is missing from the in-process CLI and from ACP.

## Who Is Calling

Every connection is judged once at admission in [door.ts](../../packages/codework/src/server/door.ts) (for WebSocket upgrades) or [iroh.ts](../../packages/codework/src/server/iroh.ts) (for Iroh streams). Both transports attach admitted sockets into one shared `RpcServer.Protocol`. There are four kinds of caller ([principal.ts](../../packages/schema/src/host/principal.ts)):

| Caller | Credential                                                                             | May                                                                             |
| ------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| local  | the home's token, from a direct loopback WebSocket with no forwarding headers          | everything                                                                      |
| device | a one-time ticket (WebSocket) or a paired endpoint key (Iroh)                          | everything except manage devices                                                |
| owner  | an Iroh peer key Relay vouches for as the machine owner's signed-in computer           | everything except manage devices                                                |
| actor  | an Iroh peer key Relay vouches for as a member of a workspace the machine is linked to | read allowlist only (`server.info`, `index.sync`, `thread.sync`, `thread.page`) |

Devices and owners act as root in the harness; a workspace member acts as a user actor. One call runs the other way: only a device may call `device.leave`, to unpair itself.

The home token is offered as the second WebSocket subprotocol, because a browser WebSocket cannot set headers ([door.ts in schema](../../packages/schema/src/door.ts)). The listener selects the fixed first one, so the token is never echoed back. Any WebSocket request with an `Origin` header is refused, and the home token is never accepted over Iroh, from a non-loopback peer, or from a loopback peer carrying forwarding headers (`X-Forwarded-For`, `Forwarded`, `X-Forwarded-Proto`, `X-Real-IP`). That makes a same-machine reverse proxy such as `tailscale serve`, NGINX or Caddy safe in front of `127.0.0.1`: proxied requests are always treated as remote and require a paired device ticket. Binding to `0.0.0.0` does not open the server to the network; another computer must pair, or connect over Iroh as a caller Relay vouches for.

After admission the door files the connection under a random key and injects it after the client's own request headers, so a client cannot spoof another connection's key. Ending a connection closes its socket and drops its in-flight calls.

The token is fresh on every start and lives only in `<home>/service.json`, written 0600. A `<home>/token` file left by an older build is deleted on start.

## Iroh Listener and Actor Authorization

When the optional `@number0/iroh` native binding is present, `codework serve` binds one Iroh endpoint keyed by the machine's Ed25519 identity key in `machine.json` ([iroh.ts](../../packages/codework/src/server/iroh.ts)). The endpoint id is the lowercase hex of that key. If the binding is absent (for example on unsupported platforms) or cannot bind, the server logs a warning and continues serving over WebSocket only.

Every incoming Iroh connection opens one bidirectional QUIC stream framed with a 4-byte big-endian length prefix and UTF-8 JSON ([iroh.ts in schema](../../packages/schema/src/iroh.ts)). The client sends one `Hello` frame (`pair`, `device`, or `actor`), and the machine verifies the peer's QUIC-authenticated `remoteId()` before replying and handing the stream to the shared RPC protocol.

- **`pair`** exchanges a live pairing code, binding `remoteId()` as the new device's key without needing Relay.
- **`device`** checks `remoteId()` against the stored device key and idle lifetime (`Pairing.admit`), granting root authority without Relay.
- **`actor`** refuses reserved root claims (`local` / `local`) locally, then asks [authority.ts](../../packages/codework/src/server/authority.ts) to check `(remoteId, actor)` with Relay (`POST /v1/machines/check`). Unregistered or `leaving` machines refuse immediately. Relay answers which access it grants, and the `welcome` names it: `owner` admits the connection as an owner, `view` as a workspace member, whose every call passes the door's read allowlist before any handler runs and fails with `Server.Forbidden` otherwise. Both hold a standing answer refreshed at half-life and fail closed if Relay refuses or becomes unreachable within the answer's lifetime. An answer that grants a different access than at admission ends the connection, so a connection never changes what it may do under it. Unregistering, `leaving` and `MachineRevoked` end every owner and member connection at once.

The machine trusts Relay to say who owns it. That is a deliberate trade: whoever can sign in as a machine's owner controls every machine that account registered, with no pairing and no step on the machine. Pairing stays the way to grant control that needs neither Relay nor an account. A computer that is both paired and signed in as the owner keeps using its pairing, which keeps working while Relay is down.

## Pairing Is Full Authority

Pairing ([pairing.ts](../../packages/codework/src/server/pairing.ts), wire in [schema/pairing.ts](../../packages/schema/src/pairing.ts)) works like SSH keys. Each side holds a key and keeps the other's public half. Only signatures cross the wire.

1. A local caller asks for a code (`codework machine pair`). The code is short-lived, single use and held in memory.
2. The other computer posts the code, a label and its public key to the devices route. It gets back its device id and this machine's identity key.
3. For each socket, the device signs a proof naming this machine's key, with a fresh nonce. The tickets route answers with a single-use ticket signed by the machine key. The device offers the ticket where a local client offers the token.

A paired device can do anything a local caller can, except pair, list or revoke devices. The CLI prints that warning with every code. Revoking a device ends its open connections at once, not on the next call.

Refusals are signed and echo the proof's nonce. This lets a device tell a real refusal from a wrong machine or an impostor, and read the machine's clock to report skew ([apps/server/src/pairing.ts](../../apps/server/src/pairing.ts)). A refusal never says why.

The identity key that signs tickets is the home's identity in `machine.json`—the same Ed25519 key that derives the Iroh endpoint id and signs Relay requests. See [relay](./10_relay.md).

## Transport Security on HTTP and WebSocket

Direct loopback connections without forwarding headers keep plain HTTP/WS for the local CLI and the local desktop app (`This Machine`), and Iroh QUIC (`codeworkrpc/1`) is always E2E TLS 1.3 mTLS encrypted from packet 1.

All other HTTP and WebSocket requests (`POST /api/v1/devices`, `POST /api/v1/tickets`, and WebSocket upgrades on `/rpc/...`) must arrive over TLS terminated at loopback or a configured `server.trustedProxy` proxy (`X-Forwarded-Proto: https` or `Forwarded: proto=https`, checked in [forwarded.ts](../../packages/schema/src/forwarded.ts)). By default, plain non-loopback requests from public IPs are refused with `403 Forbidden` (`public_peer`) and plain requests from private, link-local, ULA, or RFC 6598 (`100.64.0.0/10`) peers are refused with `426 Upgrade Required` (`tls_required`). RFC 6598 (`100.64.0.0/10`) is shared by Tailscale IPv4, ISP CGNAT, and Cloudflare WARP, so it is never treated as proof of encryption.

Operators running over plain Tailscale/WireGuard IPs without `tailscale serve`, on air-gapped private LANs, or on platforms without `@number0/iroh` may opt in with `--allow-insecure-http` (precedence: `--allow-insecure-http` / `--no-allow-insecure-http` > `CODEWORK_ALLOW_INSECURE_HTTP` > `server.allowInsecureHttp` in user settings; ignored in project settings). The server logs a startup warning when enabled. That flag relaxes only TLS on the HTTP/WS listener for all plain HTTP/WS traffic; auth, pairing codes, tickets, loopback-only home token checks, `Origin` checks, and Iroh QUIC stay strictly enforced.

On the desktop app server ([apps/server/src/codework.ts](../../apps/server/src/codework.ts), [apps/server/src/servers.ts](../../apps/server/src/servers.ts)), direct URLs are treated as untrusted hints: every direct WebSocket verifies the machine's Ed25519 signature over the ticket grant and nonce before opening the RPC socket, pairing verifies any supplied Endpoint ID against the returned machine key, and a machine paired or upgraded over Iroh or `wss://` can never downgrade to plain `ws://`.

Paired devices persist in `<home>/devices.json`. Codes, tickets and spent nonces live in memory. A restart forgets pending codes. A proof used just before a restart is good once more after it.

## Finding the Server

A server advertises itself in `<home>/service.json` ([registration.ts](../../packages/codework/src/server/registration.ts)). The file is a hint, never proof. A caller reads the endpoint and the token, calls `server.info`, and believes the file only when the live pid matches ([discovery.ts](../../packages/codework/src/server/discovery.ts)). A file left by a crash, or a reused port, must not pass for a live server. [health.ts](../../packages/codework/src/server/health.ts) turns every failure into "no", so callers never wrap it in a catch.

One home has one discoverable server. A running server re-checks the file on an interval. If the file names another server, this one has lost discovery and shuts itself down rather than run where nothing can find or stop it.

The CLI sends the home's token only to the server `service.json` names ([service.ts](../../packages/codework/src/cli/service.ts)). A `--server` URL must be that server or a loopback alias of it. Any other server, however local it looks, may belong to someone else. So the CLI only ever reaches its own home's server. Other machines are reached by the desktop app server, as a paired device.

## `serve` and `service`

`codework serve` runs in the foreground. `codework service start` finds a live server for the home or spawns a detached `serve --service` that logs to `<home>/log/server.log`. It is a plain detached process; nothing registers it with the OS. When two callers race, only the one that binds the port registers, and both adopt the winner. A contender that does not win is stopped, so no unmanaged server is left behind. `start` replaces a live server only when it runs a different build; `restart` always replaces it.

## In-Process and `--server`

The CLI runs the harness in-process when there is no `--server`, and that mode stays supported. Both modes use the same home and database, so `run` and `serve` must build the harness from the same options ([harness.ts](../../packages/codework/src/cli/harness.ts)). A session made by one must be readable by the other. With `--server`, flags that configure the harness (`--database`, `--user-config-dir`) belong on `serve` and are refused on the client.

Threads are shared, so the event stream a CLI client reads carries other clients' work too. [client.ts](../../packages/codework/src/server/client.ts) attributes every terminal event to its own prompt before believing it.

Browser callbacks stay on the client machine because a localhost redirect cannot cross RPC. For `codework connector` and the desktop app, the client binds a local loopback listener on `/oauth/callback` and passes its base redirect URI to `connections.oauth.start`; the host runs discovery, selects CIMD (shared or per-server `/oauth/callback/<id>`) or DCR, returns the final `redirectUrl`, and validates the full observed callback URL (`state`, path, `iss`, and any `127.0.0.1` → `localhost` rewrite) in `connections.oauth.finish` ([oauth.ts](../../packages/codework/src/connector/oauth.ts)). Legacy `codework auth` still runs the full login in the CLI and sends the resulting credentials to the server ([oauth.ts](../../packages/codework/src/server/oauth.ts)).

## Two Ways to Keep Up

`event.subscribe` is the live feed ([feed.ts](../../packages/codework/src/server/feed.ts)). Each event is encoded once and shared by every subscriber. Each subscriber has a bounded queue, and its filter runs before an event takes a place in it. A client that falls behind fails alone with an overflow. An event that cannot be encoded is a server bug and disconnects every subscriber. Types outside the registry are dropped before they reach any queue. The feed replays no durable history. With `types`, it first sends the last event of each type a space daemon published. Those are kept in the store's `space_state`, so a client that connects after a restart still sees each space's git status and skills before the space mounts again, and a stopped sandbox is never woken to read them.

The `server.connected` frame is a readiness barrier. It is sent only after the subscriber is registered, so a prompt sent after it cannot land in a gap.

Durable catch-up goes through the sync RPCs (`index.sync`, `thread.sync`, `usage.sync`, `session.log`). They read store revisions from a cursor, then follow new commits ([rows.ts](../../packages/codework/src/server/rows.ts)). They never drop rows for a slow client. A client that resumes against a different store, such as a restored backup, is told to read from zero. Text deltas are never stored, so they arrive only live.

## Shutdown

The order is fixed in [server.ts](../../packages/codework/src/server/server.ts). Before the listener opens, every execution the last process left open gets a durable interrupt, so a client never sees a dead execution as live. The runs it cut off then resume in the background. On shutdown, interactive terminals (`TerminalManager.shutdown`) close first and release standalone sandbox holds, active runs are interrupted with reason `shutdown`, and then managed sandboxes are stopped. External sandboxes are left running. Both steps are bounded so a provider cannot hold the process open. A stop that is cut short is persisted as faulted and recovers on the next mount. The registration is removed after that, and only if it still names this server.

## Interactive Terminals

`terminal.*` RPCs (`terminal.wake`, `open`, `list`, `attach`, `write`, `resize`, `clear`, `restart`, `close`) delegate to [TerminalManager](../../packages/harness/src/terminal/manager.ts), which owns PTY processes and an authoritative host VT instance (`@codeworksh/vt`, private workspace package bundling `libghostty-vt` WASM) per terminal so reattaching or multi-device clients receive exact state snapshots and detached DSR/DA queries are answered on the host. `terminal.*` is excluded from `actorAllowlist`, so read-only `actor` callers are refused at the door with `Forbidden`. Opening a terminal never wakes a stopped remote sandbox (`terminal.wake` does so explicitly); revoking a sandbox hold (`SandboxController.stop`) synchronously evicts in-flight and running terminals on that sandbox.

## Reverse MCP Bridge

`mcp.bridge.attach` (push stream) and `mcp.bridge.send` (unary reply) let a trusted client expose an in-memory MCP server to harness runs without writing `mcp.json` ([bridge.ts](../../packages/harness/src/mcp/bridge.ts)). `actor` callers are rejected at the door (`Server.Forbidden`). Each bridge name has one active owner keyed by the door-injected `Principal.ConnectionKey` (unforgeable): `mcp.bridge.send` rejects any other connection, a newer attach for the same name takes over (last-writer-wins) and closes the prior stream, and ending the stream detaches the server immediately.

## ACP

`codework acp` ([acp](../../packages/codework/src/acp)) serves the Agent Client Protocol on stdio for editors. It is a best-effort add-on, not a surface. It always runs its own harness in-process and never talks to an RPC server. Its shutdown mirrors the server's: when the editor disconnects, active runs are interrupted and managed sandboxes stopped. stdout carries the protocol, so logs go to stderr.
