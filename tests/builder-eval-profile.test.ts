import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ClassificationError, ENV_NAMES, applyEvalProcessEnv, evalProductOptions, productionProfile, variantOverrides, workerProfile } from "../scripts/builder-eval-profile.ts";
import { productOptionsFromEnv } from "../src/app/product-env.ts";
import { FREE_TIER } from "../src/shared/free-tier.ts";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const workerDir = fileURLToPath(new URL("../cloudflare-worker/", import.meta.url));
const recorded = () => productionProfile({ mode: "recorded" }, async () => { throw new Error("unexpected live read"); });

// Scan helpers too: most take the whole env, and required() and breakerLimits' over() index it by name.
function envReads(source: string): string[] {
  const names = new Set<string>();
  for (const pattern of [
    /\benv\s*\??\.\s*([A-Z][A-Z0-9_]*)\b/g,
    /\benv\s*(?:\?\.)?\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g,
    /\b(?:required|over)\(\s*["']([A-Z][A-Z0-9_]*)["']/g,
  ]) {
    for (const match of source.matchAll(pattern)) names.add(match[1]);
  }
  for (const [, fields] of source.matchAll(/\b(?:const|let)\s*\{([^{}]+)\}\s*=\s*(?:process\.)?env\b/g)) {
    for (const field of fields.split(",")) {
      const name = /^\s*([A-Z][A-Z0-9_]*)\b/.exec(field)?.[1];
      if (name) names.add(name);
    }
  }
  return [...names];
}

test("classify every env name the node, the Worker and their helpers read", () => {
  for (const dir of [src, join(workerDir, "src")]) {
    for (const path of readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith(".ts") && path !== "generated-embedded-assets.ts")) {
      const names = envReads(readFileSync(join(dir, path), "utf8"));
      for (const name of names) {
        assert.ok(Object.hasOwn(ENV_NAMES, name), `${join(dir, path)} reads ${name}: classify it in scripts/builder-eval-profile.ts so the eval keeps running what production runs.`);
      }
    }
  }
  // Catch computed reads in the product helpers, and product settings accidentally marked off or unused.
  const reads = new Set(envReads(readFileSync(join(src, "app/product-env.ts"), "utf8")));
  productOptionsFromEnv(new Proxy<Record<string, string | undefined>>({}, {
    get(_, name: string) { reads.add(name); return name === "ROBLOX_CLIENT_ID" ? "eval-id" : undefined; },
  }));
  assert.deepEqual([...reads].sort(), Object.keys(ENV_NAMES).filter(name => ENV_NAMES[name].class === "product").sort(),
    "Classify product settings in scripts/builder-eval-profile.ts so the eval keeps running what production runs.");
});

test("main passes the shared product options and adds its camelRun connection", () => {
  const main = readFileSync(join(src, "app/main.ts"), "utf8");
  assert.match(main, /import \{ productOptionsFromEnv \} from "\.\/product-env\.ts"/);
  assert.match(main, /\{ twitchOff, \.\.\.product \} = productOptionsFromEnv\(env\)/);
  assert.match(main, /createNode\(\{[\s\S]*?\.\.\.product,/);
  assert.match(main, /camelRun: \{[^}]*\.\.\.product\.camelRun/);
  assert.deepEqual(envReads(main).filter(name => ENV_NAMES[name].class === "product"), []);
});

function checkCopiedSettings(profile: ReturnType<typeof workerProfile>) {
  for (const name of Object.keys(profile.env)) {
    const setting = ENV_NAMES[name];
    assert.ok(setting?.class === "product" && !setting.secret || setting?.class === "process" && setting.copy, name);
  }
  for (const name of profile.secrets) {
    const setting = ENV_NAMES[name];
    assert.ok(setting?.class === "product" && setting.secret, name);
    assert.ok(!Object.hasOwn(profile.env, name));
  }
}

const fixture = {
  worker: "camel-bots-worker vars in this checkout at HEAD 000000000001", readAt: "2026-11-28",
  wrangler: '{"vars": {}}', syncSecrets: 'const allowedSecretNames = ["SESSION_SECRET"];',
};

test("the checkout's Worker vars and secret names are classified", () => {
  checkCopiedSettings(workerProfile({
    ...fixture, wrangler: readFileSync(join(workerDir, "wrangler.jsonc"), "utf8"),
    syncSecrets: readFileSync(join(workerDir, "scripts/sync-secrets.sh"), "utf8"),
  }));
});

test("copy product and process vars from JSONC and only product names from the three secret declarations", () => {
  const url = 'https://example.test/a/\\"//b/*c*/,},]';
  const wrangler = `{
    "routes": ["first", /* ignore */ ],
    // Worker vars
    "vars": {
      "PAGES_IMAGE_HOST": ${JSON.stringify(url)},
      "CF_WORKERD_URL": "https://example.test",
      "OBJECT_STORE_BUCKET": "blobs",
      "BUILDER_PROMPT": "lean", // trailing comma
    },
  }`;
  const syncSecrets = `
    const allowedSecretNames = ["TWITCH_CLIENT_SECRET", "SESSION_SECRET", /* "UNUSED" */];
    const out = { ERLC_API_KEY: get("key"), "DATABASE_URL": get("OTHER_NAME") };
    if (present) out.ROBLOX_CLIENT_ID = value;
    out.TWITCH_CLIENT_SECRET = value;
    // out.COMMENTED = value;
  `;
  const profile = workerProfile({ ...fixture, wrangler, syncSecrets });
  assert.deepEqual(profile, { worker: fixture.worker, readAt: fixture.readAt,
    env: { BUILDER_PROMPT: "lean", PAGES_IMAGE_HOST: url }, secrets: ["ERLC_API_KEY", "ROBLOX_CLIENT_ID", "TWITCH_CLIENT_SECRET"] });
  assert.deepEqual(Object.keys(profile.env), ["BUILDER_PROMPT", "PAGES_IMAGE_HOST"]);
});

test("unknown Worker vars and secret names require classification", () => {
  const unknown = (names: string) => (error: unknown) => error instanceof ClassificationError &&
    error.message === `Classify ${names} in scripts/builder-eval-profile.ts so the eval keeps running what production runs.`;
  const wrangler = '{"vars": {"UNKNOWN_VAR": "setting"}}';
  assert.throws(() => workerProfile({ ...fixture, wrangler }), unknown("UNKNOWN_VAR"));
  for (const syncSecrets of ['const allowedSecretNames = ["NEW_SECRET"];', 'const out = { NEW_SECRET: value };', 'out.NEW_SECRET = value;']) {
    assert.throws(() => workerProfile({ ...fixture, syncSecrets }), unknown("NEW_SECRET"));
    assert.throws(() => workerProfile({ ...fixture, wrangler, syncSecrets }), unknown("NEW_SECRET, UNKNOWN_VAR"));
  }
});

test("product secrets belong in the sync script and product values belong in Worker vars", async () => {
  const read = async () => workerProfile({ ...fixture, wrangler: '{"vars": {"ERLC_API_KEY": "fixture"}}' });
  await assert.rejects(productionProfile({ mode: "live" }, read), (error: unknown) =>
    error instanceof ClassificationError && error.message === "ERLC_API_KEY must be a Worker secret, not a var in cloudflare-worker/wrangler.jsonc.");
  assert.throws(() => workerProfile({ ...fixture, syncSecrets: "out.BUILDER_PROMPT = value;" }), (error: unknown) =>
    error instanceof ClassificationError && error.message === "The eval can't read the Worker secret BUILDER_PROMPT. Make it a var in cloudflare-worker/wrangler.jsonc.");
});

test("reject unreadable vars and missing secret declarations", () => {
  for (const vars of [null, undefined, [], "string"]) {
    assert.throws(() => workerProfile({ ...fixture, wrangler: JSON.stringify({ vars }) }), /vars must be an object/);
  }
  assert.throws(() => workerProfile({ ...fixture, wrangler: '{"vars": {"PAGES_ENABLED": true}}' }), /PAGES_ENABLED must be a string/);
  assert.throws(() => workerProfile({ ...fixture, syncSecrets: "const out = {};" }), /No secret names found/);
});

test("the recorded product settings build the production models, budgets and flags", async () => {
  const profile = await recorded();
  checkCopiedSettings(profile);
  const standIns = Object.fromEntries(profile.secrets.map(name => [name, "eval-test-placeholder"]));
  const options = productOptionsFromEnv({ ...profile.env, ...standIns });
  assert.equal(options.camelRun.builderV2Model, profile.env.BUILDER_V2_MODEL);
  assert.equal(options.camelRun.managerV2Model, profile.env.MANAGER_V2_MODEL);
  assert.equal(options.camelRun.botModel, profile.env.BOT_MODEL);
  assert.equal(options.camelRun.botModelFallback, profile.env.BOT_MODEL_FALLBACK);
  assert.equal(options.camelRun.dailyUsd, FREE_TIER.botDailyUsd);
  assert.equal(options.camelRun.builderLimits.dailyUsd, FREE_TIER.builderDailyUsd);
  assert.equal(options.camelRun.builderPrompt, "lean");
  assert.equal(options.gptCostMultiplier, Number(profile.env.GPT_CREDIT_MULTIPLIER));
  assert.ok(options.voice);
  assert.equal(!!options.paid, !!profile.env.CREDIT_SKUS);
});

test("the eval forces healing off, copies page settings and enables integrations by secret presence", async () => {
  const profile = await recorded();
  const env = { ...profile.env, PAGES_ENABLED: "false", PAGES_IMAGE_HOST: "images.example" };
  const result = evalProductOptions({ ...profile, env });
  assert.deepEqual(result.forced, { HEAL_MODE: "off" });
  assert.equal(result.env.HEAL_MODE, "off");
  assert.equal(result.options.heal.mode, "off");
  assert.deepEqual(result.processEnv, { PAGES_ENABLED: "false", PAGES_IMAGE_HOST: "images.example" });
  assert.equal(result.options.twitchOff, undefined);
  assert.ok(result.options.twitch && result.options.voice && result.options.erlc && result.options.roblox);
  for (const name of profile.secrets) assert.equal(result.env[name], "<stand-in>");
  for (const name of ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET", "TWITCH_EVENTSUB_SECRET", "ERLC_API_KEY", "ROBLOX_CLIENT_ID", "ROBLOX_CLIENT_SECRET"]) {
    const { options } = evalProductOptions({ ...profile, secrets: profile.secrets.filter(s => s !== name) });
    assert.equal(!!options.twitch, !name.startsWith("TWITCH_"));
    assert.equal(!!options.erlc, name !== "ERLC_API_KEY");
    assert.equal(!!options.roblox, !name.startsWith("ROBLOX_"));
  }
  const noSecrets = { ...profile, secrets: [] };
  assert.throws(() => evalProductOptions(noSecrets), { message: `Set CAMELRUN_WEBHOOK_SECRET (see the README's "Run locally")` });
  const { options } = evalProductOptions(noSecrets, { VOICE: "off" });
  assert.equal(options.voice, undefined);
  assert.equal(options.twitchOff, "unset");
});

test("setting the Discord SKUs enables paid credits, including on a snapshot awaiting a live recording", async () => {
  const ids = { pack500: "10000000000000001", pack1000: "10000000000000002", pack2500: "10000000000000003", plan: "10000000000000004" };
  const skus = Object.entries(ids).map(([name, id]) => `${name}:${id}`).join(",");
  assert.deepEqual(evalProductOptions(await recorded(), { CREDIT_SKUS: skus }).options.paid?.skus.sku, ids);
  assert.equal(productOptionsFromEnv({}).paid, undefined);
});

test("the eval clears inherited infrastructure before installing process settings", async () => {
  const profile = await recorded();
  const shell = { PAGES_PICTURE_BUCKET: "shell", WORKERD_URL: "shell", WORKERD_AUTH_TOKEN: "shell",
    PAGES_ENABLED: "shell", PAGES_IMAGE_HOST: "shell", PREVIEW_EVAL_ROLES: "1", WORKERD_BIN: "local-workerd" };
  applyEvalProcessEnv({ ...profile, env: { PAGES_ENABLED: "false" } }, shell);
  assert.deepEqual(shell, { PAGES_ENABLED: "false", PREVIEW_EVAL_ROLES: "1", WORKERD_BIN: "local-workerd" });
});

test("variant overrides win over production and forced settings and only accept product names", async () => {
  const profile = await recorded();
  const overrides = variantOverrides({
    MODEL: "builder-test", MANAGER_MODEL: "manager-test", BUILDER_PROMPT: "lean", BUILDER_WEB: "off",
    BUILDER_TEMPLATES: "off", BOT_MODEL: "bot-test",
    EVAL_ENV: JSON.stringify({ HEAL_MODE: "shadow", CREATORS: "off", MODERATION_BREAKER_MEMBERS: "7" }),
  });
  const { options, env } = evalProductOptions(profile, overrides);
  assert.equal(options.camelRun.builderV2Model, "builder-test");
  assert.equal(options.camelRun.managerV2Model, "manager-test");
  assert.equal(options.camelRun.botModel, "bot-test");
  assert.equal(options.camelRun.builderPrompt, "lean");
  assert.equal(options.camelRun.builderWeb, false);
  assert.equal(options.camelRun.builderTemplates, false);
  assert.equal(options.heal.mode, "shadow");
  assert.equal(options.creators.mode, "off");
  assert.equal(options.moderationBreaker.max.members, 7);
  assert.equal(env.HEAL_MODE, "shadow");
  for (const name of ["DATABASE_URL", "PAGES_ENABLED", "OPS_TOKEN", "UNKNOWN", "WORKERD_EXEC_BOTS", "__proto__"]) {
    const values = { [name]: "example" };
    assert.throws(() => variantOverrides({ EVAL_ENV: JSON.stringify(values) }), /not a product setting/);
    assert.throws(() => evalProductOptions(profile, values), /not a product setting/);
  }
  for (const invalid of ["{", "null", "[]", '{"CREATORS":true}']) {
    assert.throws(() => variantOverrides({ EVAL_ENV: invalid }), /EVAL_ENV|CREATORS/);
  }
  for (const [name, setting] of Object.entries(ENV_NAMES)) {
    if (setting.class === "product" && setting.secret) {
      const values = { [name]: "private-test-value" };
      const error = { message: `${name} is a secret and cannot be overridden.` };
      assert.throws(() => variantOverrides({ EVAL_ENV: JSON.stringify(values) }), error);
      assert.throws(() => evalProductOptions(profile, values), error);
    }
  }
});

test("thinking variants are rejected on v2", async () => {
  const profile = await recorded();
  const error = /would change nothing a v2 builder or manager runs.*no thinking or reasoning field.*every Azure model at low effort/;
  assert.throws(() => variantOverrides({ MANAGER_THINKING: "high" }), error);
  assert.throws(() => variantOverrides({ BUILDER_THINKING: "low" }), error);
  assert.throws(() => variantOverrides({ EVAL_ENV: '{"BUILDER_THINKING":"high"}' }), error);
  assert.throws(() => evalProductOptions(profile, { BUILDER_THINKING: "low" }), error);
});

test("compare live values, absences and secret presence with the recorded profile", async () => {
  const profile = await recorded();
  const { BOT_MODEL, ...rest } = profile.env;
  const env = { ...rest, BUILDER_V2_MODEL: "changed", PAGES_ENABLED: profile.env.PAGES_ENABLED === "false" ? "true" : "false" };
  const readLive = async () => ({ worker: "camel-bots-worker vars at origin/main 000000000099", readAt: "2026-11-24", env, secrets: profile.secrets.filter(name => name !== "ERLC_API_KEY") });
  const allow = await productionProfile({ mode: "live", allowDrift: true }, readLive);
  assert.deepEqual(allow.drift, [
    { name: "BOT_MODEL", recorded: BOT_MODEL, live: null },
    { name: "BUILDER_V2_MODEL", recorded: profile.env.BUILDER_V2_MODEL, live: "changed" },
    { name: "ERLC_API_KEY", recorded: "<set>", live: null },
    { name: "PAGES_ENABLED", recorded: profile.env.PAGES_ENABLED ?? null, live: env.PAGES_ENABLED },
  ]);
  assert.equal(allow.source, "live");
  assert.equal(allow.env.BUILDER_V2_MODEL, "changed");
  await assert.rejects(productionProfile({ mode: "live", allowDrift: false }, readLive), (error: Error) => {
    for (const d of allow.drift) assert.ok(error.message.includes(`${d.name}: recorded=${JSON.stringify(d.recorded)} live=${JSON.stringify(d.live)}`));
    return error.message.endsWith('Worker settings changed: run "node --experimental-strip-types scripts/builder-eval-profile.ts record" and commit scripts/builder-eval-production.json (or ALLOW_DRIFT=1 to run with these settings).');
  });
  const same = await productionProfile({ mode: "live" }, async () => ({ ...profile, secrets: [...profile.secrets].reverse(), worker: "camel-bots-worker vars at origin/main 000000000004" }));
  assert.equal(same.source, "live");
  assert.deepEqual(same.drift, []);
});

test("PROFILE selects the source unless options.mode overrides it", async () => {
  const saved = process.env.PROFILE;
  const snapshot = await recorded();
  try {
    delete process.env.PROFILE;
    const read = async (source: string) => ({ ...snapshot, worker: source });
    assert.equal((await productionProfile({}, read)).worker, "live");
    process.env.PROFILE = "checkout";
    const checkout = await productionProfile({}, read);
    assert.equal(checkout.source, "checkout");
    assert.equal(checkout.worker, "checkout");
    process.env.PROFILE = "bogus";
    await assert.rejects(productionProfile({}, read), { message: 'PROFILE must be "live", "checkout" or "recorded", not "bogus".' });
    assert.equal((await recorded()).source, "recorded");
  } finally {
    if (saved === undefined) delete process.env.PROFILE;
    else process.env.PROFILE = saved;
  }
});

test("a failed live read explains how to select the dated snapshot", async () => {
  const snapshot = await recorded();
  await assert.rejects(productionProfile({ mode: "live" }, async () => { throw new Error("git fetch origin main failed."); }), {
    message: `Could not read production's Worker settings. git fetch origin main failed.\nPROFILE=checkout reads this checkout's cloudflare-worker/wrangler.jsonc. PROFILE=recorded runs on the snapshot (${snapshot.worker}, ${snapshot.readAt}).`,
  });
});

test("the profile rejects infrastructure and inline secret values before formatting drift", async () => {
  const profile = await recorded();
  for (const name of ["WORKERD_URL", "PAGES_PICTURE_BUCKET", "ERLC_API_KEY"]) {
    const readLive = async () => ({ ...profile, env: { ...profile.env, [name]: "fixture" } });
    await assert.rejects(productionProfile({ mode: "live", allowDrift: true }, readLive), {
      message: `Production profile must not contain a value for ${name}.`,
    });
  }
});

test("production validations keep their messages and order", () => {
  assert.throws(() => productOptionsFromEnv({ VOICE: "bad", CREATORS: "bad" }), { message: 'VOICE is "on", "off" or unset, not "bad"' });
  assert.throws(() => productOptionsFromEnv({ VOICE: "on", CREATORS: "bad" }), { message: `Set CAMELRUN_WEBHOOK_SECRET (see the README's "Run locally")` });
  assert.throws(() => productOptionsFromEnv({ CREATORS: "bad", REFERRALS: "bad" }), { message: 'CREATORS must be "off", "team" or "on"' });
  assert.throws(() => productOptionsFromEnv({ REFERRALS: "bad" }), { message: 'REFERRALS must be "off", "team" or "on"' });
  assert.throws(() => productOptionsFromEnv({ GPT_CREDIT_MULTIPLIER: "0" }), /GPT_CREDIT_MULTIPLIER/);
  assert.throws(() => productOptionsFromEnv({ VOICE_ELEVENLABS: "maybe" }), /VOICE_ELEVENLABS/);
  assert.equal(productOptionsFromEnv({ VOICE: "on", CAMELRUN_WEBHOOK_SECRET: "whsec_x" }).voice?.elevenlabsEnabled, undefined);
  assert.equal(productOptionsFromEnv({ VOICE: "on", CAMELRUN_WEBHOOK_SECRET: "whsec_x", VOICE_ELEVENLABS: "on" }).voice?.elevenlabsEnabled, true);
  assert.equal(productOptionsFromEnv({ VOICE: "on", CAMELRUN_WEBHOOK_SECRET: "whsec_x", VOICE_ELEVENLABS: "true" }).voice?.elevenlabsEnabled, true);
  assert.equal(productOptionsFromEnv({ VOICE: "on", CAMELRUN_WEBHOOK_SECRET: "whsec_x", VOICE_ELEVENLABS: "off" }).voice?.elevenlabsEnabled, undefined);
});
