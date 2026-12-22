# CollabDocs

[![ci](https://github.com/jason-te-sde/collabdocs/actions/workflows/ci.yml/badge.svg)](https://github.com/jason-te-sde/collabdocs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

CollabDocs is a real-time collaborative document editor. Edits sync through Yjs over Socket.IO with live cursors, presence and offline editing, and every route and socket event checks the user's role on the document.

![Three editors in one document: a live selection, a live cursor and the presence list](docs/images/editor-two-cursors.png)

The web app (Next.js) signs a short-lived token for each document. The collab server checks the token and the membership when a socket connects, then the role on every message. An accepted update goes to the other sockets at once, is appended to an update log in PostgreSQL, and only after that commit is relayed through Redis to the other collab server instances.

## Features

- Rich-text editor (TipTap) on a Yjs document: concurrent edits merge per character, with no conflicts to resolve.
- Live cursors, selections and a presence list over the Yjs awareness protocol.
- Offline editing: edits stay in IndexedDB, survive a reload, and merge when the connection returns.
- Owner, editor and viewer roles, checked on every REST route and every socket event. A role change applies to an open page without a reload.
- Sign-in with GitHub OAuth or email and password (Auth.js), with email verification and rate limits.
- An update log compacted into snapshots in PostgreSQL; several collab server instances share documents through Redis.
- Configurable limits on message size, message rate, queued bytes and connections.
- Lighthouse performance and accessibility of at least 0.92, desktop and mobile, enforced in CI.

## Quick start

You need Node 22.12 or newer and Docker.

```sh
docker compose up -d                  # PostgreSQL 17 and Redis 7
npm install
cp apps/web/.env.example apps/web/.env
```

In `apps/web/.env`, set `DATABASE_URL` to `postgresql://collabdocs:collabdocs@localhost:5432/collabdocs`, and set `AUTH_SECRET`, `COLLAB_TOKEN_SECRET` and `REDIS_MESSAGE_SECRET` to three different values from `openssl rand -base64 32`. Then start the web app:

```sh
npm run db:deploy                     # apply the migrations
npm run dev -w apps/web               # http://localhost:3000
```

In a second terminal, start the collab server with the same database and secrets:

```sh
export DATABASE_URL=postgresql://collabdocs:collabdocs@localhost:5432/collabdocs
export REDIS_URL=redis://localhost:6379
export COLLAB_TOKEN_SECRET=...                   # the web app's value
export REDIS_MESSAGE_SECRET=...                  # the web app's value
export COLLAB_CORS_ORIGIN=http://localhost:3000
npm run start -w apps/collab                     # listens on :4000
```

Register at `http://localhost:3000/register`. In development the verification link is printed in the web app's terminal. Setup without Docker, GitHub sign-in and the test commands are in [docs/development.md](docs/development.md).

## Performance

Sync latency is the time from an editor's change to each other editor applying it. It is measured with headless editors that speak the real sync and awareness protocol to the real collab server, with PostgreSQL persistence and Redis on and with every editor's cursor and presence live.

<!-- performance-summary:start -->

| Editors          | Loopback | One data center | Coast to coast |
| ---------------- | -------- | --------------- | -------------- |
| 50 (10 typing)   | 6.1 ms   | 6.2 ms          | 80.9 ms        |
| 100 (20 typing)  | 6.6 ms   | 15.4 ms         | 97.3 ms        |
| 200 (40 typing)  | 10.7 ms  | 2 of 2 failed   | 3 of 3 failed  |
| 50 (50 typing)   | 3.6 ms   | 12.8 ms         | 96.3 ms        |
| 100 (100 typing) | 8.5 ms   | no valid run    | no valid run   |

Each cell is the median, over the counted runs of that size, of a run's p95 sync latency. A run fails when the server is the reason it is not clean: a disconnect, a server warning, a missing delivery or a diverging document. A run is invalid, and not counted, when the load generator lagged or a machine was not quiet. Loopback: one Apple M2 machine with 8 cores and 16 GB of RAM. Across a network, the server, PostgreSQL and Redis run on a machine with 4 cores and 8 GB of RAM and the clients on 1 or 3 other machines; the round trip is 0.44 to 0.59 ms in one data center and 69.00 to 74.70 ms coast to coast.

With the clients on 3 machines, the server process used 104% to 107% of one core in every run at 200 editors (40 typing) and 100 editors (100 typing), and none of the 5 counted runs was clean.
<!-- performance-summary:end -->

The protocol was committed before the runs, and CI checks every number in this section against the committed results files. Every run, the method and what is not measured are in [docs/results.md](docs/results.md).

## Documentation

- [Architecture](docs/architecture.md): goals, data flow, the editor, the security model in brief
- [Development](docs/development.md): local setup, tests, repository layout, known pitfalls
- [API](docs/api.md): the REST routes
- [Operations](docs/operations.md): every environment variable and limit, backups, failure modes
- [Deploy](docs/deploy.md): one server with Docker Compose and Caddy for HTTPS
- [Results](docs/results.md) and [benchmark protocol](docs/benchmarks.md): the load test and the Lighthouse scores
- [Design records](docs/design), [Security](SECURITY.md), [Changelog](CHANGELOG.md), [Contributing](CONTRIBUTING.md)

## Limitations

- Measured latency ends at the receiving Yjs document. Browser rendering, TLS, a proxy and the user's own network are not in it.
- Across a network, a single collab server instance is the limit at the largest loads measured. Several instances were not load-tested.
- No mail provider is included. Verification and invitation mail is printed or written to files until a transport is added ([SECURITY.md](SECURITY.md)).
- The deployment is a single server, with no database backups, monitoring or second instance.

## License

MIT. See [LICENSE](LICENSE).
