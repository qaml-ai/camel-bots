#!/bin/sh
set -eu
# A newly mounted Fly volume is root-owned. Only this bot's mount is touched.
mkdir -p /data
chown -R node:node /data
exec su --preserve-environment --shell /bin/sh node --command 'exec node --experimental-strip-types /app/runner/main.ts'
