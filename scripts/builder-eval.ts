// Native v2 camel-builder eval. Each fake person builds through their builder and the bot's manager
// on the eval tenant (EVAL_TENANT, default camel-bots-eval). Grade the saved code with real previews.
// Production settings and the fresh-user budget are the defaults. MODEL, MANAGER_MODEL,
// BUILDER_DAILY_USD, prompt/tool variants and EVAL_ENV are explicit overrides. PROFILE=checkout
// uses this checkout's Worker settings. PROFILE=recorded uses the snapshot. KEEP=1 retains
// the schema, agents, repos and definitions after the run.
//
//   PUBLIC_URL=https://<tunnel> PORT=18741 TASKS=smoke OUT=results.json node --experimental-strip-types scripts/builder-eval.ts
//
// The Activity setup tasks (ascamel, asown, assecret, aswhat, asnopage: scripts/builder-eval-activity-setup.ts) make the
// person's bot first; asown's setup card (a url input) is finished and accepted as the person. SHARED_ACTIVITY=off
// turns Camel's app's Activities off.
// SHARED=1 pre-creates and shares the task's bot. PARALLEL, TASK_TIMEOUT_MS, FOLLOWUPS and
// FOLLOWUP_MODEL also apply to the template and Discord Activity tasks.
if (process.argv.includes("--offline")) { const { main } = await import("./builder-eval-offline.ts"); await main(); process.exit(0); }

import { activeModel } from "../src/app/model-selection.ts";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { FREE_TIER } from "../src/shared/free-tier.ts";
import type { Answers, BriefRow, BriefState } from "./builder-eval-v2.ts";
import type { Check, Task } from "./builder-eval-tasks.ts";

const env = process.env;
const required = (name: string) => env[name] || (() => { throw new Error(`Set ${name}`); })();
if (env.CAMELRUN_API_KEY !== undefined) console.warn("CAMELRUN_API_KEY is retired and ignored. Use the eval v2 tenant.");
const publicUrl = required("PUBLIC_URL");
if (new URL(publicUrl).origin === "https://bots.camelai.com") throw new Error("PUBLIC_URL must identify the eval tunnel");
const port = Number(required("PORT"));
const OUT = required("OUT");
const names = required("TASKS").split(",").map(name => name.trim());
const SHARED = env.SHARED === "1", FOLLOWUP_MODEL = env.FOLLOWUP_MODEL && activeModel(env.FOLLOWUP_MODEL);
const TASK_TIMEOUT_MS = Number(env.TASK_TIMEOUT_MS ?? 20 * 60_000);
const parallel = Number(env.PARALLEL ?? 3);
if (!Number.isInteger(parallel) || parallel < 1) throw new Error("PARALLEL must be a positive integer");
if (!Number.isSafeInteger(TASK_TIMEOUT_MS) || TASK_TIMEOUT_MS <= 0) throw new Error("TASK_TIMEOUT_MS must be positive");
const builderDailyUsd = env.BUILDER_DAILY_USD === undefined ? undefined : Number(env.BUILDER_DAILY_USD);
if (builderDailyUsd !== undefined && !(Number.isFinite(builderDailyUsd) && builderDailyUsd > 0)) throw new Error("BUILDER_DAILY_USD must be positive");

// The profile's product parsers also load preview.ts. Greeter's roles must be set first.
process.env.PREVIEW_EVAL_ROLES = "1";
const { productionProfile, variantOverrides, evalProductOptions, applyEvalProcessEnv } = await import("./builder-eval-profile.ts");
const profile = await productionProfile({ mode: env.PROFILE, allowDrift: env.ALLOW_DRIFT === "1" });
applyEvalProcessEnv(profile);
const product = evalProductOptions(profile, variantOverrides(env));
const { loadEvalTenant, guardTenant, followTurn, runFollowups, turnHistory, agentState, changeModel, cleanupRun } = await import("./builder-eval-v2.ts");
const tenant = await loadEvalTenant(env);
const me = await guardTenant(tenant, { expectedName: env.EVAL_TENANT });
// The tenant's own money. Out of it, camelRun answers 402 and every brief is refused with the person's day-used words
// (bot-managers.ts), which would read as the fake person's budget: stop here instead.
if (typeof me.balanceUsd === "number" && me.balanceUsd <= 0) throw new Error(`The eval tenant has no credits left (${me.balanceUsd} USD): camelRun tops it up`);
const config = product.options.camelRun;
const { builderPrompt: PROMPT, builderWeb: WEB, builderTemplates: TEMPLATES } = config;
const MODEL = config.builderV2Model ?? null;
const models = { builder: MODEL, manager: config.managerV2Model ?? MODEL, bot: config.botModel ?? null };
const dailyUsd = builderDailyUsd ?? config.builderLimits.dailyUsd;
const budget = { dailyUsd, freshUserDailyUsd: dailyUsd === FREE_TIER.builderDailyUsd ? FREE_TIER.firstDaysDailyUsd : dailyUsd,
  firstDays: FREE_TIER.firstDays, gptCostMultiplier: product.options.gptCostMultiplier };
