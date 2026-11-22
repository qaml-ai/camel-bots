#!/usr/bin/env bash
set -euo pipefail

# Self-hosted workerd container entrypoint.
# Modes:
#   WORKERD_MODE=single  (default): runs built dist/worker.js + static .wasm modules on local disk storage.
#   WORKERD_MODE=cluster          : runs `workerd serve --experimental` joined to an S3-backed cluster.

MODE="${WORKERD_MODE:-single}"
PORT="${PORT:-8787}"
BIND_HOST="${BIND_HOST:-0.0.0.0}"
DATA_DIR="${DATA_DIR:-/data}"
SERVICE_NAME="${WORKERD_SERVICE_NAME:-camel-bots-workerd}"
AUTH_TOKEN="${WORKERD_AUTH_TOKEN:-}"

mkdir -p "${DATA_DIR}"
CFG_FILE="/app/dist/workerd-runtime.capnp"

if [ "${MODE}" = "cluster" ]; then
  : "${WORKERD_CLUSTER_BUCKET:?WORKERD_CLUSTER_BUCKET (e.g. s3://bucket/prefix) is required in cluster mode}"
  : "${WORKERD_CLUSTER_KEY:?WORKERD_CLUSTER_KEY (64-hex cluster secret) is required in cluster mode}"
  : "${WORKERD_CLUSTER_ADDRESS:?WORKERD_CLUSTER_ADDRESS (e.g. 10.0.0.12:7000) is required in cluster mode}"

  cat > "${CFG_FILE}" <<EOF
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  cluster = (
    bucket = "${WORKERD_CLUSTER_BUCKET}",
    key = "${WORKERD_CLUSTER_KEY}",
    address = "${WORKERD_CLUSTER_ADDRESS}",
  ),
  services = [
    (name = "do-storage", disk = (path = "${DATA_DIR}", writable = true)),
  ],
  sockets = [
    (name = "http", address = "${BIND_HOST}:${PORT}", service = "${SERVICE_NAME}"),
  ],
);
EOF

  echo "[workerd-entrypoint] Starting workerd in CLUSTER mode on ${BIND_HOST}:${PORT} (peer ${WORKERD_CLUSTER_ADDRESS}, bucket ${WORKERD_CLUSTER_BUCKET})"
  exec workerd serve --experimental --verbose "${CFG_FILE}" config
else
  # Single-node mode: embed built worker.js and static .wasm modules directly from /app/dist
  # Pass WORKERD_AUTH_TOKEN via text binding so empty string is always valid even when env var is unset.
  ESCAPED_TOKEN="${AUTH_TOKEN//\\/\\\\}"
  ESCAPED_TOKEN="${ESCAPED_TOKEN//\"/\\\"}"

  cat > "${CFG_FILE}" <<EOF
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-storage", disk = (path = "${DATA_DIR}", writable = true)),
  ],
  sockets = [
    (name = "http", address = "${BIND_HOST}:${PORT}", http = (), service = "main"),
  ],
);

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
    (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),
    (name = "resvg.wasm", wasm = embed "resvg.wasm"),
  ],
  compatibilityDate = "2026-04-01",
  durableObjectNamespaces = [
    (className = "BotShardDO", uniqueKey = "camel-bots-bot-shard-do", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [
    (name = "BOT_SHARD_DO", durableObjectNamespace = "BotShardDO"),
    (name = "WORKERD_AUTH_TOKEN", text = "${ESCAPED_TOKEN}"),
  ],
);
EOF

  echo "[workerd-entrypoint] Starting workerd in SINGLE mode on ${BIND_HOST}:${PORT} (storage ${DATA_DIR})"
  exec workerd serve --verbose "${CFG_FILE}" config
fi
