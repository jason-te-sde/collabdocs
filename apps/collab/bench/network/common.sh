# shellcheck shell=bash
# Shared by setup-server.sh and setup-generator.sh (Addendum 7 of docs/benchmarks.md).
# Sourced, not run. Ubuntu 24.04 on x86-64, as root. The script that sources it sets REPO.

# The Node of the loopback runs, so that the two sets differ only in the machines and the network.
NODE_VERSION=v25.6.1

export DEBIAN_FRONTEND=noninteractive

# Nothing that a fresh machine schedules by itself may run during a measurement.
quiet_the_machine() {
  systemctl disable --now unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer \
    motd-news.timer man-db.timer 2>/dev/null || true
  # A first boot may still be holding the package lock.
  while fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock >/dev/null 2>&1; do sleep 2; done
}

# The official build, checked against the checksum list published next to it.
install_node() {
  if [ "$(node --version 2>/dev/null)" = "$NODE_VERSION" ]; then return; fi
  # The official Linux build links against libatomic, which a minimal Ubuntu image lacks.
  apt-get install -y -q libatomic1
  local dir
  dir=$(mktemp -d)
  (
    cd "$dir" || exit 1
    curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz"
    curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
    grep " node-$NODE_VERSION-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum -c -
    tar -xJf "node-$NODE_VERSION-linux-x64.tar.xz" -C /usr/local --strip-components=1
  )
  rm -rf "$dir"
  node --version
}

# The dependencies of the repository this script is in, as CI installs them.
install_dependencies() {
  (cd "${REPO:?}" && npm ci --no-audit --no-fund)
}