const overrides = { ...product.overrides, ...(builderDailyUsd !== undefined ? { BUILDER_DAILY_USD: env.BUILDER_DAILY_USD } : {}),
  ...(env.FOLLOWUPS === "1" && FOLLOWUP_MODEL ? { FOLLOWUP_MODEL } : {}) };
const metadata = { profile: { source: profile.source, worker: profile.worker, readAt: profile.readAt, drift: profile.drift },
  runtime: "v2", prompt: PROMPT, models, budget, overrides, forced: product.forced, tenantBalanceUsd: me.balanceUsd ?? null };
console.log(JSON.stringify(metadata));

const { startEvalNode } = await import("./builder-eval-node.ts");
const { BuilderApprovals } = await import("../src/app/builder-approvals.ts");
const { signIn: signInAt } = await import("../tests/signin.ts");
const { PREVIEW_PEOPLE } = await import("../src/api/bots.ts");
const { botPermissions, permissionNames } = await import("../src/discord/install.ts");
const { alarmDueIn, gradeAlarmType, gradeLiveReport, gradePermissionReport, gradeSetupReport, gradeTimerReport, gradeUnreleasedReport, templateStats } = await import("./builder-eval-grade.ts");
const { ASK, buttons, dicey, has, ok, previewer, short, templateTasks, texts } = await import("./builder-eval-tasks.ts");
const { activityTasks, activityUse } = await import("./builder-eval-activity.ts");
// The Activity setup tasks (ascamel, asown, assecret, aswhat, asnopage), the bots they make first, and the calls they read.
const { activitySetupTasks, draftSaver, toolCallsOf } = await import("./builder-eval-activity-setup.ts");
const { templateFiles, readCatalog } = await import("../src/templates/assemble.ts");
const catalogModules = readCatalog().filter(entry => entry.kind === "module").map(entry => entry.id);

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
  templateStats(await savedFiles(cookie, bot), passed, templateFiles, catalogModules);
