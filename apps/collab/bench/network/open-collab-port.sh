#!/usr/bin/env bash
# For the runs over the public internet (Addenda 8 and 9 of docs/benchmarks.md): a host
# firewall on the server machine that admits SSH from anywhere and the collab server's port
# from the generator machines only. PostgreSQL and Redis listen on loopback and the private
# address, and the orchestrator reaches them through an SSH tunnel. Run as root on the server
# machine:
#
#   bash apps/collab/bench/network/open-collab-port.sh <generator public IPv4 address>... [port]
#
# It replaces every existing ufw rule (`ufw --force reset`), and incoming traffic that no
# rule admits, on every interface, is denied.
set -euo pipefail

USAGE="usage: open-collab-port.sh <generator public IPv4 address>... [port]"
[ $# -ge 1 ] || {
  echo "$USAGE" >&2
  exit 2
}
# A last argument that is a plain number is the port.
PORT=4400
if [[ ${!#} =~ ^[0-9]+$ ]]; then
  PORT=${!#}
  set -- "${@:1:$#-1}"
fi
[ $# -ge 1 ] || {
  echo "$USAGE" >&2
  exit 2
}

# Single addresses, so that a mistyped argument cannot open the port to everyone.
for generator in "$@"; do
  if ! [[ $generator =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    echo "not an IPv4 address: $generator" >&2
    exit 2
  fi
done

ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow OpenSSH >/dev/null
for generator in "$@"; do
  ufw allow proto tcp from "$generator" to any port "$PORT" >/dev/null
done
ufw --force enable >/dev/null
ufw status verbose
