#!/usr/bin/env bash
set -euo pipefail

# Self-hosted workerd container entrypoint.
# Modes:
#   WORKERD_MODE=single  (default): runs built dist/worker.js + static .wasm modules on local disk storage.
#   WORKERD_MODE=cluster          : runs `workerd serve --experimental` with embedded mainWorker joined to an S3-backed cluster.

MODE="${WORKERD_MODE:-single}"
PORT="${PORT:-8787}"
BIND_HOST="${BIND_HOST:-0.0.0.0}"
DATA_DIR="${DATA_DIR:-/data}"
DIST_DIR="${WORKERD_DIST_DIR:-/app/dist}"
WORKERD_BIN="${WORKERD_BIN:-workerd}"
AUTH_TOKEN="${WORKERD_AUTH_TOKEN:-}"

mkdir -p "${DATA_DIR}"
CFG_FILE="${DIST_DIR}/workerd-runtime.capnp"

escape_capnp() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "${s}"
}

ESCAPED_TOKEN="$(escape_capnp "${AUTH_TOKEN}")"
ESCAPED_DATA_DIR="$(escape_capnp "${DATA_DIR}")"
ESCAPED_BIND_HTTP="$(escape_capnp "${BIND_HOST}:${PORT}")"

emit_main_worker() {
  cat <<EOF

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
    (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),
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
}

if [ "${MODE}" = "cluster" ]; then
  CLUSTER_BUCKET="${WORKERD_CLUSTER_BUCKET:-}"
  if [ -z "${CLUSTER_BUCKET}" ] && [ -n "${WORKERD_S3_BUCKET:-}" ]; then
    CLUSTER_BUCKET="s3://${WORKERD_S3_BUCKET}/prod"
  fi
  : "${CLUSTER_BUCKET:?WORKERD_CLUSTER_BUCKET (e.g. s3://bucket/prefix) or WORKERD_S3_BUCKET is required in cluster mode}"
  : "${WORKERD_CLUSTER_KEY:?WORKERD_CLUSTER_KEY (64-hex cluster secret) is required in cluster mode}"

  # Resolve peer listen address (WORKERD_CLUSTER_BIND) and advertised address (WORKERD_CLUSTER_ADVERTISE).
  CLUSTER_BIND="${WORKERD_CLUSTER_BIND:-}"
  CLUSTER_ADVERTISE="${WORKERD_CLUSTER_ADVERTISE:-}"

  if [ -z "${CLUSTER_ADVERTISE}" ] && [ -n "${WORKERD_CLUSTER_ADDRESS:-}" ]; then
    CLUSTER_ADVERTISE="${WORKERD_CLUSTER_ADDRESS}"
    if [ -z "${CLUSTER_BIND}" ]; then
      CLUSTER_BIND="${WORKERD_CLUSTER_ADDRESS}"
    fi
  fi

  if [ -z "${CLUSTER_BIND}" ]; then
    CLUSTER_BIND="0.0.0.0:7000"
  fi

  if [ -z "${CLUSTER_ADVERTISE}" ]; then
    CLUSTER_ADVERTISE="${CLUSTER_BIND}"
  fi

  STOP_TIMEOUT_MS="${WORKERD_STOP_TIMEOUT_MS:-45000}"
  SHUTDOWN_DELAY_MS="${WORKERD_SHUTDOWN_DELAY_MS:-0}"
  if ! [[ "${SHUTDOWN_DELAY_MS}" =~ ^[0-9]+$ ]]; then
    echo "[workerd-entrypoint] ERROR: WORKERD_SHUTDOWN_DELAY_MS must be a non-negative integer, got '${SHUTDOWN_DELAY_MS}'" >&2
    exit 1
  fi
  # workerd's S3 bucket options (its names): any S3-compatible store, by AWS_ENDPOINT_URL and AWS_REGION.
  AWS_REGION_VAL="${AWS_REGION:-auto}"

  BUCKET_OPTIONS=("aws_region=${AWS_REGION_VAL}")
  if [ -n "${AWS_ENDPOINT_URL:-}" ]; then
    BUCKET_OPTIONS+=("aws_endpoint=${AWS_ENDPOINT_URL}")
  fi

  # S3-compatible cluster storage credentials: a credentials file workerd reads (and reloads on atomic rename).
  if [ -n "${AWS_CREDENTIALS_FILE:-}" ]; then
    BUCKET_OPTIONS+=("aws_credentials_file=${AWS_CREDENTIALS_FILE}")
  fi

  ESCAPED_BUCKET="$(escape_capnp "${CLUSTER_BUCKET}")"
  ESCAPED_KEY="$(escape_capnp "${WORKERD_CLUSTER_KEY}")"
  ESCAPED_CLUSTER_BIND="$(escape_capnp "${CLUSTER_BIND}")"
  ESCAPED_CLUSTER_ADVERTISE="$(escape_capnp "${CLUSTER_ADVERTISE}")"

  BUCKET_OPTIONS_CAPNP=""
  for opt in "${BUCKET_OPTIONS[@]}"; do
    BUCKET_OPTIONS_CAPNP="${BUCKET_OPTIONS_CAPNP}      \"$(escape_capnp "${opt}")\",
"
  done

  SHUTDOWN_DELAY_CAPNP=""
  if [ "${SHUTDOWN_DELAY_MS}" -gt 0 ]; then
    SHUTDOWN_DELAY_CAPNP="  shutdownDelayMs = ${SHUTDOWN_DELAY_MS},
"
  fi

  {
    cat <<EOF
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
${SHUTDOWN_DELAY_CAPNP}  cluster = (
    bucket = "${ESCAPED_BUCKET}",
    bucketOptions = [
${BUCKET_OPTIONS_CAPNP}    ],
    key = "${ESCAPED_KEY}",
    address = "${ESCAPED_CLUSTER_BIND}",
    advertise = "${ESCAPED_CLUSTER_ADVERTISE}",
    stopTimeoutMs = ${STOP_TIMEOUT_MS},
  ),
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-storage", disk = (path = "${ESCAPED_DATA_DIR}", writable = true)),
  ],
  sockets = [
    (name = "http", address = "${ESCAPED_BIND_HTTP}", http = (), service = "main"),
  ],
);
EOF
    emit_main_worker
  } > "${CFG_FILE}"

  echo "[workerd-entrypoint] Starting workerd in CLUSTER mode on ${BIND_HOST}:${PORT} (bind ${CLUSTER_BIND}, advertise ${CLUSTER_ADVERTISE}, bucket ${CLUSTER_BUCKET}, stopTimeoutMs ${STOP_TIMEOUT_MS}, shutdownDelayMs ${SHUTDOWN_DELAY_MS})"

  exec "${WORKERD_BIN}" serve --experimental --verbose "${CFG_FILE}" config
else
  # Single-node mode: embed built worker.js and static .wasm modules directly from DIST_DIR
  {
    cat <<EOF
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-storage", disk = (path = "${ESCAPED_DATA_DIR}", writable = true)),
  ],
  sockets = [
    (name = "http", address = "${ESCAPED_BIND_HTTP}", http = (), service = "main"),
  ],
);
EOF
    emit_main_worker
  } > "${CFG_FILE}"

  echo "[workerd-entrypoint] Starting workerd in SINGLE mode on ${BIND_HOST}:${PORT} (storage ${DATA_DIR})"
  exec "${WORKERD_BIN}" serve --verbose "${CFG_FILE}" config
fi
