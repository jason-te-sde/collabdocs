# Deploying CollabDocs

The whole application runs on one server with Docker Compose: PostgreSQL, Redis, a one-shot migration, the web app, the collab server, and Caddy in front, which serves HTTPS with a certificate it obtains and renews itself. The files are in [`deploy/`](../deploy) and the image is built from the repository's [`Dockerfile`](../Dockerfile). CI builds the image, starts the whole stack and checks it through Caddy on every push (job `deploy`).

```
browser ── HTTPS ──> Caddy ── /socket.io/* ──> collab server (Socket.IO)
                       └───── everything else ─> web app (Next.js)
                     web app, collab server ──> PostgreSQL, Redis
```

The browser sees one origin: the web app tells it to reach the collab server at the site's own address (`COLLAB_URL`), and Caddy sends the Socket.IO path there. Both apps trust exactly one proxy hop (`TRUSTED_PROXY_HOPS`, `COLLAB_TRUSTED_PROXY_HOPS`): Caddy sets `X-Forwarded-For` to the address the connection came from, so the per-address rate limits count clients, and a client cannot choose its address by writing the header itself.

## What you need

- A Linux server with Docker Engine and the Compose plugin, at least 2 vCPUs and 4 GB of RAM (building the web app needs most of that), and ports 80 and 443 open.
- A host name that resolves to the server. Without a domain, `<the server's IP with dashes>.sslip.io` resolves to the IP (for `203.0.113.7`, `203-0-113-7.sslip.io`), and Caddy can obtain a certificate for it.

## Set it up

```sh
git clone https://github.com/jason-te-sde/collabdocs.git
cd collabdocs
cp deploy/.env.example deploy/.env
chmod 600 deploy/.env
```

Fill in `deploy/.env`: `SITE_ADDRESS` (the host name, without `https://`) and four different secrets, each from `openssl rand -hex 32`. `deploy/.env` is ignored by Git; keep it on the server only.

```sh
docker compose -f deploy/compose.yml --env-file deploy/.env up -d --build
deploy/smoke.sh "https://$(grep ^SITE_ADDRESS= deploy/.env | cut -d= -f2)"
```

The first start builds the image (a few minutes), applies the migrations and asks Let's Encrypt for the certificate. `deploy/smoke.sh` waits for the site and checks, from the outside, that the sign-in page is served and that a WebSocket handshake on `/socket.io/` reaches the collab server.

## GitHub sign-in (optional)

Create an OAuth app on GitHub (Settings, Developer settings, OAuth Apps) with the homepage `https://<SITE_ADDRESS>` and the callback URL `https://<SITE_ADDRESS>/api/auth/callback/github`. Put its client id and a client secret in `AUTH_GITHUB_ID` and `AUTH_GITHUB_SECRET` in `deploy/.env`, then recreate the web app:

```sh
docker compose -f deploy/compose.yml --env-file deploy/.env up -d web
```

A GitHub account whose address GitHub has verified counts as verified, so invitations to it take effect.

## Mail

The repository has no mail provider (see [SECURITY.md](../SECURITY.md)). This deployment uses the file transport: verification and invitation mail is written to the `mail` volume and not delivered. A password account can sign in and edit its own documents, but its address stays unverified, and an invitation to an unverified address does not give access. To deliver mail, add a transport as SECURITY.md describes.

## Update

```sh
git pull
docker compose -f deploy/compose.yml --env-file deploy/.env up -d --build
```

The migration service runs again before the apps start; the database and Caddy's certificates are in named volumes and survive.

## Look at it

```sh
docker compose -f deploy/compose.yml --env-file deploy/.env ps
docker compose -f deploy/compose.yml --env-file deploy/.env logs --tail 100 collab web caddy
```

## Take it down

```sh
docker compose -f deploy/compose.yml --env-file deploy/.env down      # stop, keep the data
docker compose -f deploy/compose.yml --env-file deploy/.env down -v   # stop and delete the data
```

## Not covered

One server and one collab instance: no backups of the database, no monitoring, no second instance behind a load balancer (the collab server supports several instances through Redis; see the README).
