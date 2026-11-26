#!/usr/bin/env bash
# Copies camel-bots secrets from AWS Secrets Manager directly into Cloudflare Workers (`camel-bots-app`)
# via `wrangler secret bulk`, without printing any secret values.
#
# Usage:
#   PLANETSCALE_DATABASE_URL="postgres://..." [RESEND_API_KEY="re_..."] ./cloudflare-app/scripts/sync-secrets.sh
set -euo pipefail

: "${CLOUDFLARE_ACCOUNT_ID:?Set CLOUDFLARE_ACCOUNT_ID}"
: "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN}"
: "${PLANETSCALE_DATABASE_URL:?Set PLANETSCALE_DATABASE_URL (direct port 5432 TLS connection string)}"

REGION="${AWS_REGION:-us-west-2}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
chmod 600 "$TMP"

node -e '
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const region = process.env.REGION;
const awsSecretNames = [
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
];

function getAwsSecret(id) {
  try {
    return execFileSync(
      "aws",
      ["secretsmanager", "get-secret-value", "--secret-id", id, "--region", region, "--query", "SecretString", "--output", "text"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return "";
  }
}

const out = {
  DATABASE_URL: process.env.PLANETSCALE_DATABASE_URL.trim(),
  OBJECT_STORE_ENDPOINT: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  PAGES_PICTURE_ENDPOINT: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  CF_ANALYTICS_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
};

if (process.env.RESEND_API_KEY?.trim()) {
  out.RESEND_API_KEY = process.env.RESEND_API_KEY.trim();
}

for (const name of awsSecretNames) {
  const val = getAwsSecret(`camel-bots/${name}`);
  if (val && val !== "None") out[name] = val;
}

const builderTenant = getAwsSecret("camelrun/v2/production/camel-bots/builders");
if (builderTenant && builderTenant !== "None") {
  out.BUILDER_V2_TENANT = builderTenant;
}

fs.writeFileSync(process.env.TMP, JSON.stringify(out), { mode: 0o600 });
console.log(`Prepared ${Object.keys(out).length} secrets for Cloudflare Workers bulk upload:`);
console.log(Object.keys(out).sort().join(", "));
' REGION="$REGION" TMP="$TMP"

(cd "$HERE" && npx wrangler secret bulk "$TMP")
echo "All secrets uploaded cleanly to camel-bots-app."
