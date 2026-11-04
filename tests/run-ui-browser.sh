#!/usr/bin/env bash
# Linux integration check for the optional preview image's actual uid/seccomp boundary.
# Run with scripts/sprite-test HEAD bash tests/run-ui-browser.sh, after committing the test tree.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$(pwd)
node_bin=$(command -v node)
stage=$(mktemp -d /tmp/camel-ui-launcher.XXXXXX)
chmod 755 "$stage"
trap 'sudo rm -rf -- "$stage"' EXIT

# The exact driver dependency pins the browser revision, matching the optional Docker target.
PLAYWRIGHT_BROWSERS_PATH=/tmp/camel-bots-browser "$node_bin" node_modules/playwright-core/cli.js install --with-deps --only-shell chromium
chmod -R a+rX /tmp/camel-bots-browser
gcc -O2 -Wall -Wextra -Werror \
  "-DNODE=\"$node_bin\"" "-DBROWSER_ENTRY=\"$repo/src/ui/browser-worker.ts\"" "-DSOCKET_DIR=\"$stage/sockets\"" \
  -o "$stage/launcher" sandbox/launcher.c -lseccomp
sudo env UI_BROWSER_TEST=1 UI_BROWSER_PARENT_SENTINEL=test-value AGENT_SANDBOX_TEST_HOOKS=1 \
  "$stage/launcher" "$node_bin" --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/ui-browser.test.ts
