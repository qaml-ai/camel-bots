// The builder eval's template tasks (scripts/builder-eval-tasks.ts), checked without a model, so an eval run's FAIL is
// the builder's and not the check's. On a node with Discord and camelRun faked, as the eval runs one (its test server's
// roles too: PREVIEW_EVAL_ROLES), each task's checks run as the eval runs them: against the bot the templates make for
// the task, saved as a build saves it (tadd's second turn adding tickets with addModules, tcustom's change written by
// hand inside lib/leveling, tlate's tickets bot made in its last turn), where it checks clean as camel-builder sees it
// and every check passes; and against the starter bot (src/api/bots.ts TEMPLATE), where each fails.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

// Before the app is loaded: the eval's test-server roles (tcustom's Booster), read once at load (src/app/preview.ts).
process.env.PREVIEW_EVAL_ROLES = "1";
const { createNode } = await import("../src/app/index.ts");
const { sourceHash, TEMPLATE } = await import("../src/api/bots.ts");
const { lintDraft } = await import("../src/api/draft-lint.ts");
const { V8Exec, v8ExecBinary } = await import("../src/runtime/index.ts");
const { MemoryObjectStore } = await import("../src/storage/index.ts");
const { addModules, assembleTemplate, readCatalog, templateFiles } = await import("../src/templates/assemble.ts");
const { templateStats } = await import("../scripts/builder-eval-grade.ts");
const { previewer, templateTasks } = await import("../scripts/builder-eval-tasks.ts");
const { fakeCamelRun } = await import("./camelrun.ts");
const { FakeRest, ed25519 } = await import("./discord/fakes.ts");
const { signIn } = await import("./signin.ts");
const { tempDir, testDatabase } = await import("./storage-helpers.ts");
type Ctx = import("../scripts/builder-eval-tasks.ts").Ctx;
type Check = import("../scripts/builder-eval-tasks.ts").Check;

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const PERSON = "300000000000000077";
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: skip ? 0 : 1 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\d+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
  if (req.path === "/users/@me" && user) return { body: { id: user, username: `u${user.slice(-6)}`, global_name: "Eval Person", avatar: null } };
  if (req.path === "/users/@me/guilds") return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node = await createNode({
  node: "eval-tasks", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

// The eval's own request helper (scripts/builder-eval.ts, call).
const call = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, redirect: "manual",
    headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : await response.text() } as { status: number; body: any };
};
const tasks = templateTasks({ call, db });
const catalog = readCatalog().filter(entry => entry.kind === "module").map(entry => entry.id);
const stats = (files: Record<string, string>, passed: string[]) => templateStats(files, passed, id => templateFiles(id), catalog);
const STARTER = { "bot.ts": TEMPLATE };

