#!/usr/bin/env bash
# Build only the fixed native bridge. Generated source is never host-executed.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .runner-build
cc -O2 -Wall -Wextra -Werror runner/workerd/bridge.c -o .runner-build/bridge
