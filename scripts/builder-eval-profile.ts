import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ProductOptions } from "../src/app/product-env.ts";

type EnvSetting =
  | { class: "product"; reason: string; secret?: true }
  | { class: "process"; reason: string; copy: boolean; clear?: true }
  | { class: "eval" | "off" | "unused"; reason: string };

const product = (reason: string): EnvSetting => ({ class: "product", reason });
const secret = (reason: string): EnvSetting => ({ class: "product", reason, secret: true });
const processSetting = (copy: boolean, reason: string): EnvSetting => ({ class: "process", reason, copy });
const infrastructure = (reason: string): EnvSetting => ({ class: "process", reason, copy: false, clear: true });
const local = (reason: string): EnvSetting => ({ class: "eval", reason });
const off = (reason: string): EnvSetting => ({ class: "off", reason });
const unused = (reason: string): EnvSetting => ({ class: "unused", reason });

/** Every setting the production node reads, plus retired names deployments can still supply. */
export const ENV_NAMES: Readonly<Record<string, EnvSetting>> = {
  BOT_MODEL: product("Sets the model bots use for AI."),
  BOT_MODEL_FALLBACK: product("Sets the retry model for bot AI."),
  BUILDER_MODEL: unused("The v1 builder path is retired; all builders run on v2 (BUILDER_V2_MODEL)."),
  BUILDER_PROMPT: product("Selects the builder's prompt."),
  BUILDER_TEMPLATES: product("Controls template tools and their prompt instructions."),
  CAMELRUN_SKILLS: product("Serves the SDK reference and authoring guides as camelRun v2 skills, which changes camel-builder's prompt."),
  BUILDER_THINKING: unused("The v1 builder path is retired; v2 builders do not accept thinking."),
  BUILDER_V2_MODEL: product("Sets the native builder model."),
  BUILDER_VISION_MODEL: product("Describes images for builders without vision."),
  BUILDER_WEB: product("Controls the builder's web tools and their prompt instructions."),
  MANAGER_V2_MODEL: product("Sets the native shared-bot manager model."),
  BIO_TEST: product("Controls the About me experiment."),
  CAMELRUN_WEBHOOK_SECRET: secret("Enables signature verification for voice webhooks."),
  CREATORS: product("Selects the creator program rollout."),
  CREDIT_REWARDS: product("Selects the earned-credit rollout."),
  CREDIT_SKUS: product("Enables paid credits and names the Discord SKUs."),
  DECIDE_DAILY_USD: product("Sets each bot's daily decision allowance."),
  END_USER_CREDITS: unused("End-user credits are always on in local Postgres."),
  END_USER_CREDITS_OWNERS: unused("End-user credits are on for everyone in local Postgres."),
  ERLC_API_KEY: secret("Enables ER:LC calls and the log feed."),
  GPT_CREDIT_MULTIPLIER: product("Scales GPT charges to local wallets."),
  HEAL_MODE: product("Controls automatic repairs and prompts in builder chats."),
  MODERATION_BREAKER_COOLOFF_MIN: product("Sets how long tripped bots pause destructive actions."),
  MODERATION_BREAKER_CHANNELS: product("Caps destructive channel actions in the breaker window."),
  MODERATION_BREAKER_ERLC: product("Caps ER:LC bans in the breaker window."),
  MODERATION_BREAKER_EVENTS: product("Caps destructive event actions in the breaker window."),
  MODERATION_BREAKER_EXPRESSIONS: product("Caps destructive expression actions in the breaker window."),
  MODERATION_BREAKER_JOINS: product("Caps join-related actions in the breaker window."),
  MODERATION_BREAKER_MEMBERS: product("Caps destructive member actions in the breaker window."),
  MODERATION_BREAKER_MESSAGES: product("Caps destructive message actions in the breaker window."),
  MODERATION_BREAKER_RANKS: product("Caps Roblox rank changes in the breaker window."),
  MODERATION_BREAKER_ROLES: product("Caps destructive role actions in the breaker window."),
  MODERATION_BREAKER_VOICE: product("Caps destructive voice actions in the breaker window."),
  PUBLIC_LINKS: product("Controls public bot links."),
  REFERRALS: product("Selects the referral rollout."),
  REFERRALS_MONTHLY_USD: product("Sets the program-wide referral budget."),
  REWARDS_MONTHLY_CREDITS: product("Sets the program-wide reward budget."),
  ROBLOX_CLIENT_ID: secret("Identifies the app for Roblox OAuth linking."),
  ROBLOX_CLIENT_SECRET: secret("Enables the app's Roblox OAuth exchange."),
  SHARED_PRESENCE: product("Enables presence on Camel's shared Discord app."),
  TEMPLATE_STARTS: product("Selects template-page onboarding."),
  TWITCH_CLIENT_ID: secret("Identifies the app for Twitch tools."),
  TWITCH_CLIENT_SECRET: secret("Enables Twitch app access tokens."),
  TWITCH_EVENTSUB_SECRET: secret("Enables signed Twitch EventSub messages."),
  VOICE: product("Enables listening in voice channels."),
  VOICE_ELEVENLABS: product("Enables ElevenLabs voice provider for voice calls (off by default, routing to OpenAI Realtime)."),

  PAGES_ENABLED: processSetting(true, "Copy the page feature switch before loading the app."),
  PAGES_IMAGE_HOST: processSetting(true, "Copy the allowed page image host before loading the app."),
  PAGES_PICTURE_BUCKET: infrastructure("Keep picture writes and cleanup off S3."),
  PAGES_PICTURE_ENDPOINT: infrastructure("Keep picture writes and cleanup off R2."),
  PAGES_PICTURE_REGION: infrastructure("Keep picture writes and cleanup off R2."),
  PAGES_PICTURE_PREFIX: infrastructure("Keep picture writes and cleanup off R2."),
  PAGES_PICTURE_ACCESS_KEY_ID: infrastructure("Keep picture writes and cleanup off R2."),
  PAGES_PICTURE_SECRET_ACCESS_KEY: infrastructure("Keep picture writes and cleanup off R2."),
  SVG_RENDERER: infrastructure("Keep eval SVG rendering local rather than calling a remote Worker."),
  IMAGES: infrastructure("Cloudflare Workers Images binding is only available in the Workers runtime."),
  WORKERD: infrastructure("Cloudflare Workers Service Binding to camel-bots-workerd is only available in the Workers runtime."),
  PREVIEW_EVAL_ROLES: processSetting(false, "The harness supplies its own test-server roles before preview.ts loads."),
  DATABASE_POOL_SIZE: processSetting(false, "Keep the eval database's connection limit."),
  AGENT_SANDBOX_DIR: processSetting(false, "Use the local sandbox directory."),
  WORKERD_URL: infrastructure("Run workerd locally."),
  WORKERD_AUTH_TOKEN: infrastructure("Local workerd needs no remote pool token."),
  CF_WORKERD_URL: infrastructure("Keep eval execution off production Cloudflare Durable Objects."),
  CF_WORKERD_SHARDS: infrastructure("Keep eval execution off production Cloudflare Durable Objects."),
  CF_WORKERD_AUTH_TOKEN: infrastructure("Keep eval execution off production Cloudflare Durable Objects."),
  OBJECT_STORE_ENDPOINT: infrastructure("Keep eval blobs off production R2 object storage."),
  OBJECT_STORE_REGION: infrastructure("Keep eval blobs off production R2 object storage."),
  OBJECT_STORE_BUCKET: infrastructure("Keep eval blobs off production R2 object storage."),
  OBJECT_STORE_PREFIX: infrastructure("Keep eval blobs off production R2 object storage."),
  OBJECT_STORE_ACCESS_KEY_ID: infrastructure("Keep eval blobs off production R2 object storage."),
  OBJECT_STORE_SECRET_ACCESS_KEY: infrastructure("Keep eval blobs off production R2 object storage."),
  CLICKHOUSE_URL: infrastructure("Keep eval telemetry off production ClickHouse."),
  CLICKHOUSE_DATABASE: infrastructure("Keep eval telemetry off production ClickHouse."),
  CLICKHOUSE_USER: infrastructure("Keep eval telemetry off production ClickHouse."),
  CLICKHOUSE_PASSWORD: infrastructure("Keep eval telemetry off production ClickHouse."),
  CLICKHOUSE_TIMEOUT_MS: infrastructure("Keep eval telemetry off production ClickHouse."),
  CLICKHOUSE_READS: infrastructure("Keep eval OLAP reads off production ClickHouse."),
  CF_ANALYTICS_INGEST_URL: infrastructure("Keep eval telemetry off production Cloudflare Workers Analytics Engine."),
  CF_ANALYTICS_INGEST_TOKEN: infrastructure("Keep eval telemetry off production Cloudflare Workers Analytics Engine."),
  CF_ANALYTICS_ACCOUNT_ID: infrastructure("Keep eval telemetry off production Cloudflare Workers Analytics Engine."),
  CF_ANALYTICS_API_TOKEN: infrastructure("Keep eval telemetry off production Cloudflare Workers Analytics Engine."),
  CF_ANALYTICS_DATASET: infrastructure("Keep eval telemetry off production Cloudflare Workers Analytics Engine."),
  CF_ANALYTICS_TIMEOUT_MS: infrastructure("Keep eval telemetry off production Cloudflare Workers Analytics Engine."),
  CF_ANALYTICS_READS: infrastructure("Keep eval OLAP reads off production Cloudflare Workers Analytics Engine."),
  CLOUDFLARE_ACCOUNT_ID: infrastructure("Keep eval telemetry off production Cloudflare Workers Analytics Engine."),
  PG_BOT_EVENTS_RETENTION_DAYS: infrastructure("Keep eval database off production retention pruning."),
  BOT_VERSIONS_S3_ONLY: infrastructure("Keep eval version blobs in local Postgres without requiring S3-only mode."),
  WORKERD_MAX_CONCURRENT: processSetting(false, "Use the eval pool's capacity."),
  WORKERD_BIN: processSetting(false, "Use the locally installed workerd binary."),

  BUILDER_V2_TENANT: local("The harness owns its camelRun tenant and key."),
  CAMELRUN_API_KEY: local("Authenticate to the eval's camelRun tenant."),
  CAMELRUN_URL: local("Connect to the harness's camelRun endpoint."),
  DATABASE_URL: local("Connect to the eval database."),
  DATA_DIR: local("Store files in the eval's working directory."),
  DISCORD_API_BASE: local("Use the eval's Discord endpoint."),
  DISCORD_APPLICATION_ID: local("Identify the eval's Discord app."),
  DISCORD_APP_GATEWAYS: local("The harness owns its app gateway connections."),
  DISCORD_CLIENT_SECRET: local("The eval supplies its web app's client secret."),
  DISCORD_PUBLIC_KEY: local("Verify interactions for the eval's Discord app."),
  DISCORD_SHARDS: local("The harness controls gateway connections."),
  DISCORD_SIGNIN_CLIENT_ID: local("Use the eval's sign-in client when needed."),
  DISCORD_SIGNIN_CLIENT_SECRET: local("Use the eval's sign-in credentials when needed."),
  DISCORD_TOKEN: local("Use the eval's Discord identity."),
  HOST: local("Bind the eval's HTTP listener."),
  INTERNAL_SECRET: local("Authenticate the eval node's internal requests."),
  INTERNAL_URL: local("Reach the eval node locally."),
  NODE_NAME: local("Identify the local eval node."),
  PORT: local("Listen on the eval port."),
  PUBLIC_ALIASES: local("The eval owns its public hostnames."),
  PUBLIC_URL: local("Expose the eval's callback URL."),
  SESSION_SECRET: local("Sign local sessions."),

  AGENT_SANDBOX_TEST_HOOKS: off("The native sandbox launcher uses this for its test probes."),
  AGENT_V8_JITLESS: off("The native sandbox launcher sets the v8-exec compiler mode."),
  AWS_REGION: off("The eval omits production alarm polling."),
  BOT_JOURNEY_ENABLED: off("The eval omits journey export."),
  BOT_JOURNEY_EXPORT_SECRET: off("The eval omits journey export authentication."),
  BOT_JOURNEY_INTERNAL_USERS: off("Internal-user filtering belongs to journey export."),
  BOT_JOURNEY_SALES_SECRET: off("The eval omits the authenticated sales destination."),
  BOT_JOURNEY_SALES_URL: off("The eval omits the sales destination."),
  CAMELRUN_DEFINITIONS_LIMIT: off("The watcher monitors the tenant's definition limit."),
  CAMELRUN_MONTHLY_CAP_USD: off("The watcher monitors the tenant's spending cap."),
  DATABASE_HOST: off("Only production uses its RDS proxy host."),
  ECS_CONTAINER_METADATA_URI_V4: off("Only ECS uses task metadata for networking and release identity."),
  GITHUB_APP_ID: off("The eval omits the triage GitHub app."),
  GITHUB_APP_INSTALLATION_ID: off("The eval omits the triage app installation."),
  GITHUB_APP_PRIVATE_KEY: off("The eval omits triage authentication."),
  GIT_SHA: off("Identifies the deployed release."),
  HELP_TO: off("Routes help mail to operators."),
  ISSUE_REPORT_FROM: off("Sets the production sender address."),
  MAIL: off("Controls operational mail delivery."),
  MCP_WIN_BACK: off("Controls owner win-back notices."),
  OPS_ALERT_TO: off("Routes production alerts."),
  OPS_READ_TOKEN: off("Authenticates read-only operator requests."),
  OPS_TOKEN: off("Authenticates production operators."),
  OWNER_NOTICES: off("Controls delivery of owner notices."),
  OWNER_TIPS: off("Controls delivery of first-user tips."),
  PROFILER: off("Enables the operations profiler."),
  PROFILER_MODEL: off("Sets the profiler's model."),
  PROFILER_MONTHLY_USD: off("Sets the profiler's budget."),
  PROMPT_CATEGORIES: off("Enables the operations category graph."),
  PROMPT_CATEGORIES_MONTHLY_USD: off("Sets the category graph budget."),
  CF_EMAIL_SENDING: off("Routes operational mail through Cloudflare Email Sending."),
  CF_EMAIL_ACCOUNT_ID: off("Selects the Cloudflare account for Email Sending."),
  CF_EMAIL_API_TOKEN: off("Authenticates operational mail to Cloudflare Email Sending."),
  S3_BUCKET: off("Locates production bot snapshots."),
  S3_PREFIX: off("Locates objects inside the snapshot bucket."),
  SES_CONFIGURATION_SET: off("Selects delivery tracking for operational mail."),
  SMOKE_BOT: off("Selects a release smoke test."),
  TEMPLATE_AUTO_UPDATES: off("Enables the live template update sweep."),
  TEMPLATE_AUTO_UPDATES_BATCH: off("Sizes the live template update sweep."),
  TOKEN_ENCRYPTION_KEY: off("Seals bring-your-own app tokens in a local vault."),
  TOKEN_KMS_KEY_ID: off("Identifies the production app-token vault."),
  TRIAGE: off("Starts operational triage."),
  TRIAGE_ALARM_BLIP_MINUTES: off("Sets the triage threshold for alarm duration."),
  TRIAGE_ALARM_BLIP_TIMES: off("Sets the triage threshold for repeat alarms."),
  TRIAGE_ALARM_PREFIXES: off("Selects alarms for triage."),
  TRIAGE_DIGEST: off("Enables the triage digest email."),
  TRIAGE_FUNNEL_DROP_PERCENT: off("Sets the triage funnel threshold."),
  TRIAGE_REPO: off("Routes triage issues to a repository."),
  TRIAGE_SIGNAL_HOURS: off("Sets the triage threshold for persistent product signals."),
  TRIAGE_SIGNAL_PEOPLE: off("Sets the triage threshold for affected people."),
  TRIAGE_SIGNAL_QUIET_HOURS: off("Sets when a quiet triage signal closes."),
  TRIAGE_USER_FAULT_BOTS: off("Sets the triage threshold for affected bots."),
  TRIAGE_USER_FAULT_HOURS: off("Sets the triage threshold for persistent user faults."),
  TRIAGE_WRITES: off("Controls triage writes to GitHub."),

  BOT_AGENTS_V2: unused("Native v2 bot, preview and voice agents are now always on."),
  BOT_AI_V2_TEXT: unused("Native v2 bot text calls are now always on."),
  BUILDER_V2_CANARY: unused("Per-user v2 canary overrides are retired; all builders run on v2."),
  BUILDER_V2_NEW: unused("Native v2 builders are now always on."),
  ISSUE_REPORT_TO: unused("Issue reports now go in the watcher's digest."),
  LOCAL_END_USER_CREDITS: unused("Local Postgres end-user credit accounting is now always on."),
  OPS_MCP_USERS: unused("Production fixes the operator list in code."),
  OPS_MCP_CODE_USERS: unused("Production grants the same tool access to all operators."),
  OPS_MCP_SUPPORT_USERS: unused("Production grants the same support access to all operators."),
  WORKERD_EXEC_BOTS: unused("Live execution has completed its move to workerd."),
  WORKERD_EXEC_LOAD_SCRIPT: unused("Bundle inspection has completed its move to workerd."),
  WORKERD_EXEC_PREVIEWS: unused("Previews have completed their move to workerd."),
  WORKERD_STORAGE_MODE: unused("WorkerdBotStore is now the sole bot SQLite storage backend."),
};

