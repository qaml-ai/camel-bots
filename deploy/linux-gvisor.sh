#!/usr/bin/env bash
# Existing approved native Linux test host only. No package/runtime installation.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == Linux ]] || { echo 'Native Linux required; no fallback.' >&2; exit 1; }
[[ -f /sys/fs/cgroup/cgroup.controllers ]] || { echo 'cgroup v2 required.' >&2; exit 1; }
# Fixture databases must be on a preconfigured private, kernel-bounded scratch
# filesystem (e.g. tmpfs size=8m,nr_inodes=1024). No mounts are created here.
node --import tsx --input-type=module -e 'import {requireBoundedFilesystem} from "./runner/storage.ts";import {tmpdir} from "node:os";requireBoundedFilesystem(tmpdir());'
bash deploy/build-worker.sh
docker --host unix:///var/run/docker.sock build -f Dockerfile.sandbox -t camel-bots-sandbox:verification .
export SANDBOX_IMAGE="$(docker --host unix:///var/run/docker.sock image inspect --format '{{.Id}}' camel-bots-sandbox:verification)"
export RUN_GVISOR_TESTS=true
npm run check
# Include actual host limits, isolation probes and product path results in evidence.
docker --host unix:///var/run/docker.sock version --format '{{json .Server}}'
/usr/bin/runsc --version
[[ -z "$(docker --host unix:///var/run/docker.sock ps -aq --filter label=camel-bots.sandbox=true)" ]] || { echo 'Sandbox cleanup incomplete.' >&2; exit 1; }
