#!/bin/sh
# Fly delivers UDP only to sockets bound to the fly-global-services address, so QUIC
# address discovery binds there instead of [::] when it resolves.
set -e
config=/etc/iroh-relay/relay.toml
udp=$(getent ahostsv4 fly-global-services 2>/dev/null | awk 'NR==1 { print $1 }' || true)
if [ -n "$udp" ]; then
	sed "s/^quic_bind_addr = .*/quic_bind_addr = \"$udp:7842\"/" "$config" > /tmp/relay.toml
	config=/tmp/relay.toml
fi
exec iroh-relay --config-path "$config" "$@"
