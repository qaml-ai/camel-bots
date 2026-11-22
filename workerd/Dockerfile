# Multi-stage Dockerfile for self-hosted camel-bots workerd + QuickJS-NG WASM runtime service.
# Supports both single-node (`WORKERD_MODE=single`) and S3 cluster (`WORKERD_MODE=cluster`) modes.

ARG BASE_REGISTRY=docker.io/library

FROM ${BASE_REGISTRY}/node:22-bookworm-slim AS builder
WORKDIR /build
COPY package.json package-lock.json* ./
RUN npm ci || npm install
COPY tsconfig.json wrangler.jsonc ./
COPY src ./src
COPY scripts/build.mjs ./scripts/build.mjs
RUN npm run typecheck && npm run build

FROM ${BASE_REGISTRY}/debian:bookworm-slim AS runtime
ARG WORKERD_VERSION=1.20261121.1
ARG TARGETARCH=amd64

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gzip libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && case "${TARGETARCH}" in \
         amd64) WORKERD_ARCH="workerd-linux-64" ;; \
         arm64) WORKERD_ARCH="workerd-linux-arm64" ;; \
         *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://github.com/cloudflare/workerd/releases/download/v${WORKERD_VERSION}/${WORKERD_ARCH}.gz" \
       | gunzip > /usr/local/bin/workerd \
    && chmod +x /usr/local/bin/workerd \
    && workerd --version

WORKDIR /app
COPY --from=builder /build/dist /app/dist
COPY scripts/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh && mkdir -p /data

ENV PORT=8787 \
    BIND_HOST=0.0.0.0 \
    DATA_DIR=/data \
    WORKERD_MODE=single \
    WORKERD_AUTH_TOKEN=""

EXPOSE 8787 7000
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/health" || exit 1

ENTRYPOINT ["/app/entrypoint.sh"]
