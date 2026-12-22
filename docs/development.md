# Development

How to run CollabDocs on your own machine, test it, and find your way around the code. Deploying it is in [deploy.md](deploy.md); every environment variable is in [operations.md](operations.md).

## Run it locally

You need Node 22.12 or newer and either Docker or your own PostgreSQL 15+ and Redis.

```sh
docker compose up -d                  # PostgreSQL 17 and Redis 7; creates collabdocs and collabdocs_test
npm install
cp apps/web/.env.example apps/web/.env
```

Without Docker, on macOS with Homebrew: `brew install postgresql@17 redis`, start both with `brew services start`, then `createdb collabdocs` and `createdb collabdocs_test` (the tests delete every row; the name must contain "test").

Edit `apps/web/.env`:

- `DATABASE_URL`: `postgresql://collabdocs:collabdocs@localhost:5432/collabdocs` with the compose file (the credentials are for a database on your own machine);
- `REDIS_URL`: `redis://localhost:6379`;
- `AUTH_SECRET`, `COLLAB_TOKEN_SECRET` and `REDIS_MESSAGE_SECRET`: three different values, each from `openssl rand -base64 32`. `REDIS_MESSAGE_SECRET` is required whenever `REDIS_URL` is set; the apps refuse to start without it.

GitHub sign-in appears only when `AUTH_GITHUB_ID` and `AUTH_GITHUB_SECRET` are set; create an OAuth app with the callback URL `http://localhost:3000/api/auth/callback/github`. Password sign-in works without them. In development the verification mail is printed in the terminal that runs the web app (`MAIL_TRANSPORT=console`, the default outside production); see [SECURITY.md](../SECURITY.md) for plugging in a real mail provider. Every variable is described in [docs/operations.md](operations.md).

```sh
npm run db:deploy                     # apply the migrations
npm run dev -w apps/web               # http://localhost:3000
```

The editor also needs the collab server (next section). The page tells the browser where it is from `COLLAB_URL` (default `http://localhost:4000`), which is read when the page is rendered, so one build serves any deployment. The collab server must be started with `COLLAB_CORS_ORIGIN` set to the web app's origin (`http://localhost:3000` here): a browser on any other origin is refused.

Create a user and try the API:

```sh
curl -X POST localhost:3000/api/register -H 'content-type: application/json' \
  -d '{"email":"you@example.test","password":"a long passphrase"}'
```

Sign in at `http://localhost:3000/api/auth/signin`, then call the routes below with the session cookie.

## Running the collab server

```sh
export DATABASE_URL=postgresql://collabdocs:collabdocs@localhost:5432/collabdocs
export REDIS_URL=redis://localhost:6379          # optional: without it the server runs alone
export COLLAB_TOKEN_SECRET=...                   # the same value the web app uses
export COLLAB_CORS_ORIGIN=http://localhost:3000  # the web app's origin; without it only the collab server's own origin may connect
export REDIS_MESSAGE_SECRET=...                  # required with REDIS_URL; the same value the web app uses
npm run start -w apps/collab                     # listens on :4000, GET /healthz
```

The web app asks for a token (`POST /api/documents/:id/collab-token`) and the client connects with `io("http://localhost:4000", { auth: { token, documentId } })`, then speaks the y-protocols sync and awareness messages in the `sync` and `awareness` events (see [0003](design/0003-collab-server.md)). To run two instances behind Redis, start a second one with another `COLLAB_PORT`; they share documents through Redis and the database, and put a load balancer in front.

## Limits

