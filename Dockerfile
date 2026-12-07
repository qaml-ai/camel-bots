# A self-hosted camel-bots node (src/app/main.ts): Discord's interactions endpoint and gateway, and the web app (bot
# code and per-bot SQLite storage run on a workerd service at WORKERD_URL: workerd/Dockerfile). Build from the
# repository root: docker build -t camel-bots . Production runs on Cloudflare Workers instead (cloudflare-worker/).

# Docker's official images; the default is Google's mirror of Docker Hub. Pass BASE_REGISTRY to use another mirror.
ARG BASE_REGISTRY=mirror.gcr.io/library

# agent-launcher (sandbox/launcher.c, vendored from qaml-ai/run): the entrypoint, which starts the node and the confined
# picture-parsing workers (PictureWorker) it asks for. Static, so the final image needs no libseccomp.
FROM ${BASE_REGISTRY}/node:24-bookworm-slim AS native
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev && rm -rf /var/lib/apt/lists/*
COPY sandbox/launcher.c /src/launcher.c
RUN gcc -O2 -Wall -Wextra -Werror -static -o /agent-launcher /src/launcher.c -lseccomp

# The web app (web/), built to dist/web; the node serves it at /. Plain files, so built on the build machine.
FROM --platform=$BUILDPLATFORM ${BASE_REGISTRY}/node:24-bookworm-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
# What the server and the web app share (web/vite.config.ts, "@shared/*"): the names a bot can't newly take, the
# made-with line and the About me limits, the create flow's steps, files attached for camel-builder, typed answers to
# its cards, secret hiding, and the Terms and Privacy Policy's links and version. Files without imports, so they build
# in either.
COPY src/shared /app/src/shared
RUN npm run build

FROM ${BASE_REGISTRY}/node:24-bookworm-slim

# Fonts for SVG text rendering (ctx.images.renderSvg): slim images ship none, so librsvg would draw blank boxes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core fonts-liberation \
 && fc-cache -f \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# Runtime dependencies only, exactly as locked (esbuild and typescript are among them: the node bundles and checks bots).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
# Templates: code camel-builder copies into new bots (src/templates/assemble.ts reads them).
COPY templates ./templates
COPY migrations ./migrations
# Maintenance scripts (scripts/release.ts, ...), run inside the container with its own environment (DATABASE_URL, ...).
COPY scripts ./scripts
# The builder's instructions (src/api/builder.ts).
COPY docs ./docs
COPY --from=web /app/dist/web ./dist/web

# Confined picture-parsing workers (PictureWorker) run as uid 1001 + slot in this group, which must not read the node's data.
RUN groupadd --gid 1001 sandbox \
 && useradd --uid 1001 --gid 1001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin sandbox \
 && mkdir -p /data && chown node:node /data && chmod 700 /data
COPY --from=native /agent-launcher /usr/local/bin/agent-launcher
# No USER: the launcher starts as root, then runs the node as node (uid 1000) and each confined parse job as its own uid.
ENV NODE_ENV=production \
    HOME=/home/node \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=8080
EXPOSE 8080
# SIGTERM drains the node (src/app/main.ts). The load balancer checks /healthz, so the image has no HEALTHCHECK.
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/agent-launcher"]
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "src/app/main.ts"]
