#!/usr/bin/env bash
# Linux integration check for the optional preview image's actual uid/seccomp boundary.
# Run with scripts/sprite-test HEAD bash tests/run-ui-browser.sh, after committing the test tree.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$(pwd)
node_bin=$(command -v node)
screenshot=${UI_BROWSER_SCREENSHOT:-/tmp/camel-ui-preview.png}
sandbox_uid=50000
# Sprite's own init is uid 1001. The production launcher sweeps its sandbox uid, so tests must use a separate,
# empty range; otherwise a correct descendant cleanup would kill the disposable Sprite's init process too.
if ps -eo uid= | awk -v first="$sandbox_uid" '$1 >= first && $1 < first + 512 { found=1 } END { exit !found }'; then
  echo "The browser test uid range is already in use" >&2
  exit 1
fi
stage=$(mktemp -d /tmp/camel-ui-launcher.XXXXXX)
chmod 755 "$stage"
trap 'sudo rm -rf -- "$stage"' EXIT

# The exact driver dependency pins the browser revision, matching the optional Docker target.
PLAYWRIGHT_BROWSERS_PATH=/tmp/camel-bots-browser "$node_bin" node_modules/playwright-core/cli.js install --with-deps --only-shell chromium
chmod -R a+rX /tmp/camel-bots-browser
# The Sprite user's home is private. Copy only the checkout's code and installed packages into an accessible
# test directory; do not weaken that home directory or let a sandbox traverse it to find the Node executable.
mkdir "$stage/app"
cp -L "$node_bin" "$stage/node"
cp -R src tests node_modules package.json package-lock.json "$stage/app/"
chmod -R a+rX "$stage/app"
chmod 755 "$stage/node"
gcc -O2 -Wall -Wextra -Werror \
  "-DSANDBOX_UID=$sandbox_uid" "-DSANDBOX_GID=$sandbox_uid" \
  "-DNODE=\"$stage/node\"" "-DBROWSER_ENTRY=\"$stage/app/src/ui/browser-worker.ts\"" "-DSOCKET_DIR=\"$stage/sockets\"" \
  -o "$stage/launcher" sandbox/launcher.c -lseccomp
cd "$stage/app"
sudo env UI_BROWSER_TEST=1 UI_BROWSER_PARENT_SENTINEL=test-value UI_BROWSER_SCREENSHOT="$screenshot" AGENT_SANDBOX_TEST_HOOKS=1 \
  "$stage/launcher" "$stage/node" --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/ui-browser.test.ts
