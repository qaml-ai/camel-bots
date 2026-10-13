# A camel-bots node (src/app/main.ts): Discord's interactions endpoint and gateway, the bots' SQLite databases, v8-exec
# for their code, and the web app. Build from the repository root: docker build -t camel-bots .
# Production is ARM64 (infra/terraform/ecs.tf); the deploy workflow builds linux/arm64.

# agent-launcher (sandbox/launcher.c, vendored from qaml-ai/run): the entrypoint, which starts the node and the confined
# v8-exec processes it asks for. Static, so the final image needs no libseccomp. The SQLite guard extension
# (native/sqlite-guard) is built here too, against Debian's SQLite headers.
FROM public.ecr.aws/docker/library/node:22-bookworm-slim AS native
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev libsqlite3-dev && rm -rf /var/lib/apt/lists/*
COPY sandbox/launcher.c /src/launcher.c
RUN gcc -O2 -Wall -Wextra -Werror -static -o /agent-launcher /src/launcher.c -lseccomp
COPY native/sqlite-guard /src/sqlite-guard
RUN sh /src/sqlite-guard/build.sh && test -f /src/sqlite-guard/build/guard.so

# v8-exec (sandbox/v8-exec): bot code on a bare V8 isolate, one process per event (src/runtime/v8-exec.ts). Built on the
# build machine's own architecture and cross-compiled to the target's, as camelRun does: rusty_v8 ships prebuilt
# static V8 libraries for both, so no V8 build and no emulated compile.
FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/rust:1.95.0-slim-bookworm AS v8exec
ARG TARGETARCH
RUN set -eux; case "$TARGETARCH" in \
      arm64) triple=aarch64-unknown-linux-gnu; gnu=aarch64-linux-gnu; deb=arm64 ;; \
      amd64) triple=x86_64-unknown-linux-gnu; gnu=x86_64-linux-gnu; deb=amd64 ;; \
    esac; \
    echo "$triple" > /triple; \
    apt-get update; apt-get install -y --no-install-recommends ca-certificates curl "gcc-$(echo $gnu | tr _ -)" "libc6-dev-$deb-cross"; \
    rm -rf /var/lib/apt/lists/*; \
    rustup target add "$triple"
ENV CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc
WORKDIR /src
# This image is the toolchain sandbox/v8-exec/rust-toolchain.toml pins (keep the two in step); the file stays out so
# rustup uses the image's, with its cross targets.
COPY sandbox/v8-exec/Cargo.toml sandbox/v8-exec/Cargo.lock ./
COPY sandbox/v8-exec/src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/src/target,id=v8exec-$TARGETARCH \
    cargo build --release --locked --target "$(cat /triple)" && cp "target/$(cat /triple)/release/v8-exec" /v8-exec

# The web app (web/), built to dist/web; the node serves it at /. Plain files, so built on the build machine.
FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:22-bookworm-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
# The names a bot can't newly take: one file the server and the web app share (web/vite.config.ts, "@known-names").
COPY src/discord/known-names.ts /app/src/discord/known-names.ts
# The made-with line and the About me limits: one file the server and the web app share (web/vite.config.ts, "@made-with").
COPY src/discord/made-with.ts /app/src/discord/made-with.ts
RUN npm run build

FROM public.ecr.aws/docker/library/node:22-bookworm-slim

WORKDIR /app
# Runtime dependencies only, exactly as locked (esbuild and typescript are among them: the node bundles and checks bots).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
COPY migrations ./migrations
# Maintenance scripts (scripts/release.ts, ...), run in a task with ECS Exec: they use the task's own
# environment (DATABASE_URL, CAMELRUN_API_KEY). See infra/terraform/README.md, "Maintenance scripts".
COPY scripts ./scripts
# The builder's instructions (src/api/builder.ts).
COPY docs ./docs
COPY --from=web /app/dist/web ./dist/web
COPY --from=native /src/sqlite-guard/build/guard.so ./native/sqlite-guard/build/guard.so

# CA bundle for verifying Postgres (RDS) over TLS: DATABASE_URL names it with sslrootcert and sslmode=verify-full.
# Create the directory first: ADD would create it with the file mode, and Node could no longer read /etc/ssl/openssl.cnf.
RUN mkdir -p /etc/ssl
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds-global-bundle.pem
RUN node -e 'const { X509Certificate } = require("node:crypto"); const pems = require("node:fs").readFileSync("/etc/ssl/rds-global-bundle.pem", "utf8").match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g); if (!pems.some(pem => new X509Certificate(pem).subject.includes("CN=Amazon RDS us-west-2 Root CA RSA2048 G1"))) throw new Error("RDS CA bundle lacks us-west-2"); console.log(`RDS CA bundle: ${pems.length} certificates`)'

# v8-exec runs as a uid of its own (1001 + its slot, in this group), which must not read the node's data.
RUN groupadd --gid 1001 sandbox \
 && useradd --uid 1001 --gid 1001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin sandbox \
 && mkdir -p /data && chown node:node /data && chmod 700 /data
COPY --from=native /agent-launcher /usr/local/bin/agent-launcher
COPY --from=v8exec /v8-exec /usr/local/bin/v8-exec
# No USER: the launcher starts as root, then runs the node as node (uid 1000) and each v8-exec as a uid of its own.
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
