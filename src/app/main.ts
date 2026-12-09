import { signinClientFromEnv } from "../api/discord-signin.ts";
import { autocompleteConfigFromEnv } from "../api/autocomplete.ts";
// A camel-bots node from its environment (README, "Run locally"). SIGTERM or SIGINT drains it: no new work, running
// events finish, every bot is snapshotted and released, then it leaves the cluster.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { productOptionsFromEnv } from "./product-env.ts";
import { mailFromEnv } from "../api/mail.ts";
import { vaultFromEnv } from "../discord/index.ts";
import { FsObjectStore, S3ObjectStore } from "../storage/index.ts";
import { profilerFromEnv } from "../ops/profiler.ts";
import { promptCategoriesFromEnv } from "../ops/prompt-categories.ts";
import { ownerNoticesFromEnv } from "../ops/owner-notices.ts";
import { autoUpdatesFromEnv, autoUpdatesBatchFromEnv } from "../templates/update.ts";
import { productionOpsAccess } from "../ops/mcp.ts";
import { databaseUrl } from "../db.ts";
import { RoutedWorkerdExec, WorkerdClient, WorkerdExec, createRoutedWorkerdClient, parseWorkerdShardRoutes, safeWorkerdUrl, workerdSettings } from "../runtime/index.ts";
import { createNode } from "./node.ts";
import { releaseSha } from "./release.ts";
import { builderV2TenantFromEnv } from "./builder-v2.ts";
import { cfAnalyticsConfigFromEnv, cfAnalyticsReadsEnabledFromEnv, clickhouseConfigFromEnv, clickhouseReadsEnabledFromEnv, pgBotEventsRetentionDaysFromEnv } from "../analytics/index.ts";

const env = process.env;
const builderV2Tenant = builderV2TenantFromEnv(env.BUILDER_V2_TENANT);
const required = (name: string) => {
  const value = env[name];
  if (!value) throw new Error(`Set ${name} (see the README's "Run locally")`);
  return value;
};

/**
 * DISCORD_SHARDS: "none", "all" (default), "<ids>/<total>", e.g. "0,1/4", or "leased": this node's share of the shards
 * and own apps, by lease with the other leased nodes (src/discord/gateway-leases.ts).
 */
function shards(value = "all") {
  if (value === "none") return false as const;
  if (value === "all") return {};
  if (value === "leased") return { leased: true };
  const match = /^([\d,]+)\/(\d+)$/.exec(value);
  if (!match) throw new Error(`DISCORD_SHARDS is "none", "all", "leased" or "<ids>/<total>", not "${value}"`);
  return { shardIds: match[1].split(",").map(Number), totalShards: Number(match[2]) };
}