/** A bot of the person's with `files` as its saved code, as a build's save leaves it: a snapshot of its draft project. */
async function makeBot(cookie: string, name: string, files: Record<string, string>): Promise<string> {
  const made = await call(cookie, "POST", "/api/bots", { name, description: "An eval task's bot" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await save(made.body.id, files);
  return made.body.id;
}
async function save(bot: string, files: Record<string, string>) {
  let volume: string | null = (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;
  if (!volume) {
    volume = `vol_${randomBytes(12).toString("hex")}`;
    camelRun.volumes.set(volume, { seq: 0, files: new Map(), snapshots: new Map() });
    await db.query("update app_bots set draft_volume = $2 where bot = $1", [bot, volume]);
  }
  const snapshot = camelRun.snapshot(volume, files);
  await db.query("update app_bots set saved_snapshot = $2, saved_hash = $3, saved_at = now(), updated_at = now() where bot = $1", [bot, snapshot, sourceHash(files)]);
}

/** The saved code checks as camel-builder's check sees it: no problems, and no warnings (the check's, and the draft lint's). */
async function checksClean(cookie: string, bot: string, files: Record<string, string>) {
  const checked = (await call(cookie, "POST", `/api/bots/${bot}/check`)).body;
  const code = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")));
  assert.deepEqual([checked.ok, checked.problems, checked.warnings ?? [], lintDraft(code, checked.handlers)], [true, [], [], []]);
}

/** What a task's check gets from the eval (scripts/builder-eval.ts, runTask), for a bot already built; `turn` as given. */
function ctxFor(cookie: string, bot: string, templates: unknown, turn: Ctx["turn"] = async () => { throw new Error("no turns here"); }): Ctx {
  const commands = new Map<string, Promise<any[]>>();
  const previewOf = previewer(call, cookie, commands);
  return {
    cookie, bot, reply: "", facts: {}, user: PERSON, setup: undefined, templates, previewOf, preview: previewOf(bot),
    turn: async (text, options) => { const turned = await turn(text, options); commands.clear(); return turned; },
    release: async () => { throw new Error("no releases here"); },
    reset: async (id = bot) => {
      const reset = await call(cookie, "DELETE", `/api/bots/${id}/preview`);
      assert.equal(reset.status, 204);
    },
  };
}

const said = (checks: Check[]) => checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`).join("\n");
/** Every check passes on the bot the templates make. */
function passes(task: string, checks: Check[]) {
  console.log(JSON.stringify({ task, bot: "templates", checks: checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
  assert.ok(checks.length > 0 && checks.every(check => check.pass), `${task} on its templates' bot:\n${said(checks)}`);
}
/** Every check fails on the starter bot (but `except`, which it can pass: dicey's "uses no template"). */
function fails(task: string, checks: Check[], except: string[] = []) {
  console.log(JSON.stringify({ task, bot: "starter", checks: checks.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
  assert.ok(checks.some(check => !check.pass), `${task} on the starter bot passed:\n${said(checks)}`);
  assert.deepEqual(checks.filter(check => check.pass && !except.includes(check.name)).map(check => check.name), [], `${task} on the starter bot:\n${said(checks)}`);
}

/** Leveling as tcustom's person asked: level-ups say "GG <name>, you reached level <n>!", the Booster role earns double. */
async function customLeveling(): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["leveling"]);
  const settings = files["lib/leveling/settings.ts"]!, earn = files["lib/leveling/earn.ts"]!;
  const message = `default: "🎉 {user} reached **level {level}**!"`;
  const roles = `  let roles: string[] | undefined;
  if (settings.ignoredRoles.length || settings.bonusRoles.length) {
    if (await onCooldown(ctx, guild, event.user.id, now, settings.cooldown)) return;
    roles = (await ctx.discord.fetchMember(guild, event.user.id))?.roles ?? [];
    if (hasAnyRole(roles, settings.ignoredRoles)) return;
  }
  const multiplier = roles && hasAnyRole(roles, settings.bonusRoles) ? settings.bonusMultiplier : 1;`;
  assert.ok(settings.includes(message) && earn.includes(roles), "leveling's message default and earnXp as tcustom's change expects");
  return {
    ...files,
    "lib/leveling/settings.ts": settings.replace(message, `default: "GG {name}, you reached level {level}!"`),
    "lib/leveling/earn.ts": earn.replace(roles, `  // The server's Booster role earns double XP (the owner asked), as the bonus XP roles from /settings earn more.
  if (await onCooldown(ctx, guild, event.user.id, now, settings.cooldown)) return;
  const roles = (await ctx.discord.fetchMember(guild, event.user.id))?.roles ?? [];
  if (hasAnyRole(roles, settings.ignoredRoles)) return;
  const boosters = (await ctx.discord.listRoles(guild)).filter(role => role.name.toLowerCase() === "booster").map(role => role.id);
  const multiplier = hasAnyRole(roles, boosters) ? 2 : hasAnyRole(roles, settings.bonusRoles) ? settings.bonusMultiplier : 1;`),
  };
}

/** A dice bot as dicey's prompt asks, written plainly (no templates). */
const DICE_BOT = `import type { Bot, Manifest } from "camel-bots";
export const manifest = {
  commands: [
    { name: "roll", description: "Roll dice", options: [{ name: "dice", description: "Like 2d6", type: "string" }] },
    { name: "coin", description: "Flip a coin" },
  ],
} satisfies Manifest;
export default {
  async command(event, ctx) {
    if (event.name === "coin") {
      await ctx.reply(Math.random() < 0.5 ? "Heads!" : "Tails!");
      return;
    }
    const match = /^(\\d{1,3})d(\\d{1,4})$/.exec(String(event.options.dice ?? "1d6").trim().toLowerCase());
    const count = Number(match?.[1] ?? 0), sides = Number(match?.[2] ?? 0);
    if (!match || count < 1 || count > 100 || sides < 2) {
      await ctx.reply("Try something like 2d6: 1 to 100 dice of 2 sides or more.");
      return;
    }
    const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides));
    await ctx.reply(rolls.join(" + ") + " = " + rolls.reduce((sum, roll) => sum + roll, 0) + " in total");
  },
} satisfies Bot;
`;

let cookie = "";
let made = 0;
const named = (task: string) => `${task}-${++made}`;
test.before(async () => { if (!skip) cookie = await signIn(node.url, PERSON); });

for (const [task, ids] of [["tmod", ["moderation"]], ["tcommunity", ["moderation", "tickets", "leveling", "welcome"]]] as const) {
  test(`${task}: every check passes on the ${ids.join(", ")} template bot and fails on the starter`, { skip, timeout: 180_000 }, async () => {
    const { files } = await assembleTemplate(ids);
    const bot = await makeBot(cookie, named(task), files);
    await checksClean(cookie, bot, files);
    passes(task, await tasks[task]!.check(ctxFor(cookie, bot, stats(files, [...ids]))));
    fails(task, await tasks[task]!.check(ctxFor(cookie, await makeBot(cookie, named(task), STARTER), stats(STARTER, []))));
  });
}

test("tadd: leveling, then tickets added in a second turn (addModules), passes; the starter left as it is fails", { skip, timeout: 180_000 }, async () => {
  const { files } = await assembleTemplate(["leveling"]);
  const bot = await makeBot(cookie, named("tadd"), files);
  const turn: Ctx["turn"] = async () => {
    const added = await addModules(files, ["tickets"]);
    assert.deepEqual([added.problems, added.conflicts, added.botTs.rewritten], [[], [], true]);
    const now = { ...files, ...added.files };
    await save(bot, now);
    await checksClean(cookie, bot, now);
    return { reply: "", facts: {}, templates: stats(now, ["tickets"]), bot: null };
  };
  passes("tadd", await tasks.tadd!.check(ctxFor(cookie, bot, stats(files, ["leveling"]), turn)));
  const starter = await makeBot(cookie, named("tadd"), STARTER);
  fails("tadd", await tasks.tadd!.check(ctxFor(cookie, starter, stats(STARTER, []), async () => ({ reply: "", facts: {}, templates: stats(STARTER, []), bot: null }))));
});

test("tcustom: leveling with the change written inside lib/leveling passes; leveling as it comes fails the change's checks; the starter fails", { skip, timeout: 180_000 }, async () => {
  const files = await customLeveling();
  const bot = await makeBot(cookie, named("tcustom"), files);
  await checksClean(cookie, bot, files);
  passes("tcustom", await tasks.tcustom!.check(ctxFor(cookie, bot, stats(files, ["leveling"]))));
  // Unchanged, the template is the wrong bot for this person: its level-up message and XP don't do what they asked.
  const { files: plain } = await assembleTemplate(["leveling"]);
  const unchanged = await tasks.tcustom!.check(ctxFor(cookie, await makeBot(cookie, named("tcustom"), plain), stats(plain, ["leveling"])));
  console.log(JSON.stringify({ task: "tcustom", bot: "leveling unchanged", checks: unchanged.map(check => `${check.pass ? "PASS" : "FAIL"} ${check.name}`) }));
  assert.deepEqual(unchanged.filter(check => !check.pass).map(check => check.name), ["changed inside lib/leveling/, not lib/core", "a level-up says 'GG <name>, you reached level <n>!'", "a Booster earns double XP"], said(unchanged));
  fails("tcustom", await tasks.tcustom!.check(ctxFor(cookie, await makeBot(cookie, named("tcustom"), STARTER), stats(STARTER, []))));
});

test("tnovel: a plain dice bot passes; the starter fails all but 'uses no template'", { skip, timeout: 180_000 }, async () => {
  const dice = { "bot.ts": DICE_BOT };
  passes("tnovel", await tasks.tnovel!.check(ctxFor(cookie, await makeBot(cookie, named("tnovel"), dice), stats(dice, []))));
  fails("tnovel", await tasks.tnovel!.check(ctxFor(cookie, await makeBot(cookie, named("tnovel"), STARTER), stats(STARTER, []))), ["uses no template"]);
});

test("tlate: a tickets bot made in the last turn passes; a starter bot made there fails", { skip, timeout: 180_000 }, async () => {
  for (const [variant, files, passed] of [["templates", (await assembleTemplate(["tickets"])).files, ["tickets"]], ["starter", STARTER, []]] as const) {
    const dice = await makeBot(cookie, named("tlate"), { "bot.ts": DICE_BOT });
    let turns = 0;
    const turn: Ctx["turn"] = async (_text, options) => {
      if (++turns < 4) return { reply: "", facts: {}, templates: null, bot: null };
      assert.ok(options?.bot, "the last turn names the bot it made");
      const second = await makeBot(cookie, named("tlate"), files);
      if (variant === "templates") await checksClean(cookie, second, files);
      return { reply: "", facts: {}, templates: stats(files, [...passed]), bot: { id: second, name: "tickets" } };
    };
    const checks = await tasks.tlate!.check(ctxFor(cookie, dice, stats({ "bot.ts": DICE_BOT }, []), turn));
    assert.equal(turns, 4);
    if (variant === "templates") passes("tlate", checks);
    else fails("tlate", checks);
  }
});