export type ProductionProfile = {
  source: "live" | "recorded";
  taskDefinition: string;
  readAt: string;
  env: Record<string, string>;
  secrets: string[];
  drift: Array<{ name: string; recorded: string | null; live: string | null }>;
};

type ProfileData = Pick<ProductionProfile, "taskDefinition" | "readAt" | "env" | "secrets">;
type Snapshot = Omit<ProfileData, "readAt"> & { recordedAt: string };
const snapshotPath = new URL("./builder-eval-production.json", import.meta.url);
const recordCommand = "node --experimental-strip-types scripts/builder-eval-profile.ts record";
const driftFix = `Production changed: run "${recordCommand}" and commit scripts/builder-eval-production.json (or ALLOW_DRIFT=1 to run on production's live values).`;
const copiesValue = (setting: EnvSetting) => setting.class === "product" ? !setting.secret : setting.class === "process" && setting.copy;

// Reports and diffs can show env verbatim. Check the boundary for both a live read and a hand-edited snapshot.
function checkProfileNames({ env, secrets }: Pick<ProfileData, "env" | "secrets">) {
  for (const name of Object.keys(env)) {
    if (!Object.hasOwn(ENV_NAMES, name) || !copiesValue(ENV_NAMES[name])) throw new Error(`Production profile must not contain a value for ${name}.`);
  }
  for (const name of secrets) {
    if (ENV_NAMES[name]?.class !== "product") throw new Error(`Production profile must not include the secret ${name}.`);
  }
}