const dir = resolve(env.DATA_DIR ?? "data");
const port = Number(env.PORT ?? 8080);
const internalUrl = env.INTERNAL_URL || undefined;
// What this node runs: GIT_SHA.
const release = {
  version: (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version,
  sha: releaseSha(env.GIT_SHA),
};
// What published bots do, for the team's dashboard (src/ops/profiler.ts): on production (PUBLIC_URL on bots.camelai.com)
// or with PROFILER=on; PROFILER=off always turns it off, as does a PROFILER_MONTHLY_USD that isn't a number of dollars
// (its own monthly cap, $20 by default). PROFILER_MODEL: used when camelRun lists it; else BOT_MODEL when that is GPT-6
// Luna; else GPT-6 Luna on Azure, OpenAI or OpenRouter, the first listed.
const profiler = profilerFromEnv(env);
if ("off" in profiler) console.log(JSON.stringify({ type: "profiler_off", reason: profiler.off }));
// The category graph of what people ask for (src/ops/prompt-categories.ts): only with PROMPT_CATEGORIES=on, on
// production, so it goes out team-first; PROMPT_CATEGORIES_MONTHLY_USD caps its month ($5 by default).
const categories = promptCategoriesFromEnv(env);
if ("off" in categories) console.log(JSON.stringify({ type: "prompt_categories_off", reason: categories.off }));
// The alert-triage agent's tool server (/ops/triage/mcp, docs/operations/triage-agent.md): only with TRIAGE=on and the
// camel-triage GitHub App's three credentials. TRIAGE_REPO: where it files issues (qaml-ai/camel-bots). TRIAGE_WRITES:
// dry-run unless `on` (`off` refuses every write). TRIAGE_DIGEST=email sends the day's digest to OPS_ALERT_TO.
const triageGitHub = env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID && env.GITHUB_APP_PRIVATE_KEY
  ? { appId: env.GITHUB_APP_ID.trim(), installationId: env.GITHUB_APP_INSTALLATION_ID.trim(), privateKey: env.GITHUB_APP_PRIVATE_KEY.includes("\n") ? env.GITHUB_APP_PRIVATE_KEY : env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n"), repo: env.TRIAGE_REPO ?? "qaml-ai/camel-bots" } : undefined;
// TRIAGE_USER_FAULT_BOTS (3) and TRIAGE_USER_FAULT_HOURS (24): a user's fault gets an issue once that many bots have it,
// or one has had it that long. Anything but a whole number above zero is ignored.
const whole = (value: string | undefined) => value && /^[1-9]\d{0,5}$/.test(value.trim()) ? Number(value) : undefined;
const triageLimits = {
  ...(whole(env.TRIAGE_USER_FAULT_BOTS) ? { userFaultBots: whole(env.TRIAGE_USER_FAULT_BOTS)! } : {}),
  ...(whole(env.TRIAGE_USER_FAULT_HOURS) ? { userFaultHours: whole(env.TRIAGE_USER_FAULT_HOURS)! } : {}),
  // TRIAGE_ALARM_BLIP_TIMES (3) and TRIAGE_ALARM_BLIP_MINUTES (10): legacy alarm occurrences that cleared by
  // themselves get an issue once they fired that many times in a day, or stayed open that long.
  ...(whole(env.TRIAGE_ALARM_BLIP_TIMES) ? { alarmBlipTimes: whole(env.TRIAGE_ALARM_BLIP_TIMES)! } : {}),
  ...(whole(env.TRIAGE_ALARM_BLIP_MINUTES) ? { alarmBlipMinutes: whole(env.TRIAGE_ALARM_BLIP_MINUTES)! } : {}),
  // TRIAGE_SIGNAL_PEOPLE (3), TRIAGE_SIGNAL_HOURS (3) and TRIAGE_SIGNAL_QUIET_HOURS (24): a product signal gets an issue
  // once that many people or bots had it in a day, or one lasted that long; its issue closes after that long quiet.
  ...(whole(env.TRIAGE_SIGNAL_PEOPLE) ? { signalPeople: whole(env.TRIAGE_SIGNAL_PEOPLE)! } : {}),
  ...(whole(env.TRIAGE_SIGNAL_HOURS) ? { signalHours: whole(env.TRIAGE_SIGNAL_HOURS)! } : {}),
  ...(whole(env.TRIAGE_SIGNAL_QUIET_HOURS) ? { signalQuietHours: whole(env.TRIAGE_SIGNAL_QUIET_HOURS)! } : {}),
  // TRIAGE_FUNNEL_DROP_PERCENT (50): funnel_drop's issue opens while that share of a day's sign-ups built nothing, and
  // closes once it is below.
  ...(whole(env.TRIAGE_FUNNEL_DROP_PERCENT) && whole(env.TRIAGE_FUNNEL_DROP_PERCENT)! <= 100 ? { funnelDropPercent: whole(env.TRIAGE_FUNNEL_DROP_PERCENT)! } : {}),
};
if (env.TRIAGE === "on" && !(triageGitHub && env.PUBLIC_URL)) console.log(JSON.stringify({ type: "triage_off", reason: triageGitHub ? "PUBLIC_URL is not set" : "the GitHub App's credentials are not set" }));
const opsAccess = productionOpsAccess();
const opsTeam = opsAccess.mcpUsers;
const { twitchOff, ...product } = productOptionsFromEnv(env);
if (twitchOff) console.log(JSON.stringify({ type: "twitch_off", reason: twitchOff }));
// Bring-your-own Discord apps, when there is a vault for their tokens and the web API.
const vault = env.PUBLIC_URL ? vaultFromEnv(env) : undefined;
if (product.paid) console.log(JSON.stringify({ type: "paid_credits_on", skus: product.paid.skus.sku }));
// Self-hosted workerd runtime for untrusted bot execution (required in production), with optional
// canary / cutover routing to Cloudflare Durable Objects (`CF_WORKERD_URL` + `CF_WORKERD_SHARDS`).
const workerdUrl = required("WORKERD_URL");
const workerdConfig = workerdSettings({ ...env, WORKERD_URL: workerdUrl });
const primaryWorkerdPool = new WorkerdExec({
  url: workerdConfig.url!,
  ...(workerdConfig.authToken ? { authToken: workerdConfig.authToken } : {}),
  max: workerdConfig.max,
});
const primaryWorkerdClient = new WorkerdClient({
  url: workerdConfig.url!,
  ...(workerdConfig.authToken ? { authToken: workerdConfig.authToken } : {}),
});
const cfWorkerdUrl = env.CF_WORKERD_URL?.trim() || undefined;
const cfWorkerdRoutes = parseWorkerdShardRoutes(env.CF_WORKERD_SHARDS);
let workerdPool: WorkerdExec | RoutedWorkerdExec = primaryWorkerdPool;
let workerdClient: WorkerdClient = primaryWorkerdClient;
if (cfWorkerdUrl && cfWorkerdRoutes.size > 0) {
  const cfToken = env.CF_WORKERD_AUTH_TOKEN?.trim() || workerdConfig.authToken;
  const cfPool = new WorkerdExec({
    url: cfWorkerdUrl,
    ...(cfToken ? { authToken: cfToken } : {}),
    max: workerdConfig.max,
  });
  const cfClient = new WorkerdClient({
    url: cfWorkerdUrl,
    ...(cfToken ? { authToken: cfToken } : {}),
  });
  workerdPool = new RoutedWorkerdExec(primaryWorkerdPool, cfPool, cfWorkerdRoutes);
  workerdClient = createRoutedWorkerdClient(primaryWorkerdClient, cfClient, cfWorkerdRoutes);
  console.log(JSON.stringify({
    type: "cf_workerd_routing_configured",
    url: safeWorkerdUrl(cfWorkerdUrl),
    shards: [...cfWorkerdRoutes],
  }));
}
console.log(JSON.stringify({
  type: "workerd_exec_configured",
  url: safeWorkerdUrl(workerdConfig.url!),
  max: workerdConfig.max,
}));

// Bot bundles and snapshots: any S3-compatible store (Cloudflare R2, MinIO, ...) at OBJECT_STORE_ENDPOINT, else local
// files under DATA_DIR.
function objectStoreFromEnv() {
  const r2Endpoint = env.OBJECT_STORE_ENDPOINT?.trim();
  const bucket = env.OBJECT_STORE_BUCKET?.trim();
  if (bucket && !r2Endpoint) throw new Error("OBJECT_STORE_BUCKET needs OBJECT_STORE_ENDPOINT (an S3-compatible endpoint)");
  if (r2Endpoint && bucket) {
    console.log(JSON.stringify({ type: "object_store_configured", provider: "s3-compatible", bucket, endpoint: r2Endpoint }));
    return new S3ObjectStore({
      bucket,
      endpoint: r2Endpoint,
      region: env.OBJECT_STORE_REGION?.trim() || "auto",
      prefix: env.OBJECT_STORE_PREFIX ?? "snapshots/",
      forcePathStyle: true,
      accessKeyId: required("OBJECT_STORE_ACCESS_KEY_ID"),
      secretAccessKey: required("OBJECT_STORE_SECRET_ACCESS_KEY"),
    });
  }
  return new FsObjectStore(join(dir, "objects"));
}

const node = await createNode({
  node: env.NODE_NAME ?? hostname(),
  database: databaseUrl(required("DATABASE_URL"), env.DATABASE_HOST),
  objects: objectStoreFromEnv(),
  port,
  host: env.HOST ?? "0.0.0.0",
  ...(internalUrl ? { internalUrl } : {}),
  internalSecret: required("INTERNAL_SECRET"),
  ...(builderV2Tenant ? { builderV2Tenant } : {}),
  ...product,
  discord: {
    token: required("DISCORD_TOKEN"), applicationId: required("DISCORD_APPLICATION_ID"), publicKey: required("DISCORD_PUBLIC_KEY"),
    ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
    gateway: shards(env.DISCORD_SHARDS),
  },
  camelRun: { url: env.CAMELRUN_URL ?? "https://run.camelai.com", apiKey: required("CAMELRUN_API_KEY"), ...product.camelRun },
  // The web app's API, when PUBLIC_URL is set.
  ...(env.PUBLIC_URL ? { web: { publicUrl: env.PUBLIC_URL, publicAliases: (env.PUBLIC_ALIASES ?? "").split(",").map(url => url.trim()).filter(Boolean), clientSecret: required("DISCORD_CLIENT_SECRET"), signin: signinClientFromEnv(env), sessionSecret: required("SESSION_SECRET"), ...(env.MCP_OAUTH_SECRET ? { oauthSecret: env.MCP_OAUTH_SECRET } : {}),
    ...(autocompleteConfigFromEnv(env) ? { autocomplete: autocompleteConfigFromEnv(env) } : {}),
    scanLogin: { secret: env.SCAN_LOGIN_SECRET, user: env.SCAN_LOGIN_USER, ips: env.SCAN_LOGIN_IPS },
    ...(env.BOT_JOURNEY_ENABLED === "true" ? { journey: {
      salesUrl: env.BOT_JOURNEY_SALES_URL ?? "https://camelai.com",
      salesSecret: required("BOT_JOURNEY_SALES_SECRET"),
      ...(env.BOT_JOURNEY_EXPORT_SECRET ? { exportSecret: env.BOT_JOURNEY_EXPORT_SECRET } : {}),
      internalUsers: (env.BOT_JOURNEY_INTERNAL_USERS ?? "").split(",").map(value => value.trim()).filter(Boolean),
    } } : {}),
  } } : {}),
  ...(vault ? { apps: { vault } } : {}),
  // camel-builder's bug reports are stored and listed in the watcher's daily digest, not emailed one by one (no `to`).
  // ISSUE_REPORT_FROM and Cloudflare Email Sending (CF_EMAIL_*) send the watcher's, the owner notices', Get help's and
  // email codes' email. MAIL=log sends none and logs each one's addresses and subject instead (mail_logged), from
  // camel-bots@mail.camelai.com by default (src/api/mail.ts, mailFromEnv).
  issueReports: { release, ...mailFromEnv(env) },
  // Get help's requests go to HELP_TO (comma separated; support@camelai.com by default).
  help: { ...(env.HELP_TO ? { to: env.HELP_TO } : {}) },
  // Operations (docs/operations/observability.md): the operator API with OPS_TOKEN; the watcher's alerts to OPS_ALERT_TO.
  // CAMELRUN_MONTHLY_CAP_USD: the camelRun tenant's monthly cap (its maxMonthlyCost), which the watcher compares spend with.
  // Production ops: Miguel, Illiana and lettucee only, with equal access to every tool.
  // Legacy OPS_MCP_*_USERS environment overrides are ignored.
  // OPS_READ_TOKEN: read-only bearer tokens (comma separated, to rotate) for GET /api/ops/:tool only (src/ops/read-tokens.ts).
  ops: {
    ...(env.OPS_TOKEN ? { token: env.OPS_TOKEN } : {}), ...(env.OPS_ALERT_TO ? { alertTo: env.OPS_ALERT_TO } : {}),
    ...opsAccess,
    ...(env.OPS_ADMIN_TOKEN ? { adminToken: env.OPS_ADMIN_TOKEN } : {}),
    ...(env.OPS_READ_TOKEN ? { readTokens: env.OPS_READ_TOKEN.split(",").map(token => token.trim()).filter(Boolean) } : {}),
    ...(env.CAMELRUN_MONTHLY_CAP_USD ? { camelRunCapUsd: Number(env.CAMELRUN_MONTHLY_CAP_USD) } : {}),
  },
  ...("settings" in profiler ? { profiler: profiler.settings } : {}),
  ...("settings" in categories ? { promptCategories: categories.settings } : {}),
  // SMOKE_BOT: a team bot (with an agent) whose real agent turn and ctx.ai call each release runs once after it starts
  // (src/ops/smoke.ts), keyed by the release's commit. Unset: no smoke.
  ...(env.SMOKE_BOT ? { smoke: { bot: env.SMOKE_BOT.trim(), ...(release.sha ? { release: release.sha } : {}) } } : {}),
  // Tell owners when their own app's bot goes offline (src/ops/owner-notices.ts); OWNER_NOTICES=off turns it off.
  // OWNER_TIPS=off turns off only the first-real-users tips (src/ops/first-user-notices.ts).
  ownerNotices: ownerNoticesFromEnv(env),
  templateUpdates: {
    get enabled() { return autoUpdatesFromEnv(env); },
    get batch() { return autoUpdatesBatchFromEnv(env); },
  },
  ...(env.TRIAGE === "on" && triageGitHub ? { triage: { github: triageGitHub, writes: env.TRIAGE_WRITES === "on" ? "on" as const : env.TRIAGE_WRITES === "off" ? "off" as const : "dry-run" as const, digest: env.TRIAGE_DIGEST === "email", limits: triageLimits } } : {}),
  // DISCORD_APP_GATEWAYS: on or off; by default the node holding shard 0 holds the apps' gateway connections.
  ...(env.DISCORD_APP_GATEWAYS ? { appGateways: { run: env.DISCORD_APP_GATEWAYS === "on" } } : {}),
  pool: workerdPool,
  workerdClient,
  ...(clickhouseConfigFromEnv(env) ? {
    clickhouse: clickhouseConfigFromEnv(env)!,
    clickhouseReads: clickhouseReadsEnabledFromEnv(env),
  } : {}),
  ...(cfAnalyticsConfigFromEnv(env) ? {
    cfAnalytics: cfAnalyticsConfigFromEnv(env)!,
    cfAnalyticsReads: cfAnalyticsReadsEnabledFromEnv(env),
  } : {}),
  ...(pgBotEventsRetentionDaysFromEnv(env) !== undefined ? { pgBotEventsRetentionDays: pgBotEventsRetentionDaysFromEnv(env)! } : {}),
});
console.log(JSON.stringify({ type: "listening", node: node.node, url: node.url, uptimeMs: Math.round(process.uptime() * 1000) }));

let draining = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (draining) return;
    draining = true;
    console.log(JSON.stringify({ type: "draining", signal }));
    const started = Date.now();
    node.drain().then(() => {
      workerdPool?.close();
      console.log(JSON.stringify({ type: "drained", ms: Date.now() - started }));
      process.exit(0);
    }, error => {
      workerdPool?.close();
      console.error(JSON.stringify({ type: "drain_failed", ms: Date.now() - started, error: (error as Error).message }));
      process.exit(1);
    });
  });
}
