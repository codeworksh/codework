# Managed Iroh Relay (`infra/iroh`)

Deployment and local development configuration for CodeWork's managed `iroh-relay` server (`iroh.us.codework.sh`).

`iroh-relay` forwards end-to-end encrypted QUIC ciphertext when direct peer-to-peer UDP hole punching does not succeed, and serves QUIC Address Discovery on UDP 7842. It holds no keys, no session data, and no workspace state; every incoming connection is admitted via an HTTP callout (`POST /v1/iroh/auth`) to Relay (`infra/relay`).

## Admission Callout

On each endpoint connection, `iroh-relay` sends `POST /v1/iroh/auth` with:

- `X-Iroh-Endpoint-Id: <64-hex endpoint id>`
- `Authorization: Bearer <IROH_RELAY_HTTP_BEARER_TOKEN>`

Relay returns `200` with body `true` when the endpoint is a live registered machine, a live desktop `device_key`, or a live per-account `vouch`, and `200` with body `false` otherwise.

## Local Development

Start local Relay with `IROH_AUTH_TOKEN` set, then run `iroh-relay` with [`dev.toml`](./dev.toml):

```sh
# Terminal 1: local Relay
cd infra/relay && IROH_AUTH_TOKEN=dev-secret pnpm start

# Terminal 2: local iroh-relay (HTTP on 127.0.0.1:3340)
IROH_RELAY_HTTP_BEARER_TOKEN=dev-secret iroh-relay --dev --config-path infra/iroh/dev.toml
```

Point `codework serve` and the desktop app at the local relay:

```sh
export CODEWORK_IROH_RELAYS=http://127.0.0.1:3340
```

## Deploying to Fly.io

1. Create the Fly app, dedicated IPv4 (required for UDP 7842), IPv6, and certificate storage volume:
   ```sh
   fly apps create codework-iroh-us
   fly ips allocate-v4
   fly ips allocate-v6
   fly volumes create iroh_certs --region iad --size 1
   ```
2. Point DNS `A` and `AAAA` records for `iroh.us.codework.sh` at the allocated addresses.
3. Set the shared bearer token (matching `IROH_AUTH_TOKEN` on Relay):
   ```sh
   fly secrets set IROH_RELAY_HTTP_BEARER_TOKEN="<shared-secret>"
   ```
4. Deploy:
   ```sh
   cd infra/iroh && fly deploy
   ```
