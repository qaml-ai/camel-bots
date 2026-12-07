#!/usr/bin/env bash
# Bulk-uploads camel-bots secrets from a local 0600 env file into Cloudflare Workers (`camel-bots-worker`)
# via `wrangler secret bulk`, without printing any secret values.
#
# Usage:
#   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... cloudflare-worker/scripts/sync-secrets.sh [path/to/secrets.env]
#
# File resolution: first argument, else $CAMEL_BOTS_SECRETS_FILE, else ~/.config/camel-bots/secrets.env.
# Format: shell-quoted `NAME='value'` lines (multi-line values supported), `#` comments allowed.
set -euo pipefail

: "${CLOUDFLARE_ACCOUNT_ID:?Set CLOUDFLARE_ACCOUNT_ID}"
: "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN}"

SECRETS_FILE="${1:-${CAMEL_BOTS_SECRETS_FILE:-$HOME/.config/camel-bots/secrets.env}}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
chmod 600 "$TMP"

SECRETS_FILE="$SECRETS_FILE" TMP="$TMP" node -e '
const fs = require("node:fs");

const file = process.env.SECRETS_FILE;
let st;
try {
  st = fs.statSync(file);
} catch {
  console.error(`Secrets file not found: ${file}`);
  process.exit(1);
}
if (!st.isFile()) {
  console.error(`Secrets path is not a regular file: ${file}`);
  process.exit(1);
}
const mode = st.mode & 0o777;
if (mode & 0o077) {
  console.error(`Refusing to read ${file}: mode ${mode.toString(8)} is group/world accessible (run: chmod 600 ${file})`);
  process.exit(1);
}

// Parse shell-quoted env file: NAME=\x27value\x27 (supports multi-line values, \x27\\\x27\x27 escapes, double quotes, # comments).
function parseEnvFile(text) {
  const entries = new Map();
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i++;
    if (i >= n) break;
    if (text[i] === "#") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (text.startsWith("export ", i) || text.startsWith("export\t", i)) {
      i += 6;
      while (i < n && (text[i] === " " || text[i] === "\t")) i++;
    }
    const nameStart = i;
    while (i < n && /[A-Za-z0-9_]/.test(text[i])) i++;
    const name = text.slice(nameStart, i);
    if (!name || text[i] !== "=") {
      console.error(`Malformed line in ${file} near offset ${nameStart}`);
      process.exit(1);
    }
    i++; // skip "="
    let val = "";
    if (i < n && text[i] === "\x27") {
      i++;
      while (i < n) {
        if (text[i] === "\x27") {
          if (text.slice(i, i + 4) === "\x27\\\x27\x27") {
            val += "\x27";
            i += 4;
            continue;
          }
          i++;
          break;
        }
        val += text[i++];
      }
      while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\r")) i++;
      if (i < n && text[i] === "#") while (i < n && text[i] !== "\n") i++;
    } else if (i < n && text[i] === "\"") {
      i++;
      while (i < n && text[i] !== "\"") {
        if (text[i] === "\\" && i + 1 < n) {
          const next = text[++i];
          val += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next;
          i++;
        } else {
          val += text[i++];
        }
      }
      if (text[i] === "\"") i++;
      while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\r")) i++;
      if (i < n && text[i] === "#") while (i < n && text[i] !== "\n") i++;
    } else {
      const valStart = i;
      while (i < n && text[i] !== "\n" && text[i] !== "\r") i++;
      val = text.slice(valStart, i).trim();
    }
    entries.set(name, val);
  }
  return entries;
}

const allowedSecretNames = [
  "DATABASE_URL",
  "BUILDER_V2_TENANT",
  "INTERNAL_SECRET",
  "SESSION_SECRET",
  "OPS_TOKEN",
  "OPS_READ_TOKEN",
  "DISCORD_TOKEN",
  "DISCORD_APPLICATION_ID",
  "DISCORD_PUBLIC_KEY",
  "DISCORD_CLIENT_SECRET",
  "DISCORD_SIGNIN_CLIENT_ID",
  "DISCORD_SIGNIN_CLIENT_SECRET",
  "CAMELRUN_API_KEY",
  "CAMELRUN_WEBHOOK_SECRET",
  "WORKERD_AUTH_TOKEN",
  "TOKEN_ENCRYPTION_KEY",
  "OBJECT_STORE_ACCESS_KEY_ID",
  "OBJECT_STORE_SECRET_ACCESS_KEY",
  "CF_ANALYTICS_API_TOKEN",
  "GITHUB_APP_ID",
  "GITHUB_APP_INSTALLATION_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "ROBLOX_CLIENT_ID",
  "ROBLOX_CLIENT_SECRET",
  "ERLC_API_KEY",
  "TWITCH_CLIENT_ID",
  "TWITCH_CLIENT_SECRET",
  "TWITCH_EVENTSUB_SECRET",
  "BOT_JOURNEY_SALES_SECRET",
  "BOT_JOURNEY_EXPORT_SECRET",
  "AUTOCOMPLETE_API_KEY",
];
const allowed = new Set(allowedSecretNames);
const parsed = parseEnvFile(fs.readFileSync(file, "utf8"));

const out = {
  OBJECT_STORE_ENDPOINT: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  PAGES_PICTURE_ENDPOINT: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  CF_ANALYTICS_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
};

const skipped = [];
for (const [name, rawVal] of parsed) {
  const val = rawVal.trim();
  if (name === "PLANETSCALE_DATABASE_URL") {
    if (val && !parsed.get("DATABASE_URL")?.trim()) out.DATABASE_URL = val;
    else skipped.push(name);
    continue;
  }
  if (!allowed.has(name)) {
    skipped.push(name);
    continue;
  }
  if (val) out[name] = val;
}

fs.writeFileSync(process.env.TMP, JSON.stringify(out), { mode: 0o600 });
console.log(`Prepared ${Object.keys(out).length} secrets for camel-bots-worker bulk upload:`);
console.log(Object.keys(out).sort().join(", "));
if (skipped.length) {
  console.log(`Skipped ${skipped.length} key(s) not in allowlist:`);
  console.log(skipped.sort().join(", "));
}
'

(cd "$HERE" && ./node_modules/.bin/wrangler secret bulk "$TMP")
echo "All secrets uploaded cleanly to camel-bots-worker."
