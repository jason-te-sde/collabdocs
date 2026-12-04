#!/usr/bin/env bash
# Sets up the generator machine of the network runs (Addendum 7 of docs/benchmarks.md):
# Node, the dependencies of this repository, and a key of its own for starting the server
# on the server machine. Run as root from a clone at the commit under test:
#
#   bash apps/collab/bench/network/setup-generator.sh
#
# Prints the public half of the key, which goes into the server machine's
# /root/.ssh/authorized_keys; /root/bench-urls.env is copied from the server machine.
set -euo pipefail

export REPO
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)
# shellcheck source=common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

quiet_the_machine
apt-get update -q
apt-get install -y -q curl ca-certificates git xz-utils iputils-ping

install_node
install_dependencies

[ -f /root/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -C bench-generator -f /root/.ssh/id_ed25519
echo "generator machine ready: $(node --version)"
cat /root/.ssh/id_ed25519.pub
