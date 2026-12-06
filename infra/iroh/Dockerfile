FROM rust:1.91-bookworm AS builder

RUN cargo install --locked iroh-relay --version 1.6.0 --features server --root /out

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=builder /out/bin/iroh-relay /usr/local/bin/iroh-relay
COPY relay.toml /etc/iroh-relay/relay.toml
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

VOLUME ["/data"]
EXPOSE 80/tcp 443/tcp 7842/udp

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
