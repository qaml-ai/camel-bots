#!/usr/bin/env bash
# Copies camel-bots secrets from AWS Secrets Manager directly into Cloudflare Workers (`camel-bots-worker`)
# via `wrangler secret bulk`, without printing any secret values.
set -euo pipefail

: "${CLOUDFLARE_ACCOUNT_ID:?Set CLOUDFLARE_ACCOUNT_ID}"
: "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN}"

REGION="${AWS_REGION:-us-west-2}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
chmod 600 "$TMP"

REGION="$REGION" TMP="$TMP" node -e '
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
  OBJECT_STORE_ENDPOINT: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  PAGES_PICTURE_ENDPOINT: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  CF_ANALYTICS_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
};

const psUrl = getAwsSecret("camel-bots/PLANETSCALE_DATABASE_URL");
if (psUrl && psUrl !== "None") out.DATABASE_URL = psUrl;

for (const name of awsSecretNames) {
  const val = getAwsSecret(`camel-bots/${name}`);
  if (val && val !== "None") out[name] = val;
}

const builderTenant = getAwsSecret("camelrun/v2/production/camel-bots/builders");
if (builderTenant && builderTenant !== "None") {
  out.BUILDER_V2_TENANT = builderTenant;
}

fs.writeFileSync(process.env.TMP, JSON.stringify(out), { mode: 0o600 });
console.log(`Prepared ${Object.keys(out).length} secrets for camel-bots-worker bulk upload:`);
console.log(Object.keys(out).sort().join(", "));
'

(cd "$HERE" && ./node_modules/.bin/wrangler secret bulk "$TMP")
echo "All secrets uploaded cleanly to camel-bots-worker."
