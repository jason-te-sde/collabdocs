#!/usr/bin/env bash
# Checks a running deployment from the outside, through Caddy: the sign-in page is served
# by the web app, and a WebSocket handshake on the Socket.IO path reaches the collab server.
#
#   deploy/smoke.sh https://<SITE_ADDRESS> [extra curl options, such as --insecure]
#
# Waits up to two minutes (SMOKE_TRIES, default 60, two seconds apart) for the site to answer. Exits non-zero, saying what failed.
set -euo pipefail

base=${1:?usage: deploy/smoke.sh https://<SITE_ADDRESS> [curl options]}
shift

tries=${SMOKE_TRIES:-60}
answered=no
for _ in $(seq 1 "$tries"); do
  if curl -fsS "$@" -o /dev/null "$base/sign-in" 2>/dev/null; then
    answered=yes
    break
  fi
  sleep 2
done
if [ "$answered" != yes ]; then
  echo "smoke: $base/sign-in did not answer after $tries tries, two seconds apart" >&2
  exit 1
fi

if ! curl -fsS "$@" "$base/sign-in" | grep -q "<title>Sign in"; then
  echo "smoke: $base/sign-in is not the sign-in page" >&2
  exit 1
fi

# The collab server accepts WebSocket only: it answers 101 and then sends Engine.IO's open
# packet, which carries the session id. curl stops after a few seconds of the open socket.
reply=$(curl -sS "$@" --http1.1 --include --no-buffer --max-time 5 \
  -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" \
  -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  "$base/socket.io/?EIO=4&transport=websocket" 2>/dev/null | tr -d '\0' || true)
if ! grep -q "^HTTP/1.1 101" <<<"$reply"; then
  echo "smoke: the WebSocket handshake on /socket.io/ was not accepted:" >&2
  head -5 <<<"$reply" >&2
  exit 1
fi
if ! grep -q '"sid"' <<<"$reply"; then
  echo "smoke: the WebSocket on /socket.io/ opened but the collab server sent no Engine.IO open packet" >&2
  exit 1
fi
echo "smoke: ok ($base: sign-in page served, collab server handshake accepted)"
