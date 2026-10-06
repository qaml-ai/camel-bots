#!/usr/bin/env bash
# Local artifact build only; requires already installed lockfile dependencies.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .runner-build
./node_modules/.bin/esbuild runner/worker.ts --bundle --platform=node --format=esm --packages=external --outfile=.runner-build/worker.mjs
