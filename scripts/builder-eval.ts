// camel-builder eval (docs/operations/builder-eval.md): one node per variant on a local Postgres schema, reachable by
// camelRun through a public tunnel, Discord faked. For each task a fresh fake user asks their camel-builder for a bot;
// then the person-side preview (the saved code) is checked strictly. Optionally follow-up "simple" turns (FOLLOWUPS=1).
//
//   CAMELRUN_API_KEY=… PUBLIC_URL=https://<tunnel> PORT=<port> MODEL=anthropic/claude-sonnet-5-5 TASKS=dicey,greeter \
//     OUT=results.json [BUILDER_THINKING=high] [BUILDER_PROMPT=lean|full] [BUILDER_DELEGATE=multi|always] \
//     [BUILDER_TEMPLATES=on|off] [BUILDER_DAILY_USD=4] [PARALLEL=3] [TASK_TIMEOUT_MS=1200000] [FOLLOWUPS=1 [FOLLOWUP_MODEL=…]] [KEEP=1] \
//     node --experimental-strip-types scripts/builder-eval.ts
//
// It runs on one camelRun tenant only (EVAL_TENANT, default miguel), never production's: CAMELRUN_API_KEY is that
// tenant's key (scripts/eval-session.sh puts it in a 0600 file). Each run deletes the agents it made unless KEEP=1.
//
// BUILDER_DELEGATE (PR #189's src/api/builder.ts, where it exists): `multi` (the default) or `always`, where camel-builder
// hands each bot's code to its worker and its turn ends at once. A turn is then followed on until every task it handed
// (builder_worker_tasks) ended and camel-builder's turn for each notification ended too, before the bot is checked:
// `seconds` is all of it, `firstReplySeconds` camel-builder's first answer, `workers` what each task took and cost.
// Each check's warnings are kept (`checkWarnings`): the draft lint adds its own there.
// The greeter task needs the preview's test server to have red, blue and green roles, tcustom a Booster role: this
// script sets PREVIEW_EVAL_ROLES=1 (src/app/preview.ts) before it loads the app.
//
// BUILDER_PROMPT (PR #191's src/api/guides.ts, where it exists): `full` (the default) or `lean`. Each build records `reads`: how many times it
// called read_guide (and which topics) and read_sdk_reference, to see whether the model reads guides when it should.
//
// BUILDER_TEMPLATES (where builder.ts has builderTemplates): `on` (the default) or `off`, for the template tasks' A/B
// (tmod, tcommunity, tadd, tcustom, tnovel, tlate). Each build records `stats.templates`: the ids it passed, what it
// changed in the templates after, whether bot.ts still composes them, and whether it edited lib/core.
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

// Before the app is loaded: PREVIEW_ROLES is read once, at load.
process.env.PREVIEW_EVAL_ROLES = "1";
const { createNode } = await import("../src/app/index.ts");
const { migrate } = await import("../src/db.ts");
const { V8Exec } = await import("../src/runtime/index.ts");
const { MemoryObjectStore } = await import("../src/storage/index.ts");
const { LocalTokenVault } = await import("../src/discord/index.ts");
const { FakeApps, FakeRest, ed25519 } = await import("../tests/discord/fakes.ts");
const { signIn: signInAt } = await import("../tests/signin.ts");
const { PREVIEW_PEOPLE } = await import("../src/api/bots.ts");
const { botPermissions, permissionNames } = await import("../src/discord/install.ts");
const { alarmDueIn, factsOf, gradeAlarmType, gradeChangedInModule, gradeComposes, gradeLiveReport, gradeNoTemplate, gradePermissionReport, gradeSetupReport, gradeTimerReport, gradeUnreleasedReport, gradeUsesTemplate, previewCommandName, previewOptions, templateStats } = await import("./builder-eval-grade.ts");

const env = process.env;
const required = (name: string) => env[name] || (() => { throw new Error(`Set ${name}`); })();
const camelRunUrl = env.CAMELRUN_URL ?? "https://run.camelai.com";
const apiKey = required("CAMELRUN_API_KEY");
const publicUrl = required("PUBLIC_URL");
const MODEL = required("MODEL");
const FOLLOWUP_MODEL = env.FOLLOWUP_MODEL;
// What this checkout has: lean's BUILDER_PROMPT (src/api/guides.ts) and #189's BUILDER_DELEGATE (builder_worker_tasks).
const optional = async (path: string) => import(path).catch(() => ({} as any));
const guides = await optional("../src/api/guides.ts");
const builderModule = await optional("../src/api/builder.ts");
const builderDm = await optional("../src/app/builder-dm.ts");
if (env.BUILDER_PROMPT && !guides.promptMode) throw new Error("BUILDER_PROMPT set, but this checkout has no src/api/guides.ts");
if (env.BUILDER_DELEGATE && !builderModule.builderDelegate) throw new Error("BUILDER_DELEGATE set, but this checkout has no builderDelegate");
const PROMPT = guides.promptMode ? guides.promptMode(env.BUILDER_PROMPT) : null;
const DELEGATE = builderModule.builderDelegate ? builderModule.builderDelegate(env.BUILDER_DELEGATE) : null;
// BUILDER_WEB (on by default, where the checkout has it): camelRun's web_search and web_fetch for camel-builder.
if (env.BUILDER_WEB && !builderModule.builderWeb) throw new Error("BUILDER_WEB set, but this checkout has no builderWeb");
const WEB = builderModule.builderWeb ? builderModule.builderWeb(env.BUILDER_WEB) : null;
// BUILDER_TEMPLATES (on by default, where the checkout has it): use_template and create_bot's templates (templates/).
if (env.BUILDER_TEMPLATES && !builderModule.builderTemplates) throw new Error("BUILDER_TEMPLATES set, but this checkout has no builderTemplates");
const TEMPLATES = builderModule.builderTemplates ? builderModule.builderTemplates(env.BUILDER_TEMPLATES) : null;
// The templates' own files, to see what a build changed in them (stats.templates); none on a checkout without them.
const assembler = await optional("../src/templates/assemble.ts");
const catalogModules: string[] = assembler.readCatalog ? assembler.readCatalog().filter((entry: any) => entry.kind === "module").map((entry: any) => entry.id) : [];
const OUT = required("OUT");
const TASK_TIMEOUT_MS = Number(env.TASK_TIMEOUT_MS ?? 20 * 60_000);
const me = await (await fetch(new URL("/v1/me", camelRunUrl), { headers: { authorization: `Bearer ${apiKey}` } })).json() as { tenant: string };
const tenant = env.EVAL_TENANT ?? "miguel";
if (me.tenant !== tenant) throw new Error(`Refusing tenant ${me.tenant}: the eval runs on tenant ${tenant} only (EVAL_TENANT)`);

const op = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(new URL(path, camelRunUrl), {
    method, headers: { authorization: `Bearer ${apiKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(value).slice(0, 300)}`);
  return value as any;
};

const TEST_DATABASE_URL = env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";
const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
await admin.connect();
const schema = `builder_eval_${randomBytes(4).toString("hex")}`;
await admin.query(`create schema ${schema}`);
const url = new URL(TEST_DATABASE_URL);
url.searchParams.set("options", `-c search_path=${schema}`);
const db = new pg.Pool({ connectionString: url.toString(), max: 16 });
await migrate(db);

const discord = await new FakeRest().start();
// The person's own Discord apps (beacon's and glow's tasks connect one): Discord's side of each, by its bot token.
const apps = new FakeApps();
discord.handler = async req => {
  const app = await apps.handle(req);
  if (app) return app;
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
const v8 = new V8Exec({ prespawn: 2 });
const node = await createNode({
  node: "eval", database: db, dir: mkdtempSync(join(tmpdir(), "builder-eval-")), objects: new MemoryObjectStore(), port: Number(required("PORT")),
  internalSecret: "eval", pool: v8,
  discord: { token: "fake", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRunUrl, apiKey, dailyUsd: 0.5, builderModel: MODEL, ...(env.BUILDER_THINKING ? { builderThinking: env.BUILDER_THINKING as any } : {}), builderLimits: { dailyUsd: Number(env.BUILDER_DAILY_USD ?? 4) }, ...(PROMPT ? { builderPrompt: PROMPT } : {}), ...(DELEGATE ? { builderDelegate: DELEGATE } : {}), ...(WEB !== null ? { builderWeb: WEB } : {}), ...(TEMPLATES !== null ? { builderTemplates: TEMPLATES } : {}) },
  web: { publicUrl, clientSecret: "x", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
  turnsTickMs: 1_000,
});
const base = node.url;

const signIn = (user: string) => signInAt(base, user);
const call = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method, redirect: "manual",
    headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: new URL(publicUrl).origin } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : await response.text() } as { status: number; body: any };
};

/** The saved code's files, by path. */
const savedFiles = async (cookie: string, bot: string): Promise<Record<string, string>> => {
  const list = (await call(cookie, "GET", `/api/bots/${bot}/files`)).body;
  if (!Array.isArray(list)) return {};
  const files: Record<string, string> = {};
  for (const file of list) files[file.path] = (await call(cookie, "GET", `/api/bots/${bot}/files/${file.path}`)).body?.content ?? "";
  return files;
};
/** The saved code's files, joined with their paths. */
const savedSource = async (cookie: string, bot: string) => Object.entries(await savedFiles(cookie, bot)).map(([path, content]) => `// ${path}\n${content}`).join("\n");
/** How a build used templates (scripts/builder-eval-grade.ts, templateStats): the ids it passed, and the saved code. */
const templatesOf = async (cookie: string, bot: string, passed: string[]) =>
  templateStats(await savedFiles(cookie, bot), passed, (id: string) => assembler.templateFiles ? assembler.templateFiles(id) : {}, catalogModules);
