#!/usr/bin/env bash
# For the runs over the public internet (Addendum 8 of docs/benchmarks.md): a host firewall
# on the server machine that admits SSH from anywhere and the collab server's port from the
# generator machine only. PostgreSQL and Redis listen on loopback and the private address,
# and the generator reaches them through an SSH tunnel. Run as root on the server machine:
#
#   bash apps/collab/bench/network/open-collab-port.sh <generator public address> [port]
set -euo pipefail

GENERATOR=${1:?usage: open-collab-port.sh <generator public address> [port]}
PORT=${2:-4400}

ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow OpenSSH >/dev/null
ufw allow proto tcp from "$GENERATOR" to any port "$PORT" >/dev/null
ufw --force enable >/dev/null
ufw status verbose