function readRecorded(): ProductionProfile {
  const { taskDefinition, recordedAt, env, secrets } = JSON.parse(readFileSync(snapshotPath, "utf8")) as Snapshot;
  checkProfileNames({ env, secrets });
  return { source: "recorded", taskDefinition, readAt: recordedAt, env, secrets, drift: [] };
}

const run = promisify(execFile);
async function ecs(args: string[], query: string) {
  let stdout: string;
  try {
    ({ stdout } = await run("aws", ["ecs", ...args, "--region", "us-west-2", "--query", query, "--output", "json"], {
      env: { ...process.env, AWS_PAGER: "" }, timeout: 30_000,
    }));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error("AWS CLI missing: install aws to read the production ECS service.");
    // AWS error output can contain task metadata. Report only the operation that failed.
    throw new Error(`AWS ECS ${args[0]} failed. Check connectivity and credentials with read access to camel-bots in us-west-2.`);
  }
  return JSON.parse(stdout);
}

// An accessible task with an unclassified setting needs a decision even when a recorded profile exists.
class ClassificationError extends Error {}

async function readLive(): Promise<ProfileData> {
  const arn: unknown = await ecs(["describe-services", "--cluster", "camel-bots", "--services", "camel-bots"], "services[0].taskDefinition");
  const taskDefinition = typeof arn === "string" && /^arn:aws:ecs:us-west-2:904534089871:task-definition\/(camel-bots:\d+)$/.exec(arn)?.[1];
  if (typeof arn !== "string" || !taskDefinition) throw new Error("Could not find the production camel-bots service in account 904534089871, us-west-2.");

  // Project in the CLI: stdout contains only names for everything else, including ECS secret references.
  const names = Object.keys(ENV_NAMES).filter(name => copiesValue(ENV_NAMES[name]));
  const query = "taskDefinition.containerDefinitions[?name=='camel-bots'] | [0].{names:environment[].name," +
    `env:environment[?contains(\`${JSON.stringify(names)}\`, name)].{name:name,value:value},secrets:secrets[].name}`;
  const container: { names: string[]; env: { name: string; value: string }[]; secrets: string[] | null } | null =
    await ecs(["describe-task-definition", "--task-definition", arn], query);
  if (!container) throw new Error(`Container camel-bots missing from ${taskDefinition}.`);
  const secretNames = container.secrets ?? [];
  const unknown = [...container.names, ...secretNames].filter(name => !Object.hasOwn(ENV_NAMES, name));
  if (unknown.length) throw new ClassificationError(`Classify ${unknown.sort().join(", ")} in scripts/builder-eval-profile.ts so the eval keeps running what production runs.`);
  for (const name of container.names) {
    const setting = ENV_NAMES[name];
    if (setting.class === "product" && setting.secret) throw new ClassificationError(`${name} must be supplied through ECS secrets to record its presence safely.`);
  }

  const env = Object.fromEntries(container.env.map(entry => [entry.name, entry.value] as const).sort(([a], [b]) => a.localeCompare(b, "en")));
  const secrets = secretNames.filter(name => ENV_NAMES[name].class === "product").sort();
  return { taskDefinition, readAt: new Date().toISOString(), env, secrets };
}

