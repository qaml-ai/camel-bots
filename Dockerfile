# A camel-bots node (src/app/main.ts): Discord's interactions endpoint and gateway, the bots' SQLite databases, v8-exec
# for their code, and the web app. Build from the repository root: docker build -t camel-bots .
# Production is ARM64 (infra/terraform/ecs.tf); the deploy workflow builds linux/arm64.

# Docker's official images. CI and Deploy pass BASE_REGISTRY=<our ECR>/ecr-public/docker/library, the pull-through
# cache of ECR Public (infra/terraform/ecr.tf), so no public rate limit (public.ecr.aws refused anonymous pulls on
# 2026-10-28) can fail a deploy; elsewhere the default is Google's mirror of Docker Hub. Same images, same digests.
ARG BASE_REGISTRY=mirror.gcr.io/library

# agent-launcher (sandbox/launcher.c, vendored from qaml-ai/run): the entrypoint, which starts the node and the confined
# v8-exec processes it asks for. Static, so the final image needs no libseccomp. The SQLite guard extension
# (native/sqlite-guard) is built here too, against Debian's SQLite headers.
FROM ${BASE_REGISTRY}/node:22-bookworm-slim AS native
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev libsqlite3-dev && rm -rf /var/lib/apt/lists/*
COPY sandbox/launcher.c /src/launcher.c
RUN gcc -O2 -Wall -Wextra -Werror -static -o /agent-launcher /src/launcher.c -lseccomp
COPY native/sqlite-guard /src/sqlite-guard
RUN sh /src/sqlite-guard/build.sh && test -f /src/sqlite-guard/build/guard.so

# v8-exec (sandbox/v8-exec): bot code on a bare V8 isolate, one process per event (src/runtime/v8-exec.ts). Built on the
# build machine's own architecture and cross-compiled to the target's, as camelRun does: rusty_v8 ships prebuilt
# static V8 libraries for both, so no V8 build and no emulated compile.
FROM --platform=$BUILDPLATFORM ${BASE_REGISTRY}/rust:1.95.0-slim-bookworm AS v8exec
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
FROM --platform=$BUILDPLATFORM ${BASE_REGISTRY}/node:22-bookworm-slim AS web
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

FROM ${BASE_REGISTRY}/node:22-bookworm-slim AS runtime

WORKDIR /app
# Runtime dependencies only, exactly as locked (esbuild and typescript are among them: the node bundles and checks bots).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
# Templates: code camel-builder copies into new bots (src/templates/assemble.ts reads them).
COPY templates ./templates
COPY migrations ./migrations
# Maintenance scripts (scripts/release.ts, ...), run in a task with ECS Exec: they use the task's own
# environment (DATABASE_URL, CAMELRUN_API_KEY). See infra/terraform/README.md, "Maintenance scripts".
COPY scripts ./scripts
# The builder's instructions (src/api/builder.ts).
COPY docs ./docs
COPY --from=web /app/dist/web ./dist/web
COPY --from=native /src/sqlite-guard/build/guard.so ./native/sqlite-guard/build/guard.so

# CA bundle for verifying Postgres over TLS: DATABASE_URL names it with sslrootcert and sslmode=verify-full. The RDS
# CAs sign the instance's own endpoint; the Amazon Trust Services roots sign RDS Proxy's (ACM) certificate, which the
# nodes connect through (infra/terraform/rds-proxy.tf).
# Create the directory first: ADD would create it with the file mode, and Node could no longer read /etc/ssl/openssl.cnf.
RUN mkdir -p /etc/ssl
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /tmp/database-ca/rds.pem
ADD --chmod=644 --checksum=sha256:2c43952ee9e000ff2acc4e2ed0897c0a72ad5fa72c3d934e81741cbd54f05bd1 https://www.amazontrust.com/repository/AmazonRootCA1.pem /tmp/database-ca/
ADD --chmod=644 --checksum=sha256:a3a7fe25439d9a9b50f60af43684444d798a4c869305bf615881e5c84a44c1a2 https://www.amazontrust.com/repository/AmazonRootCA2.pem /tmp/database-ca/
ADD --chmod=644 --checksum=sha256:3eb7c3258f4af9222033dc1bb3dd2c7cfa0982b98e39fb8e9dc095cfeb38126c https://www.amazontrust.com/repository/AmazonRootCA3.pem /tmp/database-ca/
ADD --chmod=644 --checksum=sha256:b0b7961120481e33670315b2f843e643c42f693c7a1010eb9555e06ddc730214 https://www.amazontrust.com/repository/AmazonRootCA4.pem /tmp/database-ca/
ADD --chmod=644 --checksum=sha256:870f56d009d8aeb95b716b0e7b0020225d542c4b283b9ed896edf97428d6712e https://www.amazontrust.com/repository/SFSRootCAG2.pem /tmp/database-ca/
RUN for pem in /tmp/database-ca/*.pem; do cat "$pem"; echo; done | sed '/^$/d' > /etc/ssl/rds-global-bundle.pem \
 && chmod 644 /etc/ssl/rds-global-bundle.pem && rm -rf /tmp/database-ca \
 && node -e 'const { X509Certificate } = require("node:crypto"); const pems = require("node:fs").readFileSync("/etc/ssl/rds-global-bundle.pem", "utf8").match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g); const subjects = pems.map(pem => new X509Certificate(pem).subject); for (const cn of ["CN=Amazon Root CA 1", "CN=Amazon RDS us-west-2 Root CA RSA2048 G1"]) if (!subjects.some(subject => subject.includes(cn))) throw new Error(`database CA bundle lacks ${cn}`); console.log(`database CA bundle: ${pems.length} certificates`)'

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

# Opt-in browser preview image: docker build --target bot-ui-preview .
# The normal final target below keeps Chromium and its libraries out of the app image.
# The driver pins the matching Chromium revision; no bot can choose a browser or install packages.
FROM runtime AS bot-ui-preview
RUN npm install --prefix /opt/bot-ui-browser --no-audit --no-fund --ignore-scripts playwright-core@1.64.0 \
 && PLAYWRIGHT_BROWSERS_PATH=/opt/bot-ui-browser/browsers /opt/bot-ui-browser/node_modules/.bin/playwright-core install --with-deps --only-shell chromium \
 && chmod -R a+rX /opt/bot-ui-browser \
 && rm -rf /var/lib/apt/lists/*

FROM runtime AS final
