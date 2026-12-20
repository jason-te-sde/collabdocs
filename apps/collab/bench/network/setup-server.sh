#!/usr/bin/env bash
# Sets up the server machine of the network runs (Addendum 7 of docs/benchmarks.md):
# Node, PostgreSQL 17 and Redis 8 listening on this machine's private address and on
# loopback only, a database with the schema, and the dependencies of this repository.
# Run as root from a clone at the commit under test:
#
#   bash apps/collab/bench/network/setup-server.sh <private-address>
#
# Writes /root/bench-urls.env (DATABASE_URL and REDIS_URL with generated passwords, mode 600),
# which the generator machine needs too, and /root/bench-urls-loopback.env, the same by
# 127.0.0.1, for a generator that reaches them through an SSH tunnel. The passwords are
# never printed.
set -euo pipefail

ADDRESS=${1:?usage: setup-server.sh <private-address>}
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)
# shellcheck source=common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

quiet_the_machine
apt-get update -q
apt-get install -y -q curl ca-certificates gnupg git xz-utils

# PostgreSQL 17 from the PostgreSQL project's packages.
install -d /usr/share/postgresql-common/pgdg
curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
  https://www.postgresql.org/media/keys/ACCC4CF8.asc
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo "$VERSION_CODENAME")-pgdg main" \
  >/etc/apt/sources.list.d/pgdg.list
# Redis 8 from Redis's packages. Redis replaced its repository signing key on 2026-12-16 and
# revoked the old one (published at /gpg); the new key is checked against its fingerprint.
REDIS_KEY_FINGERPRINT=7D18B3118601AE8E7164060C1DAFBC586C45B649
curl -fsSL https://packages.redis.io/keys/deb | gpg --dearmor --yes -o /usr/share/keyrings/redis-archive-keyring.gpg
# Every key in the keyring would be trusted, so it must hold that key and no other.
redis_keys=$(gpg --show-keys --with-colons /usr/share/keyrings/redis-archive-keyring.gpg |
  awk -F: '$1 == "pub" { primary = 1; next } $1 == "fpr" && primary { print $10; primary = 0 }')
if [ "$redis_keys" != "$REDIS_KEY_FINGERPRINT" ]; then
  echo "the Redis repository keyring is not exactly the key $REDIS_KEY_FINGERPRINT" >&2
  exit 1
fi
echo "deb [signed-by=/usr/share/keyrings/redis-archive-keyring.gpg] https://packages.redis.io/deb $(. /etc/os-release && echo "$VERSION_CODENAME") main" \
  >/etc/apt/sources.list.d/redis.list
apt-get update -q
apt-get install -y -q postgresql-17 redis

install_node

umask 077
if [ ! -f /root/bench-urls.env ]; then
  pg_password=$(openssl rand -hex 24)
  redis_password=$(openssl rand -hex 24)

  # Only loopback and the private address; scram passwords for connections from the network.
  conf=/etc/postgresql/17/main
  sed -i "s/^#\?listen_addresses = .*/listen_addresses = 'localhost,$ADDRESS'/" "$conf/postgresql.conf"
  echo "host collabdocs_bench bench samenet scram-sha-256" >>"$conf/pg_hba.conf"
  systemctl restart postgresql
  sudo -u postgres psql -q -v ON_ERROR_STOP=1 <<SQL
CREATE ROLE bench LOGIN PASSWORD '$pg_password';
CREATE DATABASE collabdocs_bench OWNER bench;
SQL

  # As on loopback: no persistence. A password, and the same two addresses.
  cat >/etc/redis/bench.conf <<CONF
bind 127.0.0.1 $ADDRESS
requirepass $redis_password
save ""
appendonly no
CONF
  chown redis:redis /etc/redis/bench.conf
  grep -q '^include /etc/redis/bench.conf' /etc/redis/redis.conf ||
    echo "include /etc/redis/bench.conf" >>/etc/redis/redis.conf
  systemctl restart redis-server

  cat >/root/bench-urls.env <<ENV
DATABASE_URL=postgresql://bench:$pg_password@$ADDRESS:5432/collabdocs_bench
REDIS_URL=redis://:$redis_password@$ADDRESS:6379
ENV
fi

# The same services by loopback, for a generator in another region: it reaches them through
# an SSH tunnel to these ports, so the same URLs work on both machines (Addendum 8). Written
# on every run, so a machine set up before the file existed gets it too.
sed "s/@$ADDRESS:/@127.0.0.1:/" /root/bench-urls.env >/root/bench-urls-loopback.env
grep -q "@$ADDRESS:" /root/bench-urls-loopback.env && {
  echo "could not derive the loopback URLs from /root/bench-urls.env" >&2
  exit 1
}

install_dependencies
set -a
# shellcheck source=/dev/null
. /root/bench-urls.env
set +a
(cd "$REPO" && npm run db:deploy)

echo "server machine ready: $(node --version), $(psql --version), $(redis-server --version | cut -d' ' -f1-3)"