function compareLive(live: ProfileData, recorded: ProductionProfile, allowDrift: boolean): ProductionProfile {
  checkProfileNames(live);
  const names = new Set([...Object.keys(recorded.env), ...Object.keys(live.env), ...recorded.secrets, ...live.secrets]);
  const value = (data: ProfileData, name: string) => data.secrets.includes(name) ? "<set>" : data.env[name] ?? null;
  const drift: ProductionProfile["drift"] = [];
  for (const name of [...names].sort()) {
    const before = value(recorded, name), after = value(live, name);
    if (before !== after) drift.push({ name, recorded: before, live: after });
  }
  if (drift.length && !allowDrift) {
    throw new Error([...drift.map(d => `${d.name}: recorded=${JSON.stringify(d.recorded)} live=${JSON.stringify(d.live)}`), driftFix].join("\n"));
  }
  return { ...live, source: "live", drift };
}

/** Use the snapshot only when the caller selects it. */
export async function productionProfile(
  options: { mode?: "live" | "recorded"; allowDrift?: boolean } = {},
  liveReader: () => Promise<ProfileData> = readLive,
): Promise<ProductionProfile> {
  const recorded = readRecorded();
  let profile = recorded;
  if ((options.mode ?? process.env.PROFILE) !== "recorded") {
    let live: ProfileData;
    try {
      live = await liveReader();
    } catch (error) {
      if (error instanceof ClassificationError) throw error;
      throw new Error(`Could not read production. ${(error as Error).message}\nPROFILE=recorded runs on the snapshot ${recorded.taskDefinition} from ${recorded.readAt}.`, { cause: error });
    }
    profile = compareLive(live, recorded, options.allowDrift ?? process.env.ALLOW_DRIFT === "1");
  }
  return profile;
}

