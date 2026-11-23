import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ENV_NAMES, applyEvalProcessEnv, evalProductOptions, productionProfile, variantOverrides } from "../scripts/builder-eval-profile.ts";
import { productOptionsFromEnv } from "../src/app/product-env.ts";
import { FREE_TIER } from "../src/shared/free-tier.ts";

const src = fileURLToPath(new URL("../src/", import.meta.url));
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

test("classify every env name the node and its helpers read", () => {
  for (const path of readdirSync(src, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith(".ts"))) {
    const names = envReads(readFileSync(join(src, path), "utf8"));
    for (const name of names) {
      assert.ok(Object.hasOwn(ENV_NAMES, name), `${path} reads ${name}: classify it in scripts/builder-eval-profile.ts so the eval keeps running what production runs.`);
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

test("the recorded product settings build the production models, budgets and flags", async () => {
  const profile = await recorded();
  for (const name of Object.keys(profile.env)) {
    const setting = ENV_NAMES[name];
    assert.ok(setting?.class === "product" && !setting.secret || setting?.class === "process" && setting.copy, name);
  }
  for (const name of profile.secrets) {
    const setting = ENV_NAMES[name];
    assert.ok(setting?.class === "product" && setting.secret, name);
    assert.ok(!Object.hasOwn(profile.env, name));
  }
  const standIns = Object.fromEntries(profile.secrets.map(name => [name, "eval-test-placeholder"]));
  const options = productOptionsFromEnv({ ...profile.env, ...standIns });
  assert.equal(options.builderV2New, true);
  assert.equal(options.nativeBotAiText, true);
  assert.equal(options.nativeBotAgents, true);
  assert.equal(options.camelRun.builderV2Model, profile.env.BUILDER_V2_MODEL);
  assert.equal(options.camelRun.managerV2Model, profile.env.MANAGER_V2_MODEL);
  assert.equal(options.camelRun.botModel, profile.env.BOT_MODEL);
  assert.equal(options.camelRun.botModelFallback, profile.env.BOT_MODEL_FALLBACK);
  assert.equal(options.camelRun.builderThinking, "high");
  assert.equal(options.camelRun.dailyUsd, FREE_TIER.botDailyUsd);
  assert.equal(options.camelRun.builderLimits.dailyUsd, FREE_TIER.builderDailyUsd);
  assert.equal(options.localCredits, true);
  assert.equal(options.gptCostMultiplier, 0.2);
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
    BUILDER_TEMPLATES: "off", BOT_MODEL: "bot-test", BUILDER_MODEL: "v1-test",
    EVAL_ENV: JSON.stringify({ HEAL_MODE: "shadow", CREATORS: "off", MODERATION_BREAKER_MEMBERS: "7" }),
  });
  const { options, env } = evalProductOptions(profile, overrides);
  assert.equal(options.camelRun.builderV2Model, "builder-test");
  assert.equal(options.camelRun.managerV2Model, "manager-test");
  assert.equal(options.camelRun.botModel, "bot-test");
  assert.equal(options.camelRun.builderModel, "v1-test");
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

test("thinking variants must change a path that uses thinking", async () => {
  const profile = await recorded();
  const error = /would change nothing a v2 builder or manager runs.*no thinking or reasoning field.*every Azure model at low effort/;
  assert.throws(() => variantOverrides({ MANAGER_THINKING: "high" }), error);
  assert.throws(() => variantOverrides({ BUILDER_THINKING: "low" }), error);
  assert.throws(() => variantOverrides({ EVAL_ENV: '{"BUILDER_THINKING":"high"}' }), error);
  assert.throws(() => evalProductOptions(profile, { BUILDER_THINKING: "low" }), error);
  const v1 = variantOverrides({ BUILDER_THINKING: "low", EVAL_ENV: '{"BUILDER_V2_NEW":"off"}' });
  assert.equal(evalProductOptions(profile, v1).options.camelRun.builderThinking, "low");
  assert.deepEqual(variantOverrides({ BUILDER_THINKING: "low" }, { env: {} }), { BUILDER_THINKING: "low" });
  const { BUILDER_V2_NEW, ...liveEnv } = profile.env;
  const live = await productionProfile({ mode: "live", allowDrift: true }, async () => ({ ...profile, env: liveEnv }));
  assert.equal(evalProductOptions(live, variantOverrides({ BUILDER_THINKING: "low" })).options.camelRun.builderThinking, "low");
});

test("compare live values, absences and secret presence with the recorded profile", async () => {
  const profile = await recorded();
  const { BOT_MODEL, ...rest } = profile.env;
  const env = { ...rest, BUILDER_V2_MODEL: "changed", PAGES_ENABLED: profile.env.PAGES_ENABLED === "false" ? "true" : "false" };
  const readLive = async () => ({ taskDefinition: "camel-bots:999", readAt: "2026-11-24", env, secrets: profile.secrets.filter(name => name !== "ERLC_API_KEY") });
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
    return error.message.endsWith('Production changed: run "node --experimental-strip-types scripts/builder-eval-profile.ts record" and commit scripts/builder-eval-production.json (or ALLOW_DRIFT=1 to run on production\'s live values).');
  });
  const same = await productionProfile({ mode: "live" }, async () => ({ ...profile, secrets: [...profile.secrets].reverse(), taskDefinition: "camel-bots:804" }));
  assert.equal(same.source, "live");
  assert.deepEqual(same.drift, []);
});

test("a failed live read explains how to select the dated snapshot", async () => {
  const snapshot = await recorded();
  await assert.rejects(productionProfile({ mode: "live" }, async () => { throw new Error("ECS unavailable"); }), {
    message: `Could not read production. ECS unavailable\nPROFILE=recorded runs on the snapshot ${snapshot.taskDefinition} from ${snapshot.readAt}.`,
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
  assert.throws(() => productOptionsFromEnv({ LOCAL_END_USER_CREDITS: "0", GPT_CREDIT_MULTIPLIER: "0" }), /GPT_CREDIT_MULTIPLIER/);
});