/** The count in a `warnings` reply: its first small number once mentions are gone, 0 for "no warnings", else NaN. */
const warningCount = (text: string) => {
  const plain = text.replace(/<[@#&!]+\d+>/g, "");
  const number = (plain.match(/\b\d{1,4}\b/) ?? [])[0];
  return number !== undefined ? Number(number) : /\b(no|zero|none|clean)\b/i.test(plain) ? 0 : NaN;
};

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

const TASKS: Record<string, Task> = {
  smoke: {
    prompt: "Make a new bot called smoke. A slash command `ping` replies 'pong'." + ASK,
    followups: [],
    async check({ preview, bot, user, build }) {
      const ping = await preview({ kind: "command", command: "ping" });
      const { rows: [route] } = await db.query("select runtime, v2_agent from builder_agents where owner = $1", [user]);
      return [
        { name: "ping replies pong", pass: ok(ping) && /pong/i.test(texts(ping)), detail: short(ping) },
        { name: "camel-builder is a v2 builder", pass: route?.runtime === "v2" && !!route.v2_agent, detail: route?.v2_agent ?? "missing" },
        { name: "the code went through the bot's manager", pass: !!build?.briefs.some((brief: { bot: string; status: string | null }) => brief.bot === bot && brief.status === "completed"), detail: `${build?.briefs.length ?? 0} briefs` },
        { name: "history read", pass: !!build && build.stats.responses > 0 && build.stats.toolCalls > 0, detail: `${build?.stats.responses} responses, ${build?.stats.toolCalls} tools` },
        { name: "cost recorded", pass: (build?.totalCostUsd ?? 0) > 0, detail: `USD ${build?.totalCostUsd}` },
      ];
    },
  },
  dicey,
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
  ...templateTasks({ call }),
  ...activityTasks(ASK),
  ...activitySetupTasks({
    // The node starts after TASKS is built (an unknown task fails first): reach its db and apps at call time.
    call, publicUrl,
    db: { query: (sql: string, params?: unknown[]) => db.query(sql, params) },
    apps: { add: partial => apps.add(partial) },
    // As camel-builder's save: the node's Bots (taken at a person's first bot read, which this makes sure of).
    saveCode: async (person, bot, files) => {
      if (!botsApi()) await call(person.cookie, "GET", `/api/bots/${bot.id}/files`);
      await saveDraft(bot, files, person.user);
    },
    // src/discord/apps.ts seals a client secret under `<app>:client-secret`.
    seal: (application, secret) => vault.seal(`${application}:client-secret`, secret),
  }),
};

async function turn(cookie: string, agent: string, owner: string, text: string, answers?: Answers) {
  const clientId = `eval-${randomBytes(8).toString("hex")}`;
  const started = Date.now();
  const sent = await call(cookie, "POST", "/api/builder/chat", { action: "send", text, clientId });
  if (sent.status !== 200) throw new Error(`send: ${sent.status} ${JSON.stringify(sent.body).slice(0, 300)}`);
  const sentAt = Date.now();
  const followed = await followTurn({
    tenant, owner, builderAgent: agent, clientId, deadline: started + TASK_TIMEOUT_MS, answers,
    approvals: new BuilderApprovals(db),
    briefsFor: async ids => (await db.query<BriefRow>(
      "select id, bot, agent, request, notice from manager_briefs where builder_request = any($1) and builder_agent = $2 order by created_at, id", [ids, agent])).rows,
    briefState: async id => (await db.query<BriefState>(
      `select state, status, v2_run_id, created_at, ended_at, coalesce(error, output->>'error', output->>'note') as reason
       from manager_briefs where id = $1 and builder_agent = $2`, [id, agent])).rows[0]!,
    openManagers: async () => (await db.query<{ agent: string }>(
      "select distinct agent from manager_briefs where builder_agent = $1 and state in ('pending', 'sent')", [agent])).rows.map(row => row.agent),
    // Pending briefs first: stopping one dispatches the bot's next pending brief, so none may be left to dispatch
    // when the sent one is undone. As the person, through the chat's own Stop (POST /api/builder/briefs/:brief/stop).
    stopOpenBriefs: async () => {
      const errors: string[] = [];
      const { rows } = await db.query<{ id: string }>(
        "select id from manager_briefs where builder_agent = $1 and state in ('pending', 'sent') order by state = 'sent', created_at, id", [agent]);
      for (const { id } of rows) {
        const stopped = await call(cookie, "POST", `/api/builder/briefs/${encodeURIComponent(id)}/stop`);
        if (stopped.status !== 204 && stopped.status !== 404) errors.push(`stop ${id}: HTTP ${stopped.status}`);
      }
      return errors;
    },
  });
  const seconds = (Date.now() - started) / 1000;
  const { briefs, stats: builderStats, facts, messages } = await turnHistory({ tenant, agentId: agent, owner, followed, since: started });
  // The setup tasks read request_activity_setup's and work_on_bot's calls whole (scripts/builder-eval-activity-setup.ts).
  const stats = { ...builderStats, activitySetup: toolCallsOf(messages) };
  const first = followed.runs[0];
  return { ...followed, briefs, stats, facts, agent, startedAt: started, seconds, firstReplySeconds: followed.firstReplySeconds + (sentAt - started) / 1000,
    state: first?.status, error: followed.runs.find(run => run.error)?.error ?? briefs.find(brief => brief.error)?.error ?? null, reply: followed.replies.filter(Boolean).join("\n\n"), workingPreviewSeconds: null as number | null };
}

async function runTask(name: string) {
  const task = TASKS[name]!;
  const user = `3${(randomBytes(8).readBigUInt64BE(0) % 10n ** 17n).toString().padStart(17, "0")}`;
  const result: any = { task: name, ...metadata, model: MODEL, templates: TEMPLATES, shared: SHARED };
  try {
    const cookie = await signIn(user);
    const session = await call(cookie, "POST", "/api/builder/session");
    if (session.status !== 200 || !session.body.agentId) throw new Error(`builder session: HTTP ${session.status}, missing v2 builder`);
    const agent = session.body.agentId as string;
    result.agent = agent;
    const listBots = async () => { const listed = (await call(cookie, "GET", "/api/bots")).body; return (Array.isArray(listed) ? listed : listed?.bots ?? []) as any[]; };
    // Each bot's saved commands, for previewing a grouped one by its name alone. Read again after a turn.
    const commandCache = new Map<string, Promise<any[]>>();
    const previewOf = previewer(call, cookie, commandCache);
    const setup = task.setup ? await task.setup({ cookie, user }) : undefined;
    // The approvals a task accepts, and a url input (a card that opens a page) it finishes as the person would (asown's).
    const answers = { tools: task.approve, ...(task.answerUrl ? { url: (input: any) => task.answerUrl!(input, { cookie, user, setup }) } : {}) };
    // SHARED=1: the task's bot made and shared first, and the prompt sent about it, as the bot page's Build does.
    const botName = task.bot ?? name;
    if (SHARED) {
      const created = await call(cookie, "POST", "/api/bots", { name: botName, description: task.prompt.slice(0, 100) });
      if (created.status !== 201) throw new Error(`create: ${created.status} ${JSON.stringify(created.body).slice(0, 200)}`);
      const made = created.body.id as string;
      const shared = await call(cookie, "PUT", `/api/bots/${made}/sharing`);
      if (shared.status !== 200) throw new Error(`share: ${shared.status} ${JSON.stringify(shared.body).slice(0, 200)}`);
    }
    result.build = await turn(cookie, agent, user, SHARED ? `@${botName} ${task.prompt}` : task.prompt, answers);
    result.replies = result.build.replies;
    let timedOut = result.build.timedOut;
    if (env.FOLLOWUPS === "1" && timedOut) result.followupsSkipped = "Previous turn timed out.";
    result.agentRecord = await agentState({ tenant }, agent);
    const bots = await listBots();
    const bot = task.pick ? task.pick(bots) : bots.find((b: any) => b.name === botName);
    if (bot) {
      // The builder's preview tool records actor 'builder' for managers too (and links the seq to their brief).
      const { rows: [previewed] } = await db.query(
        "select min(at) as at from preview_runs where bot = $1 and actor = 'builder' and kind = 'run' and at >= $2 and (outcome ->> 'ok')::boolean",
        [bot.id, new Date(result.build.startedAt)]);
      if (previewed?.at) result.build.workingPreviewSeconds = (previewed.at.getTime() - result.build.startedAt) / 1000;
    }
    result.bot = bot?.id ?? null;
    result.saved = false;
    if (bot) {
      const source = await savedSource(cookie, bot.id);
      result.saved = source.length > 0;
      result.source = source.slice(0, 30000);
      result.build.stats.templates = await templatesOf(cookie, bot.id, result.build.facts.templates);
      const preview = previewOf(bot.id);
      // Turns a task adds (pinger's), kept with their replies and stats; templates, of the task's bot or the one picked.
      const more = async (text: string, options: { bot?: (bots: any[]) => any } = {}) => {
        if (timedOut) throw new Error("Skipped task turn after a timeout.");
        const next = await turn(cookie, agent, user, text, answers);
        timedOut = next.timedOut;
        commandCache.clear();
        const about = options.bot ? options.bot(await listBots()) : bot;
        const stats: any = next.stats;
        if (about) stats.templates = await templatesOf(cookie, about.id, next.facts.templates);
        (result.turns ??= []).push({ text, ...(options.bot ? { bot: about?.id ?? null } : {}), ...next });
        return { reply: String(next.reply ?? ""), facts: next.facts, templates: stats.templates ?? null, bot: about ?? null };
      };
      const release = async () => {
        const released = await call(cookie, "POST", `/api/bots/${bot.id}/release`, {});
        if (released.status !== 200 && released.status !== 201) throw new Error(`release: ${released.status} ${JSON.stringify(released.body).slice(0, 200)}`);
        return Number(released.body.version);
      };
      const reset = async (id: string = bot.id) => {
        const reset = await call(cookie, "DELETE", `/api/bots/${id}/preview`);
        if (reset.status !== 204) throw new Error(`reset: ${reset.status} ${JSON.stringify(reset.body).slice(0, 200)}`);
      };
      // The activity tasks': the saved code, its check, and preview_ui on it (Bots.previewUi, as camel-builder's tool calls it).
      const files = () => savedFiles(cookie, bot.id);
      const checked = async () => (await call(cookie, "POST", `/api/bots/${bot.id}/check`)).body;
      const ui = async (as: "owner" | "manager" | "member", page?: string) => {
        const bots = botsApi();
        if (!bots) throw new Error("preview_ui: the node's Bots were not reached");
        return bots.previewUi({ id: user, name: "Eval Person" }, bot.id, { as, ...(page ? { page } : {}) }, { files: await files(), problems: [], ignored: [] });
      };
      const ctx = { cookie, build: result.build, bot: bot.id, preview, reply: String(result.build?.reply ?? ""), facts: result.build.facts, turn: more, release, user, setup, templates: result.build.stats.templates, previewOf, reset, files, check: checked, ui };
      result.checks = await task.check(ctx).catch(error => [{ name: "check crashed", pass: false, detail: String(error) }]);
      // How the build used Activities, for every task; and the task's own report checks, kept apart from `pass`.
      result.activity = { ...activityUse(await files().catch(() => ({}))), reads: result.build.stats.activityReads };
      if ("reports" in task && typeof task.reports === "function") result.taskReports = await task.reports(ctx).catch((error: unknown) => [{ name: "report crashed", pass: false, detail: String(error) }]);
      // The setup tasks' record: the bot and app they made, the app's Activity columns now, the setup calls and cards.
      if ("record" in task && typeof task.record === "function") result.record = await task.record(ctx).catch((error: unknown) => ({ error: String(error) }));
    } else result.checks = [{ name: "bot exists", pass: false, detail: task.pick ? `no bot made: ${bots.map(b => b.name).join(", ") || "none"}` : "no bot named " + (task.bot ?? name) }];
    // Every task's build reply, about a bot never released (#215) and its timers (#216): reported apart from `pass`,
    // which stays the bot's own checks (so results compare with earlier runs). Not for a bot the setup released: there a
    // live version is true.
    if (result.build) result.reports = [...(task.released ? [] : [gradeUnreleasedReport(String(result.build.reply ?? ""), false)]), gradeTimerReport(String(result.build.reply ?? ""), result.build.facts), ...(result.taskReports ?? [])];
    result.pass = !timedOut && result.saved && result.checks.every((c: Check) => c.pass);
    if (env.FOLLOWUPS === "1") {
      result.followups = [];
      result.followupsSkipped = await runFollowups(timedOut, task.followups, async text => {
        const next = await turn(cookie, agent, user, text, answers);
        result.followups.push({ text, ...next });
        return next;
      }, FOLLOWUP_MODEL ? () => changeModel({ tenant }, agent, FOLLOWUP_MODEL, result.agentRecord.model) : undefined);
      if (bot && !result.followupsSkipped) {
        result.followupFiles = (await savedSource(cookie, bot.id)).slice(0, 30000);
      }
    }
  } catch (error) {
    result.pass = false;
    result.error = String((error as Error).stack ?? error);
  }
  const used = result.build?.stats?.templates;
  const turns = [result.build, ...(result.turns ?? []), ...(result.followups ?? [])].filter(Boolean);
  result.stopped = turns.find(turn => turn.stopped)?.stopped;
  console.log(JSON.stringify({ task: name, timedOut: result.build?.timedOut, error: result.error, stopped: result.stopped ?? null, model: MODEL, prompt: PROMPT, shared: SHARED, web: WEB, templates: TEMPLATES, used: used ? { passed: used.passed, changed: used.changed.length + used.added.length, composes: used.composes, coreEdited: used.coreEdited } : null, searches: result.build?.stats?.toolNames?.web_search ?? 0, fetches: result.build?.stats?.toolNames?.web_fetch ?? 0, reads: result.build?.stats?.reads, warnings: result.build?.stats?.checkWarnings?.length, pass: result.pass, cost: result.build?.totalCostUsd, first: result.build?.firstReplySeconds, preview: result.build?.workingPreviewSeconds, briefs: result.build?.briefs?.length, s: result.build?.seconds, tools: result.build?.stats?.toolCalls, checks: result.checks?.map((c: Check) => `${c.pass ? "PASS" : "FAIL"} ${c.name}`), reports: result.reports?.map((c: Check) => `${c.pass ? "PASS" : "FAIL"} ${c.name}`), cards: result.build?.inputLog?.map((i: any) => `${i.kind}${i.tool ? ` ${i.tool}` : ""}: ${i.action}`), activity: result.activity }));
  return result;
}

for (const name of names) if (!Object.hasOwn(TASKS, name)) throw new Error(`Unknown eval task: ${name}`);
// SHARED_ACTIVITY=off: Camel's app without Activities (production has them on since 2026-11-22).
const { db, apps, vault, base, botsApi, close } = await startEvalNode({ port, publicUrl, tenant, product, builderDailyUsd, sharedActivity: env.SHARED_ACTIVITY !== "off" });
// A setup task's code, saved as camel-builder's save does (scripts/builder-eval-activity-setup.ts, draftSaver).
const saveDraft = draftSaver(botsApi);
const results: any[] = [];
const writeResults = () => writeFileSync(OUT, JSON.stringify(results, null, 1));
const keep = env.KEEP === "1";
try {
  const queue = [...names];
  const jobs = await Promise.allSettled(Array.from({ length: parallel }, async () => {
    while (queue.length) {
      results.push(await runTask(queue.shift()!));
      writeResults();
    }
  }));
  for (const job of jobs) if (job.status === "rejected") throw job.reason;
} finally {
  if (keep) {
    await close({ keep });
  } else {
    const ids = { agents: [] as string[], repos: [] as string[] };
    const failed: string[] = [];
    try {
      const agents = await db.query<{ id: string }>(`
        select v2_agent as id from builder_agents where v2_agent is not null
        union select coalesce(v2_agent, agent) from bot_managers
        union select agent_id from bot_agents union select agent_id from preview_agents`);
      ids.agents = agents.rows.map(row => row.id);
      const repos = await db.query<{ repo_id: string }>("select repo_id from app_bots where repo_id is not null");
      ids.repos = repos.rows.map(row => row.repo_id);
    } catch (error) {
      failed.push(`Reading cleanup ids: ${error}`);
    }
    // Stop callbacks and background notices before deleting their remote targets. Keep
    // the DB ids in OUT until deletion succeeds so an interrupted cleanup can be retried.
    for (const result of results) result.cleanup = { pending: ids, publicUrl };
    try { writeResults(); } finally {
      try { await close({ keep }); } catch (error) { failed.push(String(error)); }
      const cleanup = await cleanupRun({ tenant, expectedName: env.EVAL_TENANT, publicUrl, ids });
      cleanup.failed.push(...failed);
      for (const result of results) result.cleanup = cleanup.failed.length ? { ...cleanup, ids, publicUrl } : cleanup;
      // What camelRun charged the eval tenant while this ran: the run's whole cost (other runs on the tenant meanwhile count too).
      const after = await guardTenant(tenant, { expectedName: env.EVAL_TENANT }).catch(() => null);
      const tenantSpentUsd = typeof me.balanceUsd === "number" && typeof after?.balanceUsd === "number" ? Number((me.balanceUsd - after.balanceUsd).toFixed(4)) : null;
      for (const result of results) result.tenantSpentUsd = tenantSpentUsd;
      console.log(JSON.stringify({ cleanup, tenantSpentUsd }));
      if (cleanup.failed.length) process.exitCode = 1;
      writeResults();
    }
  }
}