Everything the collab server limits is an environment variable; the defaults are in the table, and [operations.md](operations.md#collab-server) says what happens past each one and when to change it. Every limit has a test. The web app's account limits (sign-in, registration, invitations) are in [SECURITY.md](../SECURITY.md).

| Variable                                | Default   | Meaning                                                                                                        |
| --------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------- |
| `COLLAB_PORT`, `COLLAB_HOST`            | 4000, all | where it listens                                                                                               |
| `COLLAB_CORS_ORIGIN`                    | none      | browser origins allowed to connect, comma separated (WebSocket only); none: only the server's own origin       |
| `COLLAB_MAX_UPDATE_BYTES`               | 1048576   | largest sync message                                                                                           |
| `COLLAB_MAX_AWARENESS_BYTES`            | 8192      | largest awareness message                                                                                      |
| `COLLAB_MAX_MESSAGES_PER_SECOND`        | 100       | per socket; over it the socket is disconnected                                                                 |
| `COLLAB_MESSAGE_BURST`                  | 200       | messages a socket may send at once                                                                             |
| `COLLAB_MAX_BYTES_PER_SECOND`           | 262144    | per socket; over it the socket is disconnected                                                                 |
| `COLLAB_BYTE_BURST`                     | 2097152   | bytes a socket may send at once (at least the update maximum); the replies it asks for count too               |
| `COLLAB_MAX_OUTBOUND_BYTES`             | 4194304   | queued for one connection and not yet taken by its client; over it the connection is closed                    |
| `COLLAB_MAX_OUTBOUND_PACKETS`           | 16384     | packets queued for one connection and not yet taken by the transport; over it the connection is closed         |
| `COLLAB_MAX_PACKETS_PER_SECOND`         | 250       | Engine.IO packets one connection may send, before or after it joins a document; over it it is closed           |
| `COLLAB_PACKET_BURST`                   | 500       | packets a connection may send at once                                                                          |
| `COLLAB_MAX_DOCUMENT_BYTES`             | 16777216  | snapshot plus log; past it writes are refused                                                                  |
| `COLLAB_MAX_PENDING_BYTES`              | 8388608   | accepted but not yet stored, per document; past it, disconnect                                                 |
| `COLLAB_MAX_CONNECTIONS_PER_DOCUMENT`   | 250       | across instances                                                                                               |
| `COLLAB_MAX_CONNECTIONS_PER_USER`       | 8         | sockets one user may hold on one document, across instances                                                    |
| `COLLAB_HANDSHAKE_BURST_PER_USER`       | 20        | handshakes a user may start at once, per instance                                                              |
| `COLLAB_HANDSHAKES_PER_SECOND_PER_USER` | 1         | then this many per second; over it, `rate_limited`                                                             |
| `COLLAB_HANDSHAKE_BURST_PER_IP`         | 2000      | anti-flood ceiling per client address (IPv6: per /64), per instance; counts only handshakes with a valid token |
| `COLLAB_HANDSHAKES_PER_SECOND_PER_IP`   | 100       |                                                                                                                |
| `COLLAB_RATE_LIMITER_MAX_KEYS`          | 100000    | users or addresses each in-memory limiter remembers; past it the least recently used are dropped and counted   |
| `COLLAB_MAX_BYTES_PER_SECOND_PER_USER`  | 524288    | shared by all of a user's sockets, per instance                                                                |
| `COLLAB_BYTE_BURST_PER_USER`            | 4194304   | at least the update maximum                                                                                    |
| `COLLAB_MAX_IN_FLIGHT_BYTES`            | 67108864  | received but not yet processed, all sockets of the instance                                                    |
| `COLLAB_MAX_PENDING_STRUCT_BYTES`       | 1048576   | updates waiting for a missing dependency, per document                                                         |
| `COLLAB_TRUSTED_PROXY_HOPS`             | 0         | proxies in front that append to `X-Forwarded-For` (0 ignores it); **set it behind a proxy**, see operations.md |
| `COLLAB_INSTANCE_ID`                    | random    | names this instance in logs and relayed messages; set it when running several                                  |
| `REDIS_MESSAGE_SECRET`                  | none      | required with `REDIS_URL`; signs the Redis messages                                                            |
| `COLLAB_REDIS_CONNECT_TIMEOUT_MS`       | 5000      | start fails if Redis is not reachable within this                                                              |
| `COLLAB_CONNECTION_TTL_MS`              | 45000     | a dead instance's connection slots expire after this                                                           |
| `COLLAB_COMPACT_EVERY_UPDATES`          | 200       | compact the log into a snapshot after this many updates                                                        |
| `COLLAB_COMPACT_AFTER_MS`               | 30000     | or this long after the first uncompacted update                                                                |
| `COLLAB_UNLOAD_GRACE_MS`                | 30000     | keep a document in memory this long after its last client left                                                 |
| `COLLAB_RECONCILE_INTERVAL_MS`          | 5000      | how often an instance reads the log for updates it did not see                                                 |
| `COLLAB_MEMBERSHIP_RECHECK_MS`          | 60000     | how often sockets are checked against the `Membership` table                                                   |
| `COLLAB_ROLE_CACHE_MS`                  | 1000      | a socket's role is read again before a write if older than this                                                |

## Tests and checks

```sh
export DATABASE_URL=postgresql://you@localhost:5432/collabdocs_test
npm run db:deploy
npm test                # unit, route and collab server tests; they use PostgreSQL and Redis
npm run preflight       # everything CI runs
```

`scripts/preflight.sh` creates `collabdocs_test` if it is missing and uses it when `DATABASE_URL` is unset; `REDIS_URL` defaults to `redis://localhost:6379`. Set `REDIS_URL` before `npm test`. A test that cannot reach PostgreSQL or Redis fails; it does not skip. `apps/collab/test/convergence.test.ts` is a property test (fast-check): it prints its seed and run count, and `FC_SEED=<seed> FC_RUNS=<runs> npx vitest run test/convergence.test.ts` repeats a failure. The collab server tests start real servers in process on random ports and use their own Redis channel names. CI runs the same steps with PostgreSQL and Redis as service containers.

## End-to-end tests

```sh
npx playwright install chromium       # once; or set PW_CHANNEL=chrome to use an installed Chrome
export DATABASE_URL=postgresql://you@localhost:5432/collabdocs_test
npm run build -w apps/web
npm run test:e2e                      # starts the web app on :3100 and a collab server on :4100
```

The tests drive two or three browser contexts at once (owner, editor, viewer) against the built app and a real collab server, with PostgreSQL and Redis running:

- two people type at the same time and both end with the same text containing both inputs;
- a viewer sees the edits live, cannot type, and sends nothing;
- remote cursors, selections and the presence list;
- one context goes offline (`context.setOffline(true)`), both keep typing, it returns, and each side's characters are all there, in order, with none added;
- edits made while the server is unreachable survive a reload and sync afterwards;
- a removed member is disconnected and loses the page and the local copy; a demoted editor becomes read-only without a reload;
- registration, sign-in, creating, renaming and sharing through the pages;
- axe-core (`@axe-core/playwright`) on the sign-in page, the document list, the editor with another person's cursor in it, and the open share dialog: any serious or critical violation fails the test.

The screenshots in the README and in [architecture.md](architecture.md#the-editor) are produced by `SCREENSHOTS=1 npm run test:e2e -- screenshots`.

## Layout

| Path                   | What it is                                                                                                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`             | Next.js app: pages, Auth.js, the REST API, the Prisma schema and migrations                                                                                                                                       |
| `apps/collab`          | The Socket.IO collaboration server; `bench/` holds the load test and its committed results                                                                                                                        |
| `packages/shared`      | Role rules (`can`), the collaboration token signer and verifier, shared types                                                                                                                                     |
| `docs/design`          | Decision records                                                                                                                                                                                                  |
| `docs/results.md`      | The measured results: the load test and the Lighthouse scores                                                                                                                                                     |
| `docs/benchmarks.md`   | What the latency claim means, the measurement protocol, and how to repeat it                                                                                                                                      |
| `docs/images`          | README screenshots, produced by the e2e tests                                                                                                                                                                     |
| `scripts`              | `preflight.sh`, the hygiene check, `lighthouse/` (the Lighthouse job's seed, auth and summary scripts), `benchmarks/` (the check of the performance numbers) and `docker/` (the test database for docker-compose) |
| `lighthouserc.cjs`     | Lighthouse CI configuration: the pages, the thresholds, the desktop and mobile presets                                                                                                                            |
| `docker-compose.yml`   | PostgreSQL 17 and Redis 7 for development                                                                                                                                                                         |
| `Dockerfile`, `deploy` | The production image and the one-server deployment: Docker Compose with Caddy for HTTPS, and a smoke check ([docs/deploy.md](deploy.md))                                                                          |

The workspaces are managed with **npm workspaces**, not pnpm: the machine this was built on has neither pnpm nor corepack, and nothing here needs more than npm offers.

## Things that will bite

- **Prisma 7 needs a driver adapter.** `lib/db.ts` builds the client with `@prisma/adapter-pg`, and the connection URL lives in `apps/web/prisma.config.ts`, not in `schema.prisma`. The client is created on first use so that `next build` needs no database.
- **Some invariants are in the migration SQL, not the schema.** A partial unique index and triggers enforce one owner per document and an append-only update log. Prisma does not see them, so `prisma migrate dev` will not generate them: edit the migration by hand, and CI's drift check (`npm run db:drift -w apps/web`) keeps the migrations and `schema.prisma` in step.
- **The credentials provider forces JWT sessions.** The Prisma adapter serves GitHub users and accounts only; the `Session` table exists for the adapter and stays empty.
- **`next-auth` is pinned to the 5.0 beta,** which is how Auth.js v5 is published. `next` is 16, `eslint` is pinned to `9.x` (`eslint-config-next` 16 is not ESLint 10 ready) and TypeScript to `5.9.x`.
- **`@node-rs/argon2` instead of `argon2`.** It ships prebuilt binaries, so `npm install` runs no native build, which failed on one machine.
- **`npm audit` reports three advisories** in `effect`, pulled in by the Prisma CLI (`prisma`, a dev dependency). Nothing reaches the runtime. Upgrade Prisma when a fixed release is out.
