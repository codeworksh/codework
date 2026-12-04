# Managed Iroh Relay (`infra/iroh`)

Deployment and local development configuration for CodeWork's managed `iroh-relay` server (`iroh.sg.codework.sh`, Fly app `codework-iroh-sg` in Singapore).

`iroh-relay` forwards end-to-end encrypted QUIC ciphertext when direct peer-to-peer UDP hole punching does not succeed, and serves QUIC Address Discovery on UDP 7842. It holds no keys, no session data, and no workspace state; every incoming connection is admitted via an HTTP callout (`POST /v1/iroh/auth`) to Relay (`infra/relay`).

## Admission Callout

On each endpoint connection, `iroh-relay` sends `POST /v1/iroh/auth` with:

- `X-Iroh-Endpoint-Id: <64-hex endpoint id>`
- `Authorization: Bearer <IROH_RELAY_HTTP_BEARER_TOKEN>`

Relay returns `200` with body `true` when the endpoint is a live registered machine, a live desktop `device_key`, or a live per-account `vouch`, and `200` with body `false` otherwise.

## Local Development

Start local Relay with `IROH_AUTH_TOKEN` set and `IROH_RELAYS` pointing at the local relay, then run `iroh-relay` with [`dev.toml`](./dev.toml):

```sh
# Terminal 1: local Relay, listing the local iroh-relay at GET /v1/iroh/relays
cd infra/relay && IROH_AUTH_TOKEN=dev-secret IROH_RELAYS=http://127.0.0.1:3340 pnpm start

# Terminal 2: local iroh-relay (HTTP on 127.0.0.1:3340)
IROH_RELAY_HTTP_BEARER_TOKEN=dev-secret iroh-relay --dev --config-path infra/iroh/dev.toml
```

`codework serve` and the desktop app read the list from the Relay they use (`CODEWORK_RELAY_URL`). `CODEWORK_IROH_RELAYS=http://127.0.0.1:3340` on either still overrides it.

## Deploying to Fly.io

One `shared-cpu-1x` machine with 256 MB in `sin` runs the relay. `iroh-relay` terminates TLS itself with a Let's Encrypt certificate (TLS-ALPN-01 on 443), because QUIC Address Discovery on UDP 7842 needs the same certificate. Fly passes TCP 80/443 and UDP 7842 through untouched, so no `fly certs` entry is needed. Fly delivers UDP only to sockets bound to `fly-global-services`, so [`entrypoint.sh`](./entrypoint.sh) rewrites `quic_bind_addr` to that address at start.

1. Create the app, a dedicated IPv4 (required for UDP), IPv6, and the certificate volume:
   ```sh
   fly apps create codework-iroh-sg
   fly ips allocate-v4
   fly ips allocate-v6
   fly volumes create iroh_certs --region sin --size 1
   ```
2. In Cloudflare DNS, add `A` and `AAAA` records for `iroh.sg` pointing at the allocated addresses, with the proxy turned off (DNS only). Cloudflare's proxy would terminate TLS and drop UDP, and the relay could not obtain its certificate.
3. Set the shared bearer token. Relay must have the same value as `IROH_AUTH_TOKEN`:
   ```sh
   fly secrets set IROH_RELAY_HTTP_BEARER_TOKEN="<shared-secret>"
   ```
4. Deploy:
   ```sh
   cd infra/iroh && fly deploy
   ```

The relay obtains its certificate on the first TLS connection after DNS resolves to it. Until Relay answers `/v1/iroh/auth`, every endpoint is refused.

Clients learn the hosts from Relay's `GET /v1/iroh/relays`, whose default list lives in [`infra/relay/src/http.ts`](../relay/src/http.ts). A new region is a new Fly app here plus one entry there and a Relay deploy.