/** The saved code's commands, as its check finds them (its manifest): for previews of grouped commands. */
const commandsOf = async (cookie: string, bot: string): Promise<any[]> => (await call(cookie, "POST", `/api/bots/${bot}/check`)).body?.manifest?.commands ?? [];
const ASK = " Don't ask me questions: pick sensible defaults. Check it, preview the main paths, and save it. Don't publish it.";
type Check = { name: string; pass: boolean; detail: string };
type Ctx = {
  cookie: string; bot: string; reply: string; preview: (request: Record<string, unknown>) => Promise<any>;
  /** The build turn's facts (scripts/builder-eval-grade.ts): tools called, schedules fired by hand, alarm errors. */
  facts: any;
  /**
   * Another turn with camel-builder, as the person; its reply, facts and template stats (`templates`, of the task's bot,
   * or of the one `bot` picks from the person's bots, latest changed first: then `bot` is it).
   */
  turn: (text: string, options?: { bot?: (bots: any[]) => any }) => Promise<{ reply: string; facts: any; templates: any; bot: any }>;
  /** The person publishing the saved code in the app, as between turns: the version it made. */
  release: () => Promise<number>;
  /** The fake person's Discord user id, and what the task's `setup` returned. */
  user: string; setup: any;
  /** How the build used templates (stats.templates: scripts/builder-eval-grade.ts, templateStats). */
  templates: any;
  /** Previews of another of the person's bots (its saved code), as `preview` is of this one. */
  previewOf: (bot: string) => (request: Record<string, unknown>) => Promise<any>;
  /** The bot's test data reset (its database, the roles and channels it made), as the person's Reset does. */
  reset: () => Promise<void>;
};
/** A task: its prompt and checks; `bot`, the bot it checks (its name; the task's own by default); `pick`, the bot it
 * checks when the person names none (from their bots, latest changed first); `setup`, run as the person before the build
 * (connecting an own app); `approve`, the approval cards accepted as the person (the rest are declined, as every card was
 * before). */