function rejectThinking(name: string): never {
  throw new Error(`${name} would change nothing a v2 builder or manager runs. camelRun v2 accepts no thinking or reasoning field, the v2 builder and manager definitions send none, and camelRun runs every Azure model at low effort. Only v1 paths use builderThinking.`);
}

function validateOverrides(overrides: Record<string, unknown>): asserts overrides is Record<string, string> {
  for (const [name, value] of Object.entries(overrides)) {
    if (name === "MANAGER_THINKING" || name === "BUILDER_THINKING") rejectThinking(name);
    const setting = ENV_NAMES[name];
    if (setting?.class !== "product") throw new Error(`${name} is not a product setting. Only product settings can be overridden.`);
    if (setting.secret) throw new Error(`${name} is a secret and cannot be overridden.`);
    if (typeof value !== "string") throw new Error(`${name} must have a string environment value.`);
  }
}

/** Parses eval variant overrides from env. */
export function variantOverrides(env: Record<string, string | undefined>): Record<string, string> {
  let overrides: Record<string, unknown> = {};
  if (env.MANAGER_THINKING !== undefined) rejectThinking("MANAGER_THINKING");
  if (env.MODEL !== undefined) overrides.BUILDER_V2_MODEL = env.MODEL;
  if (env.MANAGER_MODEL !== undefined) overrides.MANAGER_V2_MODEL = env.MANAGER_MODEL;
  for (const name of ["BUILDER_THINKING", "BUILDER_PROMPT", "BUILDER_WEB", "BUILDER_TEMPLATES", "BOT_MODEL"]) {
    if (env[name] !== undefined) overrides[name] = env[name];
  }
  if (env.EVAL_ENV !== undefined) {
    let extra: unknown;
    try { extra = JSON.parse(env.EVAL_ENV); } catch { throw new Error("EVAL_ENV must be a JSON object of product names and string values."); }
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error("EVAL_ENV must be a JSON object of product names and string values.");
    // Object spread preserves all own names (including an invalid "__proto__" for validation).
    overrides = { ...overrides, ...extra };
  }
  validateOverrides(overrides);
  return overrides;
}

