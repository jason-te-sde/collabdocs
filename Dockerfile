# One image for the web app, the collab server and the migrations; deploy/compose.yml
# runs it three times with different commands. See docs/deploy.md.
FROM node:24-bookworm-slim

# OpenSSL for Prisma's tooling; tini so that the apps receive signals as PID 1 would not.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# The manifests first, so that a change in the code does not reinstall the dependencies.
# The collab server runs its TypeScript with tsx and the migrations need the Prisma CLI,
# so the image keeps the full install, as CI's start-up of the apps does.
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/web/prisma apps/web/prisma
COPY apps/web/prisma.config.ts apps/web/
COPY apps/collab/package.json apps/collab/
COPY packages/shared/package.json packages/shared/
RUN npm ci --no-audit --no-fund

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w apps/web

ENV NODE_ENV=production
# The apps run as an unprivileged user; what they write at run time is Next.js's cache and
# the mail outbox (MAIL_OUTBOX_DIR in deploy/compose.yml).
RUN mkdir -p /data/mail && chown -R node:node apps/web/.next /data
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
