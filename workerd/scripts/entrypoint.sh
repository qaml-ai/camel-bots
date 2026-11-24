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

  if [ -z "${CLUSTER_ADVERTISE}" ] && [ -n "${ECS_CONTAINER_METADATA_URI_V4:-}" ]; then
    CLUSTER_PORT="${CLUSTER_BIND##*:}"
    TASK_IP="$(curl -fsS --max-time 5 "${ECS_CONTAINER_METADATA_URI_V4}" | jq -er '.Networks[0].IPv4Addresses[0]')"
    CLUSTER_ADVERTISE="${TASK_IP}:${CLUSTER_PORT}"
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
  AWS_REGION_VAL="${AWS_REGION:-us-west-2}"

  BUCKET_OPTIONS=("aws_region=${AWS_REGION_VAL}")
  if [ -n "${AWS_ENDPOINT_URL:-}" ]; then
    BUCKET_OPTIONS+=("aws_endpoint=${AWS_ENDPOINT_URL}")
  fi

  # ECS Task Role credentials auto-rotation: workerd reads aws_credentials_file (reloaded on atomic rename),
  # NOT AWS_CONTAINER_CREDENTIALS_RELATIVE_URI (169.254.170.2).
  USE_ECS_CREDS_LOOP=0
  CREDS_FILE="${WORKERD_AWS_CREDENTIALS_FILE:-/tmp/aws-creds.env}"
  CREDS_REFRESH_SEC="${WORKERD_CREDS_REFRESH_SEC:-300}"

  if [ -n "${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:-}" ] && [ -z "${AWS_ACCESS_KEY_ID:-}" ]; then
    ECS_CREDS_HOST="${ECS_CREDENTIALS_HOST:-http://169.254.170.2}"
    ECS_CREDS_URL="${ECS_CREDS_HOST}${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}"

    fetch_ecs_creds() {
      local json ak sk tok tmp_file
      json="$(curl -fsS --max-time 5 "${ECS_CREDS_URL}")" || return 1
      ak="$(printf '%s' "${json}" | jq -er '.AccessKeyId')" || return 1
      sk="$(printf '%s' "${json}" | jq -er '.SecretAccessKey')" || return 1
      tok="$(printf '%s' "${json}" | jq -r '.Token // empty')" || return 1
      tmp_file="${CREDS_FILE}.tmp.$$"
      (
        umask 077
        {
          printf 'AWS_ACCESS_KEY_ID=%s\n' "${ak}"
          printf 'AWS_SECRET_ACCESS_KEY=%s\n' "${sk}"
          if [ -n "${tok}" ]; then
            printf 'AWS_SESSION_TOKEN=%s\n' "${tok}"
          fi
        } > "${tmp_file}"
      )
      chmod 600 "${tmp_file}"
      mv -f "${tmp_file}" "${CREDS_FILE}"
    }

    fetched=0
    for attempt in 1 2 3; do
      if fetch_ecs_creds; then
        fetched=1
        break
      fi
      echo "[workerd-entrypoint] WARN: failed to fetch ECS task credentials (attempt ${attempt}/3)" >&2
      sleep 2
    done
    if [ "${fetched}" -ne 1 ]; then
      echo "[workerd-entrypoint] ERROR: could not fetch initial ECS task credentials" >&2
      exit 1
    fi

    BUCKET_OPTIONS+=("aws_credentials_file=${CREDS_FILE}")
    USE_ECS_CREDS_LOOP=1
  elif [ -n "${AWS_CREDENTIALS_FILE:-}" ]; then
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

  if [ "${USE_ECS_CREDS_LOOP}" -eq 1 ]; then
    "${WORKERD_BIN}" serve --experimental --verbose "${CFG_FILE}" config &
    WORKERD_PID=$!

    (
      trap 'exit 0' TERM INT
      while kill -0 "${WORKERD_PID}" 2>/dev/null; do
        sleep "${CREDS_REFRESH_SEC}" &
        SLEEP_PID=$!
        wait "${SLEEP_PID}" 2>/dev/null || break
        kill -0 "${WORKERD_PID}" 2>/dev/null || break
        refreshed=0
        for retry in 1 2 3; do
          if fetch_ecs_creds; then
            refreshed=1
            break
          fi
          echo "[workerd-entrypoint] WARN: ECS credential refresh failed (attempt ${retry}/3)" >&2
          sleep 10 &
          RETRY_PID=$!
          wait "${RETRY_PID}" 2>/dev/null || break 2
        done
        if [ "${refreshed}" -ne 1 ]; then
          echo "[workerd-entrypoint] ERROR: ECS credential refresh failed after 3 attempts" >&2
        fi
      done
    ) &
    REFRESH_PID=$!

    forward_signal() {
      kill -TERM "${WORKERD_PID}" 2>/dev/null || true
    }
    trap forward_signal TERM INT

    set +e
    while true; do
      wait "${WORKERD_PID}"
      EXIT_CODE=$?
      if kill -0 "${WORKERD_PID}" 2>/dev/null; then
        continue
      fi
      break
    done
    set -e

    kill -TERM "${REFRESH_PID}" 2>/dev/null || true
    wait "${REFRESH_PID}" 2>/dev/null || true
    rm -f "${CREDS_FILE}" "${CREDS_FILE}.tmp."* 2>/dev/null || true
    exit "${EXIT_CODE}"
  else
    exec "${WORKERD_BIN}" serve --experimental --verbose "${CFG_FILE}" config
  fi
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