const require = createRequire(import.meta.url);

// Apply these before the product parsers load any app modules.
export function applyEvalProcessEnv(profile: ProductionProfile, env: NodeJS.ProcessEnv = process.env) {
  for (const [name, setting] of Object.entries(ENV_NAMES)) {
    if (setting.class !== "process") continue;
    if (setting.copy && Object.hasOwn(profile.env, name)) env[name] = profile.env[name];
    else if (setting.copy || setting.clear) delete env[name];
  }
}

/** Set the harness's PREVIEW_EVAL_ROLES before this call: the builder parsers load preview.ts. */
export function evalProductOptions(profile: ProductionProfile, overrides: Record<string, string> = {}): {
  env: Record<string, string>;
  options: ProductOptions;
  /** Install these before loading the app. Clear any inherited copy-enabled names absent here. */
  processEnv: Record<string, string>;
  forced: Record<string, string>;
  overrides: Record<string, string>;
} {
  validateOverrides(overrides);
  // Healing would prompt builders in the middle of a measured conversation.
  const forced = { HEAL_MODE: "off" };
  const processEnv: Record<string, string> = {};
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(profile.env)) {
    const setting = ENV_NAMES[name];
    if (setting?.class === "process" && setting.copy) processEnv[name] = value;
    if (setting?.class === "product" && !setting.secret) env[name] = value;
  }
  for (const name of profile.secrets) {
    const setting = ENV_NAMES[name];
    if (setting?.class !== "product" || !setting.secret) throw new Error(`Missing eval stand-in for ${name}.`);
    // Never credentials. A stand-in passes the same parser (Twitch requires 10–100 characters).
    env[name] = "builder-eval-stand-in";
  }
  Object.assign(env, forced, overrides);
  // Keep CLI reads and imports of the harness's profile API independent of app startup.
  const { productOptionsFromEnv } = require("../src/app/product-env.ts") as typeof import("../src/app/product-env.ts");
  const options = productOptionsFromEnv(env);
  for (const name of Object.keys(env)) {
    const setting = ENV_NAMES[name];
    if (setting.class === "product" && setting.secret) {
      env[name] = "<stand-in>";
    }
  }
  return { env, options, processEnv, forced, overrides: { ...overrides } };
}

async function cli(command: string | undefined) {
  if (command === "show") {
    console.log(JSON.stringify(await productionProfile(), null, 2));
  } else if (command === "check") {
    const profile = compareLive(await readLive(), readRecorded(), false);
    console.log(`Product settings match production (${profile.taskDefinition}).`);
  } else if (command === "record") {
    const { taskDefinition, readAt, env, secrets } = await readLive();
    const snapshot: Snapshot = { taskDefinition, recordedAt: readAt.slice(0, 10), env, secrets };
    checkProfileNames(snapshot);
    const temp = new URL(`./builder-eval-production.${randomUUID()}.tmp`, snapshotPath);
    try {
      await writeFile(temp, JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx" });
      await rename(temp, snapshotPath);
    } finally {
      await rm(temp, { force: true });
    }
    console.log(`Recorded ${taskDefinition} in scripts/builder-eval-production.json.`);
  } else {
    throw new Error("Usage: node --experimental-strip-types scripts/builder-eval-profile.ts show|check|record");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(process.argv[2]).catch(error => { console.error((error as Error).message); process.exitCode = 1; });
}