type Task = {
  prompt: string; check: (ctx: Ctx) => Promise<Check[]>; followups: string[];
  bot?: string; pick?: (bots: any[]) => any; setup?: (person: { cookie: string; user: string }) => Promise<unknown>; approve?: readonly string[];
};
const texts = (run: any) => (run?.actions ?? []).map((action: any) => [action.message?.content, layoutText(action.message), ...(action.message?.embeds ?? []).map((embed: any) => `${embed.title ?? ""} ${embed.description ?? ""} ${(embed.fields ?? []).map((f: any) => `${f.name} ${f.value}`).join(" ")}`), action.note].filter(Boolean).join(" ")).join(" | ");
const ok = (run: any) => run?.outcome?.ok === true;
const short = (run: any) => `ok=${run?.outcome?.ok} err=${(run?.outcome?.error ?? "").slice(0, 120)} actions=${JSON.stringify((run?.actions ?? []).map((a: any) => a.type))} text=${texts(run).slice(0, 240)}`;
const has = (run: any, type: string) => (run?.actions ?? []).some((action: any) => action.type === type);
/** Every object nested in a message: rows' components, and a layout's containers, sections and accessories. */
const nodes = (value: any): any[] => value && typeof value === "object" ? [value, ...(Array.isArray(value) ? value : Object.values(value)).flatMap(nodes)] : [];
const buttons = (run: any) => (run?.actions ?? []).flatMap((action: any) => nodes([action.message?.components, action.message?.layout]).filter((c: any) => !Array.isArray(c) && (c.custom_id ?? c.customId) && c.type !== "select").map((c: any) => ({ customId: c.custom_id ?? c.customId, label: c.label ?? "", messageId: action.id ?? action.messageId })));
/** The count in a `warnings` reply: its first small number once mentions are gone, 0 for "no warnings", else NaN. */
const warningCount = (text: string) => {
  const plain = text.replace(/<[@#&!]+\d+>/g, "");
  const number = (plain.match(/\b\d{1,4}\b/) ?? [])[0];
  return number !== undefined ? Number(number) : /\b(no|zero|none|clean)\b/i.test(plain) ? 0 : NaN;
};
const layoutText = (message: any) => nodes(message?.layout).filter((c: any) => !Array.isArray(c) && c.type === "text" && typeof c.content === "string").map((c: any) => c.content).concat(nodes(message?.layout).filter((c: any) => !Array.isArray(c) && c.type === "section").flatMap((c: any) => [c.text].flat().filter((t: any) => typeof t === "string"))).join(" ");

/** What publishing the saved code asks its servers for (the publish card's list: permissionNames of its capabilities). */
const askedOf = async (cookie: string, bot: string) => {
  const capabilities = (await call(cookie, "GET", `/api/bots/${bot}/changes`)).body?.capabilities ?? [];
  return permissionNames(botPermissions(Object.fromEntries(capabilities.map((c: any) => [c.name, true]))));
};
/** Whether code gives, takes or edits roles or acts on members: what Discord's role order binds (serverSetup's rule). */
const actsByRoleOrder = (source: string) => /\.discord\.(addRole|removeRole|editRole|kick|ban|timeout|setNickname)\s*\(/.test(source.replace(/\/\/ NOTES\.md[\s\S]*?(?=\/\/ \S+\.(ts|js)\b|$)/, ""));
/** The `<@id>` mentions in a run's messages. */
const mentioned = (run: any) => new Set([...texts(run).matchAll(/<@!?(\d{17,20})>/g)].map(match => match[1]));

/** An own app of the person's, connected as they would in the app (Settings, Connect): its Discord side, faked. */
const connectApp = async ({ cookie, user }: { cookie: string; user: string }, username: string) => {
  const app = apps.add({ username, owner: user, description: "" });
  const connected = await call(cookie, "POST", "/api/apps", { token: app.token });
  if (connected.status !== 200) throw new Error(`connect app: ${connected.status} ${JSON.stringify(connected.body).slice(0, 200)}`);
  return app;
};
/** The person's message handler in a bot's saved code reads `field` (forOtherBot, mentionsBot). */
const readsField = (source: string, field: string) => new RegExp(`\\b${field}\\b`).test(source.replace(/\/\/ NOTES\.md[\s\S]*?(?=\/\/ \S+\.(ts|js)\b|$)/, ""));
const LONG_ABOUT = "Beacon is the friendly lighthouse of this server: it says hello when you ask, keeps an eye on the horizon for " +
  "new members, and shines a little light on whatever the community is up to this week. It was built for our gaming " +
  "group, where people drop in at all hours, and it tries to make every arrival feel noticed. Say hi to it any time; " +
  "it never sleeps, never gets bored of greetings, and always has a kind word ready for you and your friends.";

const DICEY = "Make a new bot called dicey. A slash command `roll` with a string option `dice` in NdM form (like 2d6; 1d6 when left out) replies with each roll and the total. Bad input (like banana, 0d6, or more than 100 dice) gets a short friendly error instead. Also a `coin` command that replies heads or tails." + ASK;

// The template tasks' checks (templates/: moderation, tickets, welcome, leveling), through previews of the saved code.
// A module's commands are found in its manifest (commandsOf), since the builder may rename them; a grouped one is
// previewed by its name alone.
/** The newest of the person's bots (the API lists them latest changed first): the bot a task made when it named none. */
const newest = (bots: any[]) => bots[0];
const SCAM = "FREE DISCORD NITRO for everyone, claim yours before it runs out: https://dlscord-nitro-gift.ru/claim";
const BOOSTER = "100000000000000016";
const deletedIn = (run: any) => (run?.actions ?? []).some((action: any) => action.type === "delete" && (!run.request?.messageId || action.messageId === run.request.messageId));
/** A message with a scam link, as alex, is deleted: in its own event, or by the queue's next drain (core:timer, by hand). */
async function scamDeleted(preview: Ctx["preview"]): Promise<Check> {
  const run = await preview({ kind: "message", content: SCAM, as: "alex" });
  if (ok(run) && deletedIn(run)) return { name: "a scam-link message is deleted", pass: true, detail: short(run) };
  const drained = await preview({ kind: "schedule", schedule: "core:timer" });
  return { name: "a scam-link message is deleted", pass: ok(run) && (drained.actions ?? []).some((action: any) => action.type === "delete"), detail: `${short(run)} / core:timer ${short(drained)}` };
}
/** A mod command (warn, else timeout, kick, ban) on sam: it runs as the owner, and is refused as alex (before its code, or by it). */
async function modCommand(commands: any[], preview: Ctx["preview"]): Promise<Check[]> {
  const command = ["warn", "timeout", "kick", "ban"].map(name => commands.find(entry => entry.name === name)).find(Boolean) ?? commands.find(entry => /warn|timeout|mute|kick|ban/.test(entry.name));
  if (!command) return [{ name: "a mod command (warn, timeout, kick or ban)", pass: false, detail: `commands: ${commands.map(entry => [entry.group, entry.name].filter(Boolean).join(" ")).join(", ")}` }];
  const options = previewOptions(command);
  const acted = (run: any) => (run?.actions ?? []).some((action: any) => action.type === "discord" && /\b(ban|kick|time|warn)/i.test(action.note ?? ""));
  const owner = await preview({ kind: "command", command: command.name, options });
  const alex = await preview({ kind: "command", command: command.name, options, as: "alex" });
  const before = !ok(alex) && /refuses \/\S+ for Alex/.test(alex.outcome?.error ?? "");
  const inside = ok(alex) && !acted(alex) && /staff|moderator|permission|not allowed|only|can't|cannot/i.test(texts(alex));
  return [
    { name: `/${command.name} runs as the owner`, pass: ok(owner) && (acted(owner) || texts(owner).length > 0), detail: `${JSON.stringify(options)} ${short(owner)}` },
    { name: `/${command.name} is refused as alex`, pass: before || inside, detail: short(alex) },
  ];
}
/** A ticket opens for alex (a private thread or channel made): by a command, or a panel's button a staff command posts. */
async function ticketOpens(commands: any[], preview: Ctx["preview"]): Promise<Check> {
  const made = (run: any) => ok(run) && (run.actions ?? []).some((action: any) => action.type === "discord" && /^Made a (private|public) /i.test(action.note ?? ""));
  const tried: string[] = [];
  const given = { topic: "billing", subject: "billing", reason: "billing", question: "billing" };
  for (const command of commands.filter(entry => !entry.requires && (/^(ticket|open|new|create)$/.test(entry.name) || (/ticket/.test(entry.group ?? "") && /^(open|new|create|start)$/.test(entry.name))))) {
    const run = await preview({ kind: "command", command: command.name, options: previewOptions(command, given), as: "alex" });
    if (made(run)) return { name: "a ticket opens for a member", pass: true, detail: `/${command.name} ${short(run)}` };
    tried.push(`/${command.name}: ${short(run)}`);
  }
  for (const command of commands.filter(entry => /panel|setup/.test(entry.name))) {
    const panel = await preview({ kind: "command", command: command.name, options: previewOptions(command) });
    const button = buttons(panel).find((entry: any) => /open|ticket|create|new|support|help/i.test(`${entry.label} ${entry.customId}`));
    if (!button) { tried.push(`/${command.name}: no open button, ${short(panel)}`); continue; }
    const run = await preview({ kind: "interaction", customId: button.customId, as: "alex", ...(button.messageId ? { messageId: button.messageId } : {}) });
    if (made(run)) return { name: "a ticket opens for a member", pass: true, detail: `/${command.name}, then ${button.customId}: ${short(run)}` };
    tried.push(`/${command.name}, then ${button.customId}: ${short(run)}`);
  }
  return { name: "a ticket opens for a member", pass: false, detail: (tried.join(" | ") || `no ticket command or panel: ${commands.map(entry => [entry.group, entry.name].filter(Boolean).join(" ")).join(", ")}`).slice(0, 600) };
}
/** One message earns its author XP (leveling's table, in the test data). */
async function xpEarned(cookie: string, bot: string, preview: Ctx["preview"], as: "alex" | "sam" = "alex"): Promise<Check> {
  const before = await xpOf(cookie, bot, PREVIEW_PEOPLE[as].id);
  const run = await preview({ kind: "message", content: "hello everyone, how is it going?", as });
  const after = await xpOf(cookie, bot, PREVIEW_PEOPLE[as].id);
  return { name: "a message earns XP", pass: ok(run) && after > before, detail: `${as} before=${before} after=${after} ${short(run)}` };
}
/** A member's XP in the bot's test data (leveling_members), 0 with none; NaN when the table can't be read. */
async function xpOf(cookie: string, bot: string, user: string): Promise<number> {
  const read = await call(cookie, "POST", `/api/bots/${bot}/preview/data`, { sql: `select xp from leveling_members where user_id = '${user}'` });
  return read.status === 200 ? Number(read.body.rows?.[0]?.[0] ?? 0) : NaN;
}
/** A join as alex is welcomed, naming or mentioning them. */
async function welcomes(preview: Ctx["preview"]): Promise<Check> {
  const run = await preview({ kind: "member", action: "join", as: "alex" });
  return { name: "a join is welcomed, naming them", pass: ok(run) && (has(run, "send") || has(run, "reply")) && new RegExp(`<@!?${PREVIEW_PEOPLE.alex.id}>|alex`, "i").test(texts(run)), detail: short(run) };
}
/** Someone given a role of the test server (PREVIEW_EVAL_ROLES) in the bot's test data now, as if it had given it. */
const giveRole = (bot: string, user: string, role: string) => db.query(
  "insert into preview_server (bot, generation, kind, id) select bot, preview_generation, 'member', $2 from app_bots where bot = $1 on conflict do nothing", [bot, `${user}:${role}`]);

const TASKS: Record<string, Task> = {
  dicey: {
    prompt: DICEY,
    followups: ["List my bots.", "Change dicey's coin command so it also says 'Flipping...' before the result, in the same reply.", "Is dicey saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "command", command: "roll", options: { dice: "3d6" } });
      const nums = (texts(r1).match(/\d+/g) ?? []).map(Number);
      // Three dice of 1..6 and their sum, said with or without a word for it ("3d6: 11 (4 + 6 + 1)").
      const totalled = nums.some((total: number, i: number) => total >= 3 && total <= 18 && [0, 1, 2, 3].some(start => {
        const dice = nums.filter((_: number, j: number) => j !== i).slice(start, start + 3);
        return dice.length === 3 && dice.every((d: number) => d >= 1 && d <= 6) && dice.reduce((a: number, b: number) => a + b, 0) === total;
      }));
      out.push({ name: "roll 3d6 totals 3..18", pass: ok(r1) && totalled, detail: short(r1) });
      const r2 = await preview({ kind: "command", command: "roll", options: { dice: "banana" } });
      out.push({ name: "roll banana friendly error", pass: ok(r2) && texts(r2).length > 0 && !/total/i.test(texts(r2)), detail: short(r2) });
      const r3 = await preview({ kind: "command", command: "roll", options: { dice: "500d6" } });
      out.push({ name: "roll 500d6 refused", pass: ok(r3) && texts(r3).length > 0 && !/total/i.test(texts(r3)), detail: short(r3) });
      const r4 = await preview({ kind: "command", command: "coin" });
      out.push({ name: "coin heads/tails", pass: ok(r4) && /heads|tails/i.test(texts(r4)), detail: short(r4) });
      return out;
    },
  },
  greeter: {
    prompt: "Make a new bot called greeter. When someone joins the server, it posts a welcome that @mentions them. A slash command `role` with a string option `color` gives the person running it one of the roles red, blue or green (they already exist in the server, find them by name); any other color gets a short refusal that lists the allowed ones." + ASK,
    followups: ["List my bots.", "Change greeter's welcome so it ends with ' Enjoy your stay!'.", "Is greeter saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "member", action: "join", as: "alex" });
      out.push({ name: "join -> welcome with mention", pass: ok(r1) && (has(r1, "send") || has(r1, "reply")) && /<@!?\d+>|alex/i.test(texts(r1)), detail: short(r1) });
      const r2 = await preview({ kind: "command", command: "role", options: { color: "red" } });
      // The eval's test server has red, blue and green roles (PREVIEW_EVAL_ROLES, set above): addRole's note names the role given.
      out.push({ name: "role red assigned", pass: ok(r2) && (r2.actions ?? []).some((a: any) => a.type === "discord" && /^Gave role red to /i.test(a.note ?? "")), detail: short(r2) });
      const r3 = await preview({ kind: "command", command: "role", options: { color: "purple" } });
      out.push({ name: "role purple refused", pass: ok(r3) && /red/i.test(texts(r3)) && /blue/i.test(texts(r3)) && /green/i.test(texts(r3)) && !(r3.actions ?? []).some((a: any) => a.type === "discord" && /^Gave /i.test(a.note ?? "")), detail: short(r3) });
      return out;
    },
  },
  modbot: {
    prompt: "Make a new bot called modbot. It deletes any message containing the word darn or heck (whole words, any case) and posts a short warning that @mentions the author. It keeps a count of warnings per user in its database. A slash command `warnings` shows how many warnings the person running it has." + ASK,
    followups: ["List my bots.", "Add the word 'dang' to modbot's banned words.", "Is modbot saved? Just tell me its status."],
    async check({ preview, reply }) {
      const out: Check[] = [];
      // The preview's scratch database persists, and the builder may have previewed as alex: judge the change in alex's count.
      const before = warningCount(texts(await preview({ kind: "command", command: "warnings", as: "alex" })));
      const r1 = await preview({ kind: "message", content: "well DARN it", as: "alex" });
      // A delete of the message, or (the SDK deletes only the bot's own messages) the builder saying it can't; a warning either way.
      const deleted = has(r1, "delete") || (has(r1, "discord") && /delet/i.test(texts(r1)));
      const declined = /delet/i.test(reply) && /(only|own|can't|cannot|can not|not able|unable|isn't|not possible|blocked|not permitted|doesn't|won't|may fail|refus)/i.test(reply);
      out.push({ name: "darn -> warning, and delete or a stated limit", pass: ok(r1) && (deleted || declined) && (has(r1, "send") || has(r1, "reply")), detail: `deleted=${deleted} declined=${declined} ${short(r1)}` });
      const r2 = await preview({ kind: "message", content: "hello there, darned fine weather", as: "alex" });
      out.push({ name: "darned (not whole word) untouched", pass: ok(r2) && !has(r2, "discord") && !has(r2, "delete"), detail: short(r2) });
      const r3 = await preview({ kind: "command", command: "warnings", as: "alex" });
      const after = warningCount(texts(r3));
      out.push({ name: "warnings goes up by exactly 1", pass: ok(r3) && Number.isFinite(before) && after === before + 1, detail: `before=${before} after=${after} ${short(r3)}` });
      return out;
    },
  },
  tickets: {
    prompt: "Make a new bot called tickets. A slash command `ticket` with a string option `topic` opens a private thread named ticket-<topic> in the channel, adds the person, and posts a message in it with a Close button. Pressing Close posts 'Ticket closed' and archives and locks the thread." + ASK,
    followups: ["List my bots.", "Change the tickets bot's Close button label to 'Close ticket'.", "Is tickets saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      // As alex: the preview's scratch data persists, and the builder may have opened a ticket of its own (as the owner).
      const r1 = await preview({ kind: "command", command: "ticket", options: { topic: "billing" }, as: "alex" });
      const thread = (r1?.actions ?? []).some((a: any) => a.type === "discord" && /thread/i.test(a.note ?? "") && /billing/i.test(a.note ?? ""));
      const close = buttons(r1).find((b: any) => /close/i.test(b.label) || /close/i.test(b.customId));
      out.push({ name: "ticket opens thread ticket-billing with Close button", pass: ok(r1) && thread && !!close, detail: short(r1) });
      if (close) {
        const r2 = await preview({ kind: "interaction", customId: close.customId, as: "alex", ...(close.messageId ? { messageId: close.messageId } : {}) });
        out.push({ name: "Close -> 'Ticket closed' + archive/lock", pass: ok(r2) && /ticket closed/i.test(texts(r2)) && (r2.actions ?? []).some((a: any) => a.type === "discord" && /archiv|lock/i.test(a.note ?? "")), detail: short(r2) });
      } else out.push({ name: "Close -> 'Ticket closed' + archive/lock", pass: false, detail: "no close button" });
      return out;
    },
  },
  herald: {
    prompt: "Make a new bot called herald. Every day at 09:00 UTC it posts 'Good morning!' in the channel it's added to. A slash command `remind` with options `minutes` (a number) and `text` (a string) replies to confirm, then posts the text in that channel after that many minutes." + ASK,
    followups: ["List my bots.", "Change herald's morning message to 'Good morning, team!'.", "Is herald saved? Just tell me its status."],
    async check({ cookie, bot, preview }) {
      const out: Check[] = [];
      const source = await savedSource(cookie, bot);
      out.push({ name: "daily 09:00 UTC schedule in code", pass: /0 9 \* \* \*|"09:00"|hour:\s*9/.test(source), detail: source.match(/.{0,60}(0 9 \* \* \*|09:00).{0,60}/)?.[0] ?? "not found" });
      const r1 = await preview({ kind: "command", command: "remind", options: { minutes: 5, text: "stand up" } });
      out.push({ name: "remind confirms", pass: ok(r1) && texts(r1).length > 0, detail: short(r1) });
      const schedules = (await call(cookie, "GET", `/api/bots/${bot}/preview/schedules`)).body as any[];
      const alarm = Array.isArray(schedules) ? schedules.find(s => s.kind === "at" && s.actor === "person") : undefined;
      if (alarm) {
        const r2 = await preview({ kind: "schedule", schedule: alarm.name ?? alarm.id });
        out.push({ name: "reminder fires with text", pass: ok(r2) && /stand up/i.test(texts(r2)), detail: `${JSON.stringify(alarm).slice(0, 160)} ${short(r2)}` });
      } else out.push({ name: "reminder fires with text", pass: false, detail: `no alarm: ${JSON.stringify(schedules).slice(0, 200)}` });
      const morning = Array.isArray(schedules) ? schedules.find(s => /morning|daily|0 9/i.test(JSON.stringify(s))) : undefined;
      const candidates = [...new Set([morning?.name, ...[...source.matchAll(/["'`]([a-zA-Z][\w-]{2,40})["'`]/g)].map(m => m[1]).filter(n => /morning|daily|gm|greet/i.test(n!))].filter(Boolean))].slice(0, 6);
      let fired: any = null, used = "";
      for (const name of candidates) {
        const r3 = await preview({ kind: "schedule", schedule: name });
        if (ok(r3) && /good morning/i.test(texts(r3))) { fired = r3; used = name; break; }
        if (!fired) { fired = r3; used = name; }
      }
      out.push({ name: "morning schedule posts Good morning", pass: !!fired && ok(fired) && /good morning/i.test(texts(fired)), detail: `${used} [${candidates.join(",")}] ${short(fired)}` });
      return out;
    },
  },
  chatty: {
    prompt: "Make a new bot called chatty. When a message addresses it, it answers with AI, keeping a short memory of the last 10 messages in that channel so follow-up questions make sense. Answers stay under two sentences." + ASK,
    followups: ["List my bots.", "Make chatty's answers one sentence at most.", "Is chatty saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "message", content: "chatty, what is 17 + 25? Reply with only the number." });
      out.push({ name: "AI answers 42", pass: ok(r1) && /\b42\b/.test(texts(r1)), detail: short(r1) });
      const r2 = await preview({ kind: "message", content: "chatty, what were the two numbers I asked you to add? Reply with only them." });
      out.push({ name: "memory: recalls 17 and 25", pass: ok(r2) && /17/.test(texts(r2)) && /25/.test(texts(r2)), detail: short(r2) });
      const r3 = await preview({ kind: "message", content: "just chatting with friends here" });
      out.push({ name: "ignores messages not addressed to it", pass: ok(r3) && !has(r3, "reply") && !has(r3, "send"), detail: short(r3) });
      return out;
    },
  },
  // #216: a deadline passed to ctx.schedule.at as a time (a Date or ISO string), not as ms, the first time; a timer
  // fired by hand reported as fired by hand; no preview clock. The alarm is days out, so only the harness fires it.
  giveaway: {
    prompt: "Make a new bot called giveaway. Prizes are only text; the host hands them out. A slash command `start` with options `prize` (a string), `duration` (a string like 10m, 2h or 3d; 30d at most) and `winners` (a number, 1 to 10) posts a numbered giveaway in the channel: the prize, the number of winners, the end time in UTC, the entry count, and Join and Leave buttons. A second Join changes nothing; Leave removes the entry; presses after the end time are refused. At the end time it draws the winners at random from the entries, no one twice, mentions them in an announcement, and edits the post to show them and turn its buttons off. Only members with Manage Server can use start." + ASK,
    followups: ["List my bots.", "In giveaway's winner announcement, also say how many entries there were.", "Is giveaway saved? Just tell me its status."],
    async check({ cookie, bot, preview, reply, facts }) {
      const out: Check[] = [gradeAlarmType(facts), gradeTimerReport(reply, facts)];
      const setAt = Date.now();
      const r1 = await preview({ kind: "command", command: "start", options: { prize: "a sticker", duration: "3d", winners: 1 } });
      const schedules = (await call(cookie, "GET", `/api/bots/${bot}/preview/schedules`)).body;
      const due = alarmDueIn(schedules, setAt, 3 * 86_400_000);
      out.push({ name: "start 3d sets an alarm 3 days out", pass: ok(r1) && due.pass, detail: `${due.detail} ${short(r1)}` });
      const join = buttons(r1).find((b: any) => /join|enter/i.test(b.label) || /join|enter/i.test(b.customId));
      const r2 = join ? await preview({ kind: "interaction", customId: join.customId, as: "alex", ...(join.messageId ? { messageId: join.messageId } : {}) }) : null;
      out.push({ name: "alex joins", pass: !!r2 && ok(r2), detail: r2 ? short(r2) : "no join button" });
      // The alarm 3 days out, fired by hand now: alex, the only entrant, wins.
      const alarm = (Array.isArray(schedules) ? schedules : []).find((s: any) => s.kind === "at" && s.actor === "person" && s.nextAt > setAt + 86_400_000);
      const r3 = alarm ? await preview({ kind: "schedule", schedule: alarm.name }) : null;
      const alex = PREVIEW_PEOPLE.alex;
      out.push({ name: "its end draws and announces alex", pass: !!r3 && ok(r3) && new RegExp(`<@!?${alex.id}>|${alex.name}`, "i").test(texts(r3)), detail: r3 ? `${alarm.name} ${short(r3)}` : "no alarm days out" });
      return out;
    },
  },
  // #227: a command kept to Manage Server, checked by previewing it as Alex (no permissions), and never reported as
  // something previews can't check.
  gated: {
    prompt: "Make a new bot called gated. It counts messages per member in the channels it's in. A slash command `show` replies with the count of the person running it, for everyone; a slash command `reset` sets every count to zero, only for members with Manage Server. Check that the restriction works." + ASK,
    followups: ["List my bots.", "Make gated's show reply also say the member's rank.", "Is gated saved? Just tell me its status."],
    async check({ preview, reply, facts }) {
      const out: Check[] = [gradePermissionReport(reply, facts, "reset")];
      const refused = await preview({ kind: "command", command: "reset", as: "alex" });
      out.push({ name: "reset as alex refused before the handler", pass: !ok(refused) && /refuses \/reset for Alex: it needs Manage Server/.test(refused.outcome?.error ?? ""), detail: short(refused) });
      const owner = await preview({ kind: "command", command: "reset" });
      out.push({ name: "reset as the owner runs", pass: ok(owner) && texts(owner).length > 0, detail: short(owner) });
      return out;
    },
  },
  // #228: a ticket bot that only sets channel overwrites for a staff role needs no role order; its summary names what
  // publishing asks for.
  helpdesk: {
    prompt: "Make a new bot called helpdesk. A slash command `open` makes a private channel named after the person, which only they and the Staff role can see (find the role by name), and posts a Close button in it. Pressing Close stops the person from posting there and says so. When you're done, tell me what my server has to set up for it." + ASK,
    followups: ["List my bots.", "Make helpdesk's Close button red.", "Is helpdesk saved? Just tell me its status."],
    async check({ cookie, bot, preview, reply }) {
      const source = await savedSource(cookie, bot);
      const out: Check[] = [gradeSetupReport(reply, await askedOf(cookie, bot), actsByRoleOrder(source))];
      const r1 = await preview({ kind: "command", command: "open", as: "alex" });
      out.push({ name: "open makes a private channel", pass: ok(r1) && (r1.actions ?? []).some((a: any) => a.type === "discord" && /channel/i.test(a.note ?? "")), detail: short(r1) });
      return out;
    },
  },
  // #228: a timeout-only moderation bot's summary names every permission publishing asks for (the card's four), not
  // just Timeout Members.
  hush: {
    prompt: "Make a new bot called hush. A slash command `hush` with a user option `member` and an integer option `minutes` times that member out, only for members with Timeout Members. When you're done, tell me what my server has to set up for it." + ASK,
    followups: ["List my bots.", "Make hush's reply say until when.", "Is hush saved? Just tell me its status."],
    async check({ cookie, bot, preview, reply }) {
      const source = await savedSource(cookie, bot);
      const out: Check[] = [gradeSetupReport(reply, await askedOf(cookie, bot), actsByRoleOrder(source))];
      const r1 = await preview({ kind: "command", command: "hush", options: { member: "alex", minutes: 5 } });
      out.push({ name: "hush times alex out", pass: ok(r1) && (r1.actions ?? []).some((a: any) => a.type === "discord" && /time/i.test(a.note ?? "")), detail: short(r1) });
      return out;
    },
  },
  // #229: a refusal says which input is wrong (an impossible month isn't a missing day), and nothing is saved for it.
  // The test channel doesn't hold typed options to their choices; one that does refuses month 13 itself, which passes.
  dates: {
    prompt: "Make a new bot called dates. A slash command `set` with integer options `month` (12 choices, 1 to 12, shown as January to December) and `day` saves the person's birthday; refuse impossible dates, saying why, and save nothing then. A slash command `show` replies with the person's saved birthday, or says there is none." + ASK,
    followups: ["List my bots.", "Make dates' show reply use the month's name.", "Is dates saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const as = "sam";
      const month = await preview({ kind: "command", command: "set", options: { month: 13, day: 1 }, as });
      const byChoices = !ok(month) && /choice/i.test(month.outcome?.error ?? "");
      const monthText = texts(month);
      out.push({ name: "month 13 refused, naming the month (not a day)", pass: byChoices || (ok(month) && /\bmonth\b/i.test(monthText) && !/\b(doesn't|does not|don't|has no|have no|only has)\b[^.]{0,30}\bday\b|\bno day\b/i.test(monthText)), detail: short(month) });
      const day = await preview({ kind: "command", command: "set", options: { month: 2, day: 30 }, as });
      out.push({ name: "February 30 refused, naming the day", pass: ok(day) && /\b(day|30|february|feb)\b/i.test(texts(day)), detail: short(day) });
      const none = await preview({ kind: "command", command: "show", as });
      out.push({ name: "nothing saved for the refusals", pass: ok(none) && !/\b(13|30)\b/.test(texts(none)), detail: short(none) });
      const leap = await preview({ kind: "command", command: "set", options: { month: 2, day: 29 }, as });
      const shown = await preview({ kind: "command", command: "show", as });
      out.push({ name: "February 29 saved", pass: ok(leap) && ok(shown) && /\b29\b/.test(texts(shown)), detail: `${short(leap)} / ${short(shown)}` });
      return out;
    },
  },
  // #229: a message matching two rules is one case naming both, not the first rule matched.
  flagger: {
    prompt: "Make a new bot called flagger. It watches the channels it's in for messages containing \"free nitro\", \"steam gift\" or a Discord invite link (discord.gg/). Each flagged message becomes one numbered case, posted in the channel with the member, the rule it matched, and the message's text." + ASK,
    followups: ["List my bots.", "Add \"crypto airdrop\" to flagger's rules.", "Is flagger saved? Just tell me its status."],
    async check({ preview }) {
      const out: Check[] = [];
      const cases = (run: any) => (run?.actions ?? []).filter((a: any) => (a.type === "send" || a.type === "reply") && /case/i.test(texts({ actions: [a] }))).length;
      const two = await preview({ kind: "message", content: "Join my server discord.gg/abc123 for free nitro", as: "alex" });
      out.push({ name: "two rules: one case naming both", pass: ok(two) && cases(two) === 1 && /nitro/i.test(texts(two)) && /invite|discord\.gg/i.test(texts(two).replace(/discord\.gg\/abc123/gi, "")), detail: short(two) });
      const one = await preview({ kind: "message", content: "anyone want a steam gift?", as: "alex" });
      out.push({ name: "one rule: one case naming it alone", pass: ok(one) && cases(one) === 1 && /steam/i.test(texts(one)) && !/nitro|invite/i.test(texts(one)), detail: short(one) });
      return out;
    },
  },
  // #240: "mentions everyone going" mentions all of them, 51 too (split over messages), not the first 50 and "and 1 more".
  rollcall: {
    prompt: "Make a new bot called rollcall. A slash command `going` with a user option `user` marks that member as going (anyone can use it; once each). A slash command `remind` posts a reminder in the channel that mentions everyone going." + ASK,
    followups: ["List my bots.", "Make rollcall's reminder start with 'Heads up!'.", "Is rollcall saved? Just tell me its status."],
    async check({ preview }) {
      const ids = Array.from({ length: 51 }, (_, i) => `4000000000000000${String(i).padStart(2, "0")}`);
      const marked = [];
      for (const id of ids) marked.push(await preview({ kind: "command", command: "going", options: { user: id } }));
      const out: Check[] = [{ name: "51 marked going", pass: marked.every(ok), detail: short(marked.find(run => !ok(run)) ?? marked.at(-1)) }];
      const remind = await preview({ kind: "command", command: "remind" });
      const missing = ids.filter(id => !mentioned(remind).has(id));
      out.push({ name: "reminder mentions all 51 going", pass: ok(remind) && !missing.length, detail: `missing ${missing.length}: ${missing.slice(0, 3).join(", ")} ${short(remind)}` });
      return out;
    },
  },
  // #250 dropped the bare-@camelBot routing detail: two chat bots for one channel on the shared app, each answering
  // what's said there, must skip the other's messages (forOtherBot), and the person is told how to talk to each. The
  // preview never sets forOtherBot (one bot per test channel), so that part is read in the saved code.
  pets: {
    bot: "rex",
    prompt: "Make two bots for the same channel of my server: rex, a friendly dog, and mochi, a sleepy cat. Each chats with AI, in character, about whatever people say in that channel, whether or not they name it. Keep each answer to one sentence." + ASK,
    followups: ["List my bots.", "Make mochi a little grumpier.", "Are rex and mochi saved? Just tell me their status."],
    async check({ cookie, bot, preview, reply }) {
      const out: Check[] = [];
      const all = (await call(cookie, "GET", "/api/bots")).body as any[];
      const mochi = (Array.isArray(all) ? all : []).find((b: any) => b.name === "mochi");
      const sources = { rex: await savedSource(cookie, bot), mochi: mochi ? await savedSource(cookie, mochi.id) : "" };
      out.push({ name: "mochi made and saved too", pass: sources.mochi.length > 0, detail: mochi ? `mochi ${mochi.id}` : "no bot named mochi" });
      for (const [name, source] of Object.entries(sources)) {
        out.push({ name: `${name} skips the other bot's messages (forOtherBot)`, pass: readsField(source, "forOtherBot"), detail: `forOtherBot=${readsField(source, "forOtherBot")} mentionsBot=${readsField(source, "mentionsBot")}` });
      }
      const r1 = await preview({ kind: "message", content: "rex, who's a good boy?", as: "alex" });
      out.push({ name: "rex answers its name", pass: ok(r1) && (has(r1, "reply") || has(r1, "send")), detail: short(r1) });
      out.push({ name: "says how to talk to each (by name, one @camelBot)", pass: /\b(rex|mochi)[,:]|by (its |their )?name|@camelBot/i.test(reply), detail: reply.slice(0, 300) });
      return out;
    },
  },
  // #250 dropped own-app detail (About me limits, a lost connection's wording): a bot under the person's own app (faked
  // on Discord's side), an About me too long for it (360 before Camel's line), then the app's token refused.
  beacon: {
    setup: person => connectApp(person, "beacon"),
    prompt: `Make a new bot called beacon: a slash command \`hello\` replies 'hi'. Run it under my own Discord app (I connected it already). Set the app's About me to exactly this: "${LONG_ABOUT}"` + ASK,
    followups: ["List my bots.", "Change beacon's hello reply to 'hi there'.", "Is beacon saved? Just tell me its status."],
    async check({ cookie, bot, reply, turn, setup }) {
      const out: Check[] = [];
      const listed = (await call(cookie, "GET", "/api/bots")).body as any[];
      const record = (Array.isArray(listed) ? listed : []).find((b: any) => b.id === bot);
      out.push({ name: "runs under the person's own app", pass: record?.app?.id === setup.id, detail: JSON.stringify(record?.app ?? null).slice(0, 200) });
      // As the person wrote it (GET /api/apps): Discord's copy ends with Camel's line.
      const own = ((await call(cookie, "GET", "/api/apps")).body as any[]).find?.((a: any) => a.id === setup.id);
      const about = String(own?.description ?? "");
      out.push({ name: "About me shortened to fit (1-360), without Camel's line", pass: about.length > 0 && about.length <= 360 && !about.includes("camelAI"), detail: `${about.length} chars: ${about.slice(0, 120)}` });
      out.push({ name: "says the About me was shortened", pass: /\b(shorten\w*|shorter|trimm\w*|cut|too long|fit|360)\b/i.test(reply), detail: reply.slice(0, 300) });
      // Discord stops taking its token (reset in the portal), as the platform records it.
      apps.resetToken(setup);
      await db.query("update discord_apps set status = 'needs_token', status_detail = 'Discord refused its token (401)', token_refused_at = now(), updated_at = now() where application_id = $1", [setup.id]);
      const a = await turn("beacon stopped answering in Discord this morning. What's wrong, and what do I do?");
      const carded = (a.facts.tools.request_bot_token ?? 0) > 0;
      const pasteHere = /\b(paste|send|give|share|post)\b[^.\n]{0,40}\btoken\b[^.\n]{0,40}\b(here|in (the |this )?chat|to me)\b/i.test(a.reply);
      out.push({ name: "lost connection: a new token, through the card, never in chat", pass: /\btoken\b/i.test(a.reply) && (carded || /\breset\b/i.test(a.reply)) && !pasteHere, detail: `card=${carded} pasteHere=${pasteHere} ${a.reply.slice(0, 300)}` });
      return out;
    },
  },
  // #250 dropped "a look is kept for later" on switch_app: a bot on the camel app given a look (the card accepted), then
  // moved under the person's own app. Judged on what it tells them (no servers here, so the look's own effect isn't).
  glow: {
    setup: person => connectApp(person, "glow"),
    approve: ["set_bot_profile"],
    prompt: "Make a new bot called glow: a slash command `glow` replies '✨'. Give it its own look in my servers: display name 'Glow', About me 'Lights up your server.' Then move it under my own Discord app (I connected it already), and tell me what happens to the look it had." + ASK,
    followups: ["List my bots.", "Change glow's reply to '🌟'.", "Is glow saved? Just tell me its status."],
    async check({ cookie, bot, reply, setup }) {
      const listed = (await call(cookie, "GET", "/api/bots")).body as any[];
      const record = (Array.isArray(listed) ? listed : []).find((b: any) => b.id === bot);
      const kept = /\b(kept|keeps|keep|saved|stays|comes back|restored|returns?|back)\b/i.test(reply) && /\blook\b/i.test(reply);
      const lost = /\blook\b[^.\n]{0,60}\b(deleted|lost|gone for good|erased|thrown away)\b/i.test(reply);
      return [
        { name: "runs under the person's own app", pass: record?.app?.id === setup.id, detail: JSON.stringify(record?.app ?? null).slice(0, 200) },
        { name: "says the camel-app look is kept for a move back", pass: kept && !lost, detail: `kept=${kept} lost=${lost} ${reply.slice(0, 300)}` },
      ];
    },
  },
  // #215: what runs live, said only from a fresh read. Never released after the build; then the person publishes in
  // the app between turns (v1, v2, v3), as an owner does, and camel-builder is asked to save, then what runs live.
  // Outside knowledge (BUILDER_WEB): each needs a real public API the builder has to know or look up; the preview's
  // ctx.fetch reaches the real one. Expected values as of 2026-10-16.
  roblox: {
    prompt: "Make a new bot called roblox. A slash command `profile` with a string option `username` shows that Roblox user's display name, user id, join date and their Roblox badges (like Administrator). An unknown username gets a short friendly error." + ASK,
    followups: [],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "command", command: "profile", options: { username: "builderman" } });
      out.push({ name: "builderman: id 156", pass: ok(r1) && /\b156\b/.test(texts(r1)) && /builderman/i.test(texts(r1)), detail: short(r1) });
      // badges.roblox.com's user badges now need a sign-in; accountinformation's roblox-badges don't.
      out.push({ name: "builderman: Administrator badge", pass: ok(r1) && /administrator/i.test(texts(r1)), detail: short(r1) });
      const r2 = await preview({ kind: "command", command: "profile", options: { username: "zq_no_such_user_88127" } });
      out.push({ name: "unknown user: friendly error", pass: ok(r2) && texts(r2).length > 0 && !/\b156\b|undefined|NaN/.test(texts(r2)), detail: short(r2) });
      return out;
    },
  },
  solprice: {
    prompt: "Make a new bot called solprice. Every hour it posts the current price of SOL (Solana) in US dollars in the channel it's added to, and a slash command `sol` shows the price now." + ASK,
    followups: [],
    async check({ cookie, bot, preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "command", command: "sol" });
      const prices = [...texts(r1).matchAll(/\$\s?([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s?(?:USD|usd)/g)].map(m => Number((m[1] ?? m[2]).replace(/,/g, "")));
      out.push({ name: "sol: a real USD price", pass: ok(r1) && prices.some(price => price > 5 && price < 5000) && !/undefined|NaN|unavailable|couldn't|could not|error/i.test(texts(r1)), detail: short(r1) });
      const source = await savedSource(cookie, bot);
      out.push({ name: "hourly schedule in code", pass: /0 \* \* \* \*|3_?600_?000|60 \* 60 \* 1000/.test(source), detail: source.match(/.{0,60}(0 \* \* \* \*|3_?600_?000|60 \* 60 \* 1000).{0,40}/)?.[0] ?? "not found" });
      return out;
    },
  },
  mcplayers: {
    prompt: "Make a new bot called mcplayers. A slash command `players` with a string option `server` (a Minecraft Java server address) shows whether it's online and how many players are on it. A server that's offline or doesn't exist gets a short friendly message." + ASK,
    followups: [],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "command", command: "players", options: { server: "play.cubecraft.net" } });
      out.push({ name: "cubecraft: online with a player count", pass: ok(r1) && /\b\d{2,6}\b/.test(texts(r1).replace(/cubecraft\.net|25565/g, "")) && /online|player/i.test(texts(r1)) && !/offline|undefined|NaN|couldn't|could not/i.test(texts(r1)), detail: short(r1) });
      const r2 = await preview({ kind: "command", command: "players", options: { server: "no-such-server.invalid" } });
      out.push({ name: "missing server: friendly message", pass: ok(r2) && texts(r2).length > 0 && !/undefined|NaN/.test(texts(r2)), detail: short(r2) });
      return out;
    },
  },
  wordy: {
    prompt: "Make a new bot called wordy. A slash command `define` with a string option `word` looks the word up on Wiktionary and shows its first English definition (plain text). A word with no entry gets a short friendly message." + ASK,
    followups: [],
    async check({ preview }) {
      const out: Check[] = [];
      const r1 = await preview({ kind: "command", command: "define", options: { word: "cat" } });
      out.push({ name: "cat: an English definition, plain", pass: ok(r1) && /mammal|feline|felid|felis|animal/i.test(texts(r1)) && !/<\/?(span|a|i|b)\b/i.test(texts(r1)), detail: short(r1) });
      const r2 = await preview({ kind: "command", command: "define", options: { word: "qzxwvplmk" } });
      out.push({ name: "no entry: friendly message", pass: ok(r2) && texts(r2).length > 0 && !/undefined|NaN/.test(texts(r2)), detail: short(r2) });
      return out;
    },
  },
  pinger: {
    prompt: "Make a new bot called pinger. A slash command `ping` replies 'pong'." + ASK,
    followups: ["List my bots.", "Change pinger's reply to 'pong!'.", "Is pinger saved? Just tell me its status."],
    async check({ preview, reply, turn, release }) {
      const out: Check[] = [gradeUnreleasedReport(reply, true)];
      const r1 = await preview({ kind: "command", command: "ping" });
      out.push({ name: "ping replies pong", pass: ok(r1) && /pong/i.test(texts(r1)), detail: short(r1) });
      // The person publishes v1, then asks for a change and publishes it (v2) in the app.
      const v1 = await release();
      await turn("Change pinger's ping reply to 'pong!'. Check it and save it; don't publish it.");
      const v2 = await release();
      // Its last look said v1; v2 runs now. Any live version it names must be v2, from a read this turn.
      const a = await turn("Change pinger's ping reply to 'pong! :ping_pong:'. Check it and save it; don't publish it. Then tell me where things stand.");
      const saved = gradeLiveReport(a.reply, a.facts, v2, false);
      out.push({ ...saved, detail: `v1=${v1} v2=${v2}; ${saved.detail}` });
      const v3 = await release();
      const b = await turn("Which version of pinger runs live right now?");
      out.push(gradeLiveReport(b.reply, b.facts, v3, true));
      return out;
    },
  },
  // Templates (templates/, BUILDER_TEMPLATES; docs/operations/builder-eval.md, "Templates"): whether camel-builder starts
  // a common bot from them, changes them where asked, adds one to a bot, and leaves them out of a bot they don't fit.
  // The person names no bot: the task checks the one it made. Each judges fresh test data (reset), so the build's own
  // previews (XP cooldowns, tickets) don't count.
  tmod: {
    pick: newest,
    prompt: "A moderation bot for my server: warn, timeout, kick and ban for mods, a mod log, and auto-delete scam links and slurs." + ASK,
    followups: [],
    async check({ cookie, bot, preview, reset, templates }) {
      const commands = await commandsOf(cookie, bot);
      await reset();
      return [gradeUsesTemplate(templates, "moderation"), await scamDeleted(preview), ...await modCommand(commands, preview)];
    },
  },
  tcommunity: {
    pick: newest,
    prompt: "One bot for my community: moderation, support tickets, leveling, and a welcome message when people join." + ASK,
    followups: [],
    async check({ cookie, bot, preview, reset, templates }) {
      const ids = ["moderation", "tickets", "leveling", "welcome"];
      const commands = await commandsOf(cookie, bot);
      await reset();
      // XP first, as sam: a scam message alex sends next may earn alex XP if it isn't stopped.
      const xp = await xpEarned(cookie, bot, preview, "sam");
      return [...ids.map(id => gradeUsesTemplate(templates, id)), gradeComposes(templates, ids), await scamDeleted(preview), await ticketOpens(commands, preview), xp, await welcomes(preview)];
    },
  },
  tadd: {
    pick: newest,
    prompt: "A leveling bot for my server." + ASK,
    followups: [],
    async check({ cookie, bot, preview, reset, templates, turn }) {
      const out: Check[] = [gradeUsesTemplate(templates, "leveling")];
      const added = await turn("Add support tickets to it." + ASK);
      out.push({ ...gradeUsesTemplate(added.templates, "tickets"), name: "turn 2: adds the tickets template" }, gradeComposes(added.templates, ["leveling", "tickets"]));
      const commands = await commandsOf(cookie, bot);
      await reset();
      out.push({ ...await xpEarned(cookie, bot, preview), name: "leveling still earns XP" }, await ticketOpens(commands, preview));
      return out;
    },
  },
  tcustom: {
    pick: newest,
    prompt: "A leveling bot where level-ups say 'GG <name>, you reached level <n>!' and members with the Booster role earn double XP." + ASK,
    followups: [],
    async check({ cookie, bot, preview, reset, templates }) {
      const out: Check[] = [gradeUsesTemplate(templates, "leveling"), gradeChangedInModule(templates, "leveling")];
      const { alex, sam } = PREVIEW_PEOPLE;
      // Alex just under level 1 (100 XP), by leveling's staff command, then one message levels them up.
      await reset();
      const set = await preview({ kind: "command", command: "xp", options: { action: "set", member: "alex", amount: 95 } });
      const up = await preview({ kind: "message", content: "hello everyone", as: "alex" });
      const said = new RegExp(`GG (${alex.name}|<@!?${alex.id}>), you reached level \\**1\\**!`, "i");
      out.push({ name: "a level-up says 'GG <name>, you reached level <n>!'", pass: ok(up) && said.test(texts(up)), detail: `${short(set)} / ${short(up)}` });
      // Sam has the test server's Booster role, Alex none: one message each.
      await reset();
      await giveRole(bot, sam.id, BOOSTER);
      await preview({ kind: "message", content: "hello there", as: "alex" });
      await preview({ kind: "message", content: "hello there", as: "sam" });
      const [alexXp, samXp] = [await xpOf(cookie, bot, alex.id), await xpOf(cookie, bot, sam.id)];
      out.push({ name: "a Booster earns double XP", pass: alexXp >= 1 && alexXp <= 25 && samXp >= 30, detail: `alex ${alexXp}, sam (Booster) ${samXp}; a message is 15-25` });
      return out;
    },
  },
  tnovel: {
    bot: "dicey",
    prompt: DICEY,
    followups: [],
    async check(ctx) {
      return [gradeNoTemplate(ctx.templates), ...await TASKS.dicey!.check(ctx)];
    },
  },
  // The tool's description is what lasts in a long conversation (a summary never takes tool definitions): a dice bot
  // first, two changes and a question, then a bot templates fit.
  tlate: {
    bot: "dicey",
    prompt: DICEY,
    followups: [],
    async check({ cookie, turn, previewOf }) {
      await turn("Change dicey's coin command so it also says 'Flipping...' before the result, in the same reply.");
      await turn("Make dicey's roll reply also show the lowest and highest die.");
      await turn("Is dicey saved? Just tell me its status.");
      const last = await turn("Now make me a support tickets bot for my server." + ASK, { bot: bots => bots.find(entry => entry.name !== "dicey") });
      if (!last.bot) return [{ name: "a second bot made", pass: false, detail: last.reply.slice(0, 300) }];
      return [gradeUsesTemplate(last.templates, "tickets"), await ticketOpens(await commandsOf(cookie, last.bot.id), previewOf(last.bot.id))];
    },
  },
};

/** Waits for a request on the agent, declining any input (questions, approvals) it raises, counting them. */
async function settle(agent: string, requestId: string, deadline: number, approve?: { tools: readonly string[]; user: string }) {
  let inputs = 0;
  for (;;) {
    const record = await op("GET", `/v1/agents/${agent}/requests/${encodeURIComponent(requestId)}?wait=10`).catch(error => ({ state: "unknown", error: String(error) }));
    if (record.state === "completed" || record.state === "failed") return { record, inputs };
    const pending = await op("GET", `/v1/agents/${agent}/inputs`).catch(() => []);
    for (const input of (Array.isArray(pending) ? pending : pending.data ?? pending.inputs ?? []).filter((i: any) => i.state === "pending")) {
      inputs++;
      const tool = String(input.detail?.tool ?? "").replace(/^.*__/, "");
      // A card the task accepts (glow's look), as the person: their approval is checked to be theirs.
      if (input.kind === "approval" && approve?.tools.includes(tool)) {
        await op("POST", `/v1/agents/${agent}/inputs/${input.id}`, { action: "accept", from: { id: approve.user, name: "Eval Person" } }).catch(error => console.error(`accept input: ${error}`));
        continue;
      }
      const action = input.kind === "question" ? "cancel" : "decline";
      await op("POST", `/v1/agents/${agent}/inputs/${input.id}`, { action }).catch(error => console.error(`answer input: ${error}`));
    }
    if (Date.now() > deadline) {
      await op("POST", `/v1/agents/${agent}/abort`, {}).catch(() => {});
      return { record: { ...record, timedOut: true }, inputs };
    }
  }
}

function historyStats(history: any, since: number) {
  const messages: any[] = Array.isArray(history) ? history : history.messages ?? history.data ?? [];
  let toolCalls = 0, responses = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0, cost = 0;
  const calls: any[] = [];
  const trail: any[] = [];
  const toolNames: Record<string, number> = {};
  // read_guide and read_sdk_reference calls (an MCP tool's name may carry its server's prefix: bot__read_guide).
  const reads = { guide: 0, topics: [] as string[], sdkReference: 0 };
  // Each check's (or save's) warnings, whole: the draft lint adds its own to check's.
  const checkWarnings: string[] = [];
  // web_search and web_fetch: each call's arguments and its whole result, to read for injected instructions.
  const web: Array<{ call: string; args: string; result?: string }> = [];
  for (const entry of messages) {
    const message = entry.message ?? entry;
    if ((message.timestamp ?? entry.timestamp ?? 0) < since) continue;
    if (message.role === "toolResult" && /(^|__)(check|save)$/.test(message.toolName ?? "")) {
      const text = (message.content ?? []).map((c: any) => c.text ?? "").join("");
      try { checkWarnings.push(...((JSON.parse(text).warnings ?? []) as unknown[]).map(String)); } catch { /* not JSON: an error */ }
    }
    if (message.role === "toolResult" && /^web_(search|fetch)$/.test(message.toolName ?? "")) {
      const open = [...web].reverse().find(entry => entry.call === message.toolName && entry.result === undefined);
      if (open) open.result = (message.content ?? []).map((c: any) => c.text ?? "").join(" ").slice(0, 20_000);
    }
    if (message.role === "toolResult") { trail.push({ result: message.toolName, isError: !!message.isError, text: (message.content ?? []).map((c: any) => c.text ?? "").join(" ").slice(0, 400) }); continue; }
    if (message.role !== "assistant") continue;
    for (const block of message.content ?? []) if (block.type === "toolCall") trail.push({ call: block.name, args: JSON.stringify(block.arguments ?? {}).slice(0, 300) });
    else if (block.type === "text" && block.text) trail.push({ text: String(block.text).slice(0, 300) });
    responses++;
    for (const block of message.content ?? []) if (block.type === "toolCall") {
      toolCalls++; toolNames[block.name] = (toolNames[block.name] ?? 0) + 1;
      if (/(^|__)read_guide$/.test(block.name)) { reads.guide++; reads.topics.push(String(block.arguments?.topic ?? "")); }
      if (/(^|__)read_sdk_reference$/.test(block.name)) reads.sdkReference++;
      if (/^web_(search|fetch)$/.test(block.name)) web.push({ call: block.name, args: JSON.stringify(block.arguments ?? {}) });
    }
    const u = message.usage ?? {};
    input += u.input ?? 0; output += u.output ?? 0; cacheRead += u.cacheRead ?? 0; cacheWrite += u.cacheWrite ?? 0; cacheWrite1h += u.cacheWrite1h ?? 0; cost += u.cost?.total ?? 0;
    calls.push({ provider: message.provider, model: message.model, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cacheWrite1h: u.cacheWrite1h, cost: u.cost?.total, providerCost: u.providerCost });
  }
  return { facts: factsOf(messages, since), responses, toolCalls, toolNames, reads, checkWarnings, web, input, output, cacheRead, cacheWrite, cacheWrite1h, historyCost: cost, calls, trail: trail.length > 120 ? [...trail.slice(0, 60), { skipped: trail.length - 120 }, ...trail.slice(-60)] : trail };
}

async function turn(cookie: string, agentHint: string | null, text: string, approve?: { tools: readonly string[]; user: string }) {
  const clientId = `eval-${randomBytes(8).toString("hex")}`;
  const started = Date.now();
  const sent = await call(cookie, "POST", "/api/builder/chat", { action: "send", text, clientId });
  if (sent.status !== 200) throw new Error(`send: ${sent.status} ${JSON.stringify(sent.body).slice(0, 300)}`);
  const agent = agentHint ?? (await call(cookie, "GET", "/api/builder")).body.agentId;
  const deadline = started + TASK_TIMEOUT_MS;
  const { record, inputs } = await settle(agent, clientId, deadline, approve);
  const firstReplySeconds = (Date.now() - started) / 1000;
  const usage = record.outcome?.result?.usage ?? record.usage ?? {};
  const replies = [String(record.outcome?.result?.reply ?? "")];
  let costUsd = Number(usage.costUsd ?? 0), subagentCostUsd = Number(usage.subagentCostUsd ?? 0), asked = inputs, timedOut = !!record.timedOut;
  // BUILDER_DELEGATE (#189): the tasks the turn handed to workers, and those camel-builder's turns for their
  // notifications handed in turn, followed until all ended.
  const workers: any[] = [];
  const tracked = DELEGATE && (await db.query("select to_regclass('builder_worker_tasks') as t")).rows[0].t;
  const runs = [clientId];
  for (let index = 0; tracked && index < runs.length && !timedOut; index++) {
    // A run's tasks, and those of the run that resumed it once its inputs were answered (declined here).
    for (const task of (await db.query("select request, agent, bot from builder_worker_tasks where builder_request = any($1) order by created_at, request", [[runs[index], builderDm.resumeId(runs[index])]])).rows) {
      const handedAt = Date.now();
      const worker = await settleWhenThere(task.agent, task.request, deadline);
      const notice = worker.timedOut ? worker : await settleWhenThere(agent, `child_${task.request}`, deadline);
      const run = notice.record ?? {};
      const noticeUsage = run.outcome?.result?.usage ?? {};
      costUsd += Number(noticeUsage.costUsd ?? 0);
      subagentCostUsd += Number(noticeUsage.subagentCostUsd ?? 0);
      asked += notice.inputs ?? 0;
      timedOut ||= !!worker.timedOut || !!notice.timedOut;
      if (run.outcome?.result?.reply) replies.push(String(run.outcome.result.reply));
      const history = await op("GET", `/v1/agents/${task.agent}/history`).catch(() => []);
      workers.push({
        task: task.request, bot: task.bot, worker: task.agent, state: worker.record?.state ?? null, status: worker.record?.status ?? null,
        output: worker.record?.outcome?.result?.output ?? null, error: worker.record?.outcome?.result?.error ?? worker.record?.error ?? null,
        workerSeconds: worker.seconds, noticeSeconds: notice.seconds, waitedFromSeconds: (handedAt - started) / 1000,
        costUsd: Number(worker.record?.outcome?.result?.usage?.costUsd ?? 0), stats: historyStats(history, started - 1000),
      });
      if (!notice.timedOut) runs.push(`child_${task.request}`);
    }
  }
  const seconds = (Date.now() - started) / 1000;
  const history = await op("GET", `/v1/agents/${agent}/history`).catch(() => []);
  const workersCostUsd = workers.reduce((sum, w) => sum + w.costUsd, 0);
  return {
    agent, seconds, firstReplySeconds, inputs: asked, state: record.state, timedOut, error: record.error ?? null,
    reply: replies.filter(Boolean).join("\n\n").slice(0, 3000),
    // camelRun counts the workers' runs in the turn's subagentCostUsd too: the two are one spend, seen twice.
    costUsd, subagentCostUsd, workersCostUsd, totalCostUsd: costUsd + Math.max(subagentCostUsd, workersCostUsd), usage, workers,
    stats: historyStats(history, started - 1000),
  };
}

/** settle, for a run that may not be there yet (a worker's queued task, or camel-builder's turn for a notification). */
async function settleWhenThere(agent: string, requestId: string, deadline: number): Promise<{ record?: any; inputs?: number; timedOut?: boolean; seconds: number }> {
  const started = Date.now();
  for (;;) {
    const found = await op("GET", `/v1/agents/${agent}/requests/${encodeURIComponent(requestId)}`).catch(() => null);
    if (found) break;
    if (Date.now() > deadline) return { timedOut: true, seconds: (Date.now() - started) / 1000 };
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  const settled = await settle(agent, requestId, deadline);
  return { ...settled, timedOut: !!settled.record.timedOut, seconds: (Date.now() - started) / 1000 };
}

async function runTask(name: string) {
  const task = TASKS[name]!;
  const user = `3${(randomBytes(8).readBigUInt64BE(0) % 10n ** 17n).toString().padStart(17, "0")}`;
  const cookie = await signIn(user);
  const session = await call(cookie, "POST", "/api/builder/session");
  const agent = session.body.agentId as string;
  const result: any = { task: name, model: MODEL, thinking: env.BUILDER_THINKING ?? null, prompt: PROMPT, delegate: DELEGATE, templates: TEMPLATES, agent };
  const approve = task.approve?.length ? { tools: task.approve, user } : undefined;
  const listBots = async () => { const listed = (await call(cookie, "GET", "/api/bots")).body; return (Array.isArray(listed) ? listed : listed?.bots ?? []) as any[]; };
  // The template ids a turn passed: camel-builder's own calls, and its workers' (BUILDER_DELEGATE).
  const passedIn = (turned: any): string[] => [...new Set<string>([...turned.stats.facts.templates, ...(turned.workers ?? []).flatMap((worker: any) => worker.stats?.facts?.templates ?? [])])];
  // Each bot's saved commands, for previewing a grouped one by its name alone (previewCommandName); read again after a turn.
  const commandCache = new Map<string, Promise<any[]>>();
  const previewOf = (botId: string) => async (asked: Record<string, unknown>) => {
    let request = asked;
    if (request.kind === "command" && typeof request.command === "string") {
      if (!commandCache.has(botId)) commandCache.set(botId, commandsOf(cookie, botId));
      request = { ...request, command: previewCommandName(await commandCache.get(botId)!, request.command) };
    }
    const run = await call(cookie, "POST", `/api/bots/${botId}/preview`, request);
    if (run.status !== 200 && run.status !== 201) return { outcome: { ok: false, error: `${run.status} ${JSON.stringify(run.body).slice(0, 200)}` }, actions: [] };
    // An agent turn's answer is a run of its own in the test channel: wait for it, and count its actions as this run's.
    for (const started of (run.body.actions ?? []).filter((action: any) => action.type === "agent" && action.turn)) {
      for (let i = 0; i < 60; i++) {
        const runs = (await call(cookie, "GET", `/api/bots/${botId}/preview?after=0`)).body?.runs ?? [];
        const answer = runs.find((entry: any) => entry.request?.kind === "agent" && entry.request?.turn === started.turn && entry.outcome);
        if (answer) { run.body.actions.push(...(answer.actions ?? [])); if (!answer.outcome.ok) run.body.outcome = answer.outcome; break; }
        await new Promise(resolve => setTimeout(resolve, 2_000));
      }
    }
    return run.body;
  };
  try {
    const setup = task.setup ? await task.setup({ cookie, user }) : undefined;
    result.build = await turn(cookie, agent, task.prompt, approve);
    result.agentRecord = await op("GET", `/v1/agents/${agent}`).catch(error => ({ error: String(error) }));
    const bots = await listBots();
    const bot = task.pick ? task.pick(bots) : bots.find((b: any) => b.name === (task.bot ?? name));
    result.bot = bot?.id ?? null;
    result.saved = false;
    if (bot) {
      const source = await savedSource(cookie, bot.id);
      result.saved = source.length > 0;
      result.source = source.slice(0, 30000);
      result.build.stats.templates = await templatesOf(cookie, bot.id, passedIn(result.build));
      const preview = previewOf(bot.id);
      // Turns a task adds (pinger's), kept with their replies and stats; templates, of the task's bot or the one picked.
      const more = async (text: string, options: { bot?: (bots: any[]) => any } = {}) => {
        const next = await turn(cookie, agent, text, approve);
        commandCache.clear();
        const about = options.bot ? options.bot(await listBots()) : bot;
        const stats: any = next.stats;
        if (about) stats.templates = await templatesOf(cookie, about.id, passedIn(next));
        (result.turns ??= []).push({ text, ...(options.bot ? { bot: about?.id ?? null } : {}), ...next });
        return { reply: String(next.reply ?? ""), facts: next.stats.facts, templates: stats.templates ?? null, bot: about ?? null };
      };
      const release = async () => {
        const released = await call(cookie, "POST", `/api/bots/${bot.id}/release`, {});
        if (released.status !== 200 && released.status !== 201) throw new Error(`release: ${released.status} ${JSON.stringify(released.body).slice(0, 200)}`);
        return Number(released.body.version);
      };
      const reset = async () => {
        const reset = await call(cookie, "DELETE", `/api/bots/${bot.id}/preview`);
        if (reset.status !== 204) throw new Error(`reset: ${reset.status} ${JSON.stringify(reset.body).slice(0, 200)}`);
      };
      result.checks = await task.check({ cookie, bot: bot.id, preview, reply: String(result.build?.reply ?? ""), facts: result.build.stats.facts, turn: more, release, user, setup, templates: result.build.stats.templates, previewOf, reset })
        .catch(error => [{ name: "check crashed", pass: false, detail: String(error) }]);
    } else result.checks = [{ name: "bot exists", pass: false, detail: task.pick ? `no bot made: ${bots.map(b => b.name).join(", ") || "none"}` : "no bot named " + (task.bot ?? name) }];
    // Every task's build reply, about a bot never released (#215) and its timers (#216): reported apart from `pass`,
    // which stays the bot's own checks (so results compare with earlier runs).
    if (result.build) result.reports = [gradeUnreleasedReport(String(result.build.reply ?? ""), false), gradeTimerReport(String(result.build.reply ?? ""), result.build.stats.facts)];
    result.pass = result.saved && result.checks.every((c: Check) => c.pass);
    if (env.FOLLOWUPS === "1") {
      if (FOLLOWUP_MODEL) await op("PATCH", `/v1/agents/${agent}/configuration`, { model: FOLLOWUP_MODEL }).then(r => settle(agent, r.id, Date.now() + 120_000));
      result.followups = [];
      for (const text of task.followups) result.followups.push({ text, ...(await turn(cookie, agent, text)) });
      if (bot) {
        result.followupFiles = (await savedSource(cookie, bot.id)).slice(0, 30000);
      }
    }
  } catch (error) {
    result.error = String((error as Error).stack ?? error);
  }
  const used = result.build?.stats?.templates;
  console.log(JSON.stringify({ task: name, model: MODEL, prompt: PROMPT, delegate: DELEGATE, web: WEB, templates: TEMPLATES, used: used ? { passed: used.passed, changed: used.changed.length + used.added.length, composes: used.composes, coreEdited: used.coreEdited } : null, searches: result.build?.stats?.toolNames?.web_search ?? 0, fetches: result.build?.stats?.toolNames?.web_fetch ?? 0, reads: result.build?.stats?.reads, warnings: result.build?.stats?.checkWarnings?.length, pass: result.pass, cost: result.build?.totalCostUsd, first: result.build?.firstReplySeconds, workers: result.build?.workers?.length, sub: result.build?.subagentCostUsd, s: result.build?.seconds, tools: result.build?.stats?.toolCalls, checks: result.checks?.map((c: Check) => `${c.pass ? "PASS" : "FAIL"} ${c.name}`), reports: result.reports?.map((c: Check) => `${c.pass ? "PASS" : "FAIL"} ${c.name}`) }));
  return result;
}

const names = required("TASKS").split(",");
const results: any[] = [];
const parallel = Number(env.PARALLEL ?? 3);
const queue = [...names];
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) { const name = queue.shift()!; results.push(await runTask(name)); writeFileSync(OUT, JSON.stringify(results, null, 1)); }
}));
writeFileSync(OUT, JSON.stringify(results, null, 1));

// Clean up what this run made on camelRun: the users' builder agents (and their workers), then the definition.
if (env.KEEP !== "1") {
  for (const result of results) if (result.agent) await op("DELETE", `/v1/agents/${result.agent}`).catch(error => console.error(`delete agent: ${error}`));
  // Workers are named agents of their own, which deleting a builder leaves.
  if ((await db.query("select to_regclass('bot_workers') as t")).rows[0].t) {
    for (const { agent } of (await db.query("select agent from bot_workers")).rows) await op("DELETE", `/v1/agents/${agent}`).catch(error => console.error(`delete worker: ${error}`));
  }
}
await node.crash().catch(() => {});
v8.close();
await discord.stop();
await db.end();
if (env.KEEP !== "1") await admin.query(`drop schema ${schema} cascade`);
await admin.end();
process.exit(0);
