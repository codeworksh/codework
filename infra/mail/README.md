# Mail

Transactional email Worker for CodeWork on Cloudflare Email Service, served at `https://mail.codework.sh`.

Relay (`infra/relay`) calls `POST /v1/invite` with `Authorization: Bearer $MAIL_AUTH_TOKEN` whenever a workspace owner or admin creates or resends an invite. Keeping mail delivery behind this Worker lets Relay stay swappable (any provider implementing `POST /v1/invite` works, and Relay degrades cleanly to in-app invites when `MAIL_URL` is unset).

## Endpoints

- `GET /` — health check (`{ ok: true }`).
- `POST /v1/invite` — authenticated with `Authorization: Bearer $MAIL_AUTH_TOKEN`. Accepts `{ to, workspaceName, inviterName, inviterEmail, role, expiresAt }`, renders the HTML and plain-text invite email, and delivers it via Cloudflare's `send_email` binding.

## Local Development

Under `alchemy dev`, Alchemy lowers the `send_email` binding onto its local email simulator and writes `.eml` files to `.alchemy/local/email` instead of delivering live mail.

```sh
cd infra/mail
vp run dev
```

Point a local Relay at it by setting `MAIL_URL=http://localhost:1337` and `MAIL_AUTH_TOKEN` in the repo root's `.env.local`.

```sh
cd infra/mail
vp test
vp run typecheck
```

## Production

Add the following to the repo root's `.env.production`:

- `MAIL_AUTH_TOKEN` — shared bearer token between `infra/relay` and `infra/mail`.
- `CLOUDFLARE_ZONE_ID` — Cloudflare zone id for `codework.sh`. When set in the `live` stage, Alchemy registers `codework.sh` for Cloudflare Email Sending (`Cloudflare.Email.SendingSubdomain`) so DKIM, SPF and return-path DNS records are provisioned automatically for `notifications@codework.sh`.
- `MAIL_FROM` _(optional)_ — sender address, defaults to `CodeWork <notifications@codework.sh>`.
- `MAIL_APP_URL` _(optional)_ — CTA link base, defaults to `https://codework.sh/join`.

Then deploy `infra/mail` first, followed by `infra/relay` with `MAIL_URL=https://mail.codework.sh` and the same `MAIL_AUTH_TOKEN` in `.env.production`:

```sh
cd infra/mail && vp run deploy
cd ../relay && vp run deploy
```
