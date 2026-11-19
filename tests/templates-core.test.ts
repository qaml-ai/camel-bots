// lib/core v4 (templates/lib/core/README.md): the bus, the module registry, raid mode, settingsChanged and Recheck, the
// General page (time zone, staff roles), each module's part of an event in its own transaction, failures shown in
// /settings, timers (sooner, the year check, busy retries), the sweep, and compose's merges (messageEvents, dmChat, the
// first agent, commands by group and the naming policy). Run through the real runtime with tests/template-harness.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { addModules, assembleTemplate, botTs, PAGES_CORE, pagesProblem, templateFiles, templatesCoreVersion, type CatalogEntry } from "../src/templates/assemble.ts";
import { planTemplate } from "../src/templates/draft.ts";
import { TEMPLATE } from "../src/api/bots.ts";
import { checkBot, checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { pagedTemplates } from "./templates-pages-rig.ts";
import { isDayBudget } from "../templates/lib/core/guard.ts";

test("daily budget checks prefer metadata and retain each template's legacy wording", () => {
  const legacy = /today's AI budget/i;
  assert.equal(isDayBudget({ message: "try again in a moment", limit: "day" }), true);
  assert.equal(isDayBudget(new Error("today's AI budget")), false, "without a fallback, only the field counts");
  assert.equal(isDayBudget(Object.assign(new Error("credit unavailable"), { limit: "day" }), legacy), true);
  assert.equal(isDayBudget({ code: "budget", message: "credit unavailable", limit: "day" }, legacy), true);
  assert.equal(isDayBudget({ code: "budget", message: "today's AI budget", limit: "turn" }, legacy), false);
  assert.equal(isDayBudget(new Error("today's AI budget"), legacy), true);
  assert.equal(isDayBudget({ code: "budget", message: "today's AI budget" }, legacy), true);
  assert.equal(isDayBudget(new Error("service unavailable"), legacy), false);
  assert.equal(isDayBudget(undefined, legacy), false);
});

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const logged = (run: Run, pattern: RegExp) => run.logs.filter(line => pattern.test(line));
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const bo = { id: IDS.bo, name: "Bo" };

/** A bot of catalog modules plus test modules of its own (lib/<id>/index.ts each), composed last in this order. */
async function withProbes(ids: string[], probes: Record<string, string>, edit: (files: Record<string, string>) => void = () => {}): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  const all: Record<string, string> = { ...files, "bot.ts": botTs([...modules, ...Object.keys(probes)]) };
  for (const [id, code] of Object.entries(probes)) all[`lib/${id}/index.ts`] = code;
  edit(all);
  return all;
}

// alpha: emits, listens, keeps a log table, uses General (staff, time zone), raid mode, timers, settingsChanged,
// Recheck, the sweep and the DM button.
const ALPHA = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "alpha", title: "Alpha", staff: true, timezone: true,
  settings: { channel: { kind: "channel", label: "Alpha channel" }, loud: { kind: "toggle", label: "Loud", default: false } },
  migrations: ["create table if not exists alpha_log (guild_id text not null, n integer primary key, what text not null)"],
  manifest: { dmChat: true, commands: [
    { name: "setup", group: "alpha", description: "Alpha's setup" },
    { name: "open", group: "alpha", description: "Ask for a ticket" },
    { name: "points", group: "alpha", description: "Emit points" },
    { name: "raid", group: "alpha", description: "Raid mode", options: [{ name: "action", description: "start, end, get", type: "string", required: true }, { name: "ms", description: "ms", type: "integer" }, { name: "force", description: "force", type: "boolean" }] },
    { name: "later", group: "alpha", description: "A timer", options: [{ name: "key", description: "key", type: "string", required: true }, { name: "ms", description: "ms", type: "number", required: true }, { name: "sooner", description: "sooner", type: "boolean" }, { name: "busy", description: "busy", type: "boolean" }] },
    { name: "staff", group: "alpha", description: "Is Bo staff" },
    { name: "level", group: "alpha", description: "Ada's level" },
  ] },
  async command(event, ctx, core) {
    const guild = event.guild ?? "";
    const say = (text: string) => ctx.reply({ content: text, ephemeral: true });
    if (event.name === "setup") return say("alpha setup, group " + event.group);
    if (event.name === "open") {
      const answers = await core.emit("tickets:open", { guild, user: event.user, type: "order", from: "alpha", ref: "order:1", heading: "From alpha", answers: [], answer: false });
      return say("answers " + JSON.stringify(answers));
    }
    if (event.name === "points") {
      const none = await core.emit("trivia:points", { guild, user: event.user.id, name: event.user.name, points: 5, reason: "round", players: 2, rank: 1 });
      const rows = await ctx.sql.query<{ what: string }>("select what from alpha_log order by n");
      return say("points " + none.length + " log " + rows.map(row => row.what).join(","));
    }
    if (event.name === "raid") {
      const action = String(event.options.action);
      if (action === "start") return say("start " + await core.raid.start(guild, { by: "alpha", reason: "a test", ms: Number(event.options.ms ?? 600000), force: event.options.force === true }));
      if (action === "end") return say("end " + await core.raid.end(guild, event.user.id));
      return say("get " + JSON.stringify(await core.raid.get(guild)));
    }
    if (event.name === "later") {
      await core.timers.set({ guild, kind: "ping", key: String(event.options.key), when: Number(event.options.ms) > 1e12 ? new Date(Number(event.options.ms)) : Number(event.options.ms), sooner: event.options.sooner === true, data: { busy: event.options.busy === true } });
      return say("set");
    }
    if (event.name === "staff") {
      const member = await ctx.discord.fetchMember(guild, "${IDS.bo}");
      return say("staff " + await core.isStaff(guild, "${IDS.bo}", member?.roles ?? []) + " zone " + await core.timezone(guild) + " roles " + (await core.staffRoles(guild)).length);
    }
    if (event.name === "level") return say("level " + JSON.stringify(await core.module("leveling")?.levelOf(guild, event.user.id)) + " tickets " + core.module("tickets"));
  },
  on: {
    "raid:started": (data, ctx, core) => { core.log("raid started by", data.by, data.reason); },
    "raid:ended": (data, ctx, core) => { core.log("raid ended by", data.by, data.quiet ? "quietly" : "by hand"); },
    "trivia:points": async (data, ctx) => { await ctx.sql.exec("insert into alpha_log (guild_id, what) values (?, ?)", data.guild, "alpha " + data.points); },
    "tickets:open": () => ({ refused: "alpha has no tickets" }),
    "leveling:level-up": (data, ctx, core) => { core.log("level up", data.name, data.from, data.level); },
  },
  async message(event, ctx, core) {
    // Counts every message, on purpose (a test log): it answers none.
    if (!event.guild) return;
    await ctx.sql.exec("insert into alpha_log (guild_id, what) values (?, ?)", event.guild, "alpha saw " + event.message.content);
    if (event.message.content === "alpha throws") throw new Error("alpha broke on purpose");
  },
  async interaction(event, ctx, core) { core.log("button", event.customId, event.dmOpened === true); },
  settingsChanged(guild, changed, ctx, core) { core.log("changed", changed.join(",")); },
  async recheck(guild, purpose, ctx, core) { core.log("rechecked", purpose); return "Alpha resumed " + purpose + "."; },
  async sweep(sweep, ctx, core) { core.log("swept", sweep.daily); },
  async timer(timer, ctx, core) {
    if ((timer.data as { busy?: boolean } | null)?.busy && !(await ctx.kv.get("busy-once"))) {
      await ctx.kv.set("busy-once", true);
      throw new Error("Discord POST /channels/1/messages is rate limited for 900 ms: not waited for, as the bot's other events are waiting their turn (try it again later)");
    }
    core.log("fired", timer.key);
  },
});`;

// beta: listens to the same events after alpha; writes then throws on demand; reads every message.
const BETA = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "beta", title: "Beta",
  migrations: ["create table if not exists beta_log (guild_id text not null, n integer primary key, what text not null)"],
  on: {
    "trivia:points": async (data, ctx) => {
      await ctx.sql.exec("insert into beta_log (guild_id, what) values (?, ?)", data.guild, "beta half done");
      throw new Error("beta's listener broke");
    },
    "tickets:open": () => ({ opened: { number: 7, channel: "${IDS.general}" } }),
    "raid:started": (data, ctx, core) => { core.log("beta saw the raid"); },
  },
  async message(event, ctx, core) {
    // Passive, a test log: answers nothing.
    if (!event.guild) return;
    await ctx.sql.exec("insert into beta_log (guild_id, what) values (?, ?)", event.guild, "beta saw " + event.message.content);
  },
});`;

test("the bus: listeners in compose order, in the emitter's event; answers come back; one that throws is undone, logged and counted, and the rest go on", { skip, timeout: 120_000 }, async () => {
  const files = await withProbes([], { alpha: ALPHA, beta: BETA });
  // The typed API checks as camel-builder's check does.
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings, []);
  const rig = await TemplateRig.start(files, pool);
  try {
    const opened = await rig.command("alpha open");
    ok(opened);
    assert.match(textOf(lastMessage(opened)), /answers \[\{"refused":"alpha has no tickets"\},\{"opened":\{"number":7,"channel":"200000000000000001"\}\}\]/);
    const points = await rig.command("alpha points");
    ok(points);
    // An event nobody answers gives nothing back; alpha's write stays, beta's (it threw) is undone.
    assert.match(textOf(lastMessage(points)), /points 0 log alpha 5$/);
    assert.deepEqual(rig.query("select what from beta_log"), []);
    assert.equal(logged(points, /\[beta\] on trivia:points failed: Error: beta's listener broke/).length, 1);
    // /settings says so, on the first page (beta has none of its own).
    const panel = await rig.command("settings");
    assert.match(textOf(lastMessage(panel)), /⚠️ \*\*Beta failed once today\*\* \(last <t:\d+:R>, in its on trivia:points\): beta's listener broke/);
    await rig.command("alpha points");
    assert.match(textOf(lastMessage(await rig.command("settings"))), /Beta failed 2 times today/);
  } finally { rig.close(); }
});

test("each module's part of an event is atomic: one that writes then throws leaves nothing, the next module's writes stay", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { alpha: ALPHA, beta: BETA }), pool);
  try {
    ok(await rig.message("hello"));
    const thrown = await rig.message("alpha throws");
    ok(thrown);
    assert.deepEqual(rig.query("select what from alpha_log order by n").map(row => row.what), ["alpha saw hello"]);
    assert.deepEqual(rig.query("select what from beta_log order by n").map(row => row.what), ["beta saw hello", "beta saw alpha throws"]);
    assert.equal(logged(thrown, /\[alpha\] message failed: Error: alpha broke on purpose/).length, 1);
    assert.deepEqual(rig.query("select module, count, what from core_failures"), [{ module: "alpha", count: 1, what: "message" }]);
  } finally { rig.close(); }
});

test("raid mode: one per server, on the bus; starts, extends, ends by hand (then held an hour unless forced) or by itself after its time", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { alpha: ALPHA, beta: BETA }), pool);
  const reply = (run: Run) => textOf(lastMessage(run));
  try {
    const started = await rig.command("alpha raid", { action: "start", ms: 600_000 });
    assert.match(reply(started), /^start started$/);
    assert.deepEqual(logged(started, /raid started|saw the raid/), ["info: [alpha] raid started by alpha a test", "info: [beta] beta saw the raid"]);
    assert.match(reply(await rig.command("alpha raid", { action: "get" })), /"by":"alpha","reason":"a test"/);
    assert.match(reply(await rig.command("alpha raid", { action: "start", ms: 1_200_000 })), /^start extended$/);
    // Another server has none.
    assert.match(reply(await rig.command("alpha raid", { action: "get" }, { guild: IDS.guildB, channel: IDS.otherGeneral })), /^get null$/);
    const ended = await rig.command("alpha raid", { action: "end" });
    assert.match(reply(ended), /^end true$/);
    assert.equal(logged(ended, new RegExp(`raid ended by ${IDS.ada} by hand`)).length, 1);
    assert.match(reply(await rig.command("alpha raid", { action: "start" })), /^start held$/);
    assert.match(reply(await rig.command("alpha raid", { action: "start", force: true, ms: 300_000 })), /^start started$/);
    // Its time up (the alarm fired): it ends by itself, quietly, and isn't held.
    const quiet = (await rig.alarm())!;
    ok(quiet);
    assert.equal(logged(quiet, /raid ended by core quietly/).length, 1);
    assert.match(reply(await rig.command("alpha raid", { action: "get" })), /^get null$/);
    assert.match(reply(await rig.command("alpha raid", { action: "start" })), /^start started$/);
    // Read with the settings: no query of its own.
    assert.deepEqual(rig.query("select module from core_settings where guild = ? order by module", IDS.guildA), [{ module: "core.raid" }]);
  } finally { rig.close(); }
});

test("General page: a time zone typed or by city, settingsChanged for every module on General's and the owner's own; Recheck runs the module's hook; staff roles passed in", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { alpha: ALPHA, beta: BETA }), pool);
  try {
    const general = await rig.command("settings");
    const id = rig.lastMessageId(general);
    assert.match(textOf(lastMessage(general)), /⚙️ General[\s\S]*Staff roles\*\*: None[\s\S]*Time zone\*\*: UTC/);
    const bad = await rig.click("core:s:ask:core:timezone", { messageId: id, modal: "core-value", fields: { value: "Narnia" } });
    assert.match(textOf(lastMessage(bad)), /Time zone takes a time zone like Europe\/London or America\/New_York, or a big city near you\./);
    const typed = await rig.click("core:s:ask:core:timezone", { messageId: id, modal: "core-value", fields: { value: "new york" } });
    assert.match(textOf(lastMessage(typed)), /Saved: Time zone[\s\S]*Time zone\*\*: America\/New_York/);
    assert.deepEqual(logged(typed, /changed/), ["info: [alpha] changed core.timezone"]);
    const own = await rig.click("core:s:flip:alpha:loud", { messageId: id });
    assert.deepEqual(logged(own, /changed/), ["info: [alpha] changed loud"]);
    await rig.click("core:s:set:core:staffRoles", { messageId: id, values: [IDS.roleB] });
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    const staff = await rig.command("alpha staff");
    assert.match(textOf(lastMessage(staff)), /staff true zone America\/New_York roles 1/);
    // The roles alpha fetched were passed in: one fetchMember, no getServer.
    assert.deepEqual(staff.calls.map(call => call.method), ["fetchMember", "reply"]);
    // Recheck: post()'s stop cleared, then the module's own hook, whose text is shown.
    rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'alpha', 'posts', ?, 3, 'not_added', 'The bot isn''t added there.', ?)", IDS.guildA, IDS.levels, Date.now());
    const page = await rig.click("core:s:go", { messageId: id, values: ["alpha"] });
    assert.ok(components(lastMessage(page)).some(component => component.customId === "core:s:recheck:alpha:posts"));
    const rechecked = await rig.click("core:s:recheck:alpha:posts", { messageId: id });
    assert.match(textOf(lastMessage(rechecked)), /Alpha resumed posts\./);
    assert.deepEqual(rig.query("select purpose from core_problems"), []);
  } finally { rig.close(); }
});

test("settings controls use the presser's permissions: members and missing permissions are refused; owner, Manage Server and Administrator work", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { alpha: ALPHA }), pool);
  try {
    assert.equal(rig.version.manifest.roles, undefined);
    assert.equal(rig.version.manifest.moderation, undefined);
    const id = rig.lastMessageId(await rig.command("settings"));
    rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'alpha', 'posts', ?, 3, 'not_added', 'The bot isn''t added there.', ?)", IDS.guildA, IDS.levels, Date.now());
    const settings = rig.query("select * from core_settings");
    const problems = rig.query("select * from core_problems");
    const clicks: Array<[string, Parameters<TemplateRig["click"]>[1]]> = [
      ["core:s:flip:alpha:loud", {}],
      ["core:s:set:alpha:channel", { values: [IDS.levels] }],
      ["core:s:ask:core:timezone", { modal: "core-value", fields: { value: "new york" } }],
      ["core:s:recheck:alpha:posts", {}],
      ["core:s:go", { values: ["alpha"] }],
      ["core:s:go:alpha:1", {}],
    ];
    for (const [customId, options] of [...clicks, ["core:s:flip:alpha:loud", { permissions: undefined }] as const]) {
      const refused = await rig.click(customId, { ...options, user: bo, messageId: id });
      ok(refused);
      assert.equal(textOf(lastMessage(refused)), "Only people with Manage Server can change these settings.", customId);
      assert.deepEqual(refused.actions.map(action => action.type), ["reply"], "the panel is not edited");
      assert.ok(refused.actions.every(action => action.type === "reply" && action.message.ephemeral === true));
      assert.deepEqual(refused.calls.map(call => call.method), ["reply"], "no permission or staff lookup");
      assert.deepEqual(rig.query("select * from core_settings"), settings);
      assert.deepEqual(rig.query("select * from core_problems"), problems);
      assert.deepEqual(logged(refused, /changed|rechecked/), []);
    }
    for (const actor of [{}, { user: bo, permissions: ["manageServer"] }, { user: bo, permissions: ["administrator"] }] satisfies Array<Parameters<TemplateRig["click"]>[1]>) {
      for (const [customId, options] of clicks) {
        const allowed = await rig.click(customId, { ...options, ...actor, messageId: id });
        ok(allowed);
        assert.deepEqual(allowed.actions.map(action => action.type), ["edit"]);
        if (customId.includes(":recheck:")) assert.deepEqual(logged(allowed, /rechecked/), ["info: [alpha] rechecked posts"]);
      }
    }
    assert.deepEqual(rig.query("select module, value from core_settings order by module"), [
      { module: "alpha", value: JSON.stringify({ loud: true, channel: IDS.levels }) },
      { module: "core", value: JSON.stringify({ timezone: "America/New_York" }) },
    ]);
    assert.deepEqual(rig.query("select * from core_problems"), []);
  } finally { rig.close(); }
});

// gate: its settingsChanged changes Discord (lets its Gate role into #levels, as tickets' staff channel follows Ticket
// staff) and notes what it let in.
const GATE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "gate", title: "Gate",
  settings: { role: { kind: "role", label: "Gate role" } },
  migrations: ["create table if not exists gate_log (n integer primary key, role text not null)"],
  manifest: { manageChannels: true },
  async settingsChanged(guild, changed, ctx, core) {
    const role = (await core.settings(guild)).role;
    if (!role) return;
    await ctx.discord.setPermissions("${IDS.levels}", { role }, { allow: ["view", "send"] });
    await ctx.sql.exec("insert into gate_log (role) values (?)", role);
  },
});`;

test("/settings: once a change is saved and its hook has changed Discord, a redraw that throws (busy, or anything) never fails the event: the setting and the hook's change stay, and the person is told", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { gate: GATE }), pool);
  const BUSY = "slow down: a bot can make 200 Discord actions per 10 s";
  try {
    const id = rig.lastMessageId(await rig.command("settings"));
    const saved = () => rig.query<{ value: string }>("select value from core_settings where module = 'gate'").map(row => JSON.parse(row.value).role);
    const letIn = () => rig.query<{ role: string }>("select role from gate_log order by n").map(row => row.role);
    rig.refusals.set("edit", BUSY);
    const picked = await rig.click("core:s:set:gate:role", { messageId: id, values: [IDS.roleA] });
    ok(picked);
    assert.deepEqual(picked.calls.filter(call => call.method === "setPermissions").map(call => call.args.slice(0, 2)), [[IDS.levels, { role: IDS.roleA }]], "the hook changed Discord");
    assert.deepEqual([saved(), letIn()], [[IDS.roleA], [IDS.roleA]], "the save and the hook's own note are kept");
    const shownBy = (run: Run) => run.actions.filter(action => action.type === "reply" || action.type === "edit").map(action => action.type);
    assert.deepEqual(shownBy(picked), ["reply"], "no panel edit went through");
    assert.equal(textOf(lastMessage(picked)), "Your change to **Gate role** is saved. The page shows it next time.");
    assert.equal((lastMessage(picked) as { ephemeral?: boolean }).ephemeral, true);
    assert.equal(logged(picked, /\[core\] \/settings: done, but the panel couldn't be shown again: slow down/).length, 1);
    // Any other error in the redraw is the same: the save stays.
    rig.refusals.set("edit", "Unknown Message (10008)");
    const again = await rig.click("core:s:set:gate:role", { messageId: id, values: [IDS.roleB] });
    ok(again);
    assert.deepEqual([saved(), letIn()], [[IDS.roleB], [IDS.roleA, IDS.roleB]]);
    assert.equal(textOf(lastMessage(again)), "Your change to **Gate role** is saved. The page shows it next time.");
    // Before any change (a page turn, a value that doesn't fit), nothing is kept that a failed event would undo: it
    // still fails as before.
    rig.refusals.set("edit", BUSY);
    const unchanged: Array<[string, { values: string[] }]> = [["core:s:go", { values: ["gate"] }], ["core:s:set:gate:role", { values: ["not a role"] }]];
    for (const [customId, options] of unchanged) {
      const failed = await rig.click(customId, { messageId: id, ...options });
      assert.equal(failed.outcome.ok, false, customId);
    }
    assert.deepEqual([saved(), letIn()], [[IDS.roleB], [IDS.roleA, IDS.roleB]]);
    // A Recheck (its module's hook may resume something in Discord) is the same, and its own words say what happens next.
    rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'gate', 'posts', ?, 3, 'not_added', 'The bot isn''t added there.', ?)", IDS.guildA, IDS.levels, Date.now());
    const rechecked = await rig.click("core:s:recheck:gate:posts", { messageId: id });
    ok(rechecked);
    assert.deepEqual(rig.query("select purpose from core_problems"), [], "the problem stays cleared");
    assert.equal(textOf(lastMessage(rechecked)), "Cleared. The bot tries again next time.");
    rig.refusals.delete("edit");
    const shown = await rig.click("core:s:go", { messageId: id, values: ["gate"] });
    assert.deepEqual(shownBy(shown), ["edit"]);
    assert.match(textOf(lastMessage(shown)), new RegExp(`Gate role\\*\\*: <@&${IDS.roleB}>`));
  } finally { rig.close(); }
});

test("timers: a delay over a year throws (a deadline passed as ms); sooner only moves one earlier; a busy handler runs again later, uncounted", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { alpha: ALPHA }), pool);
  const due = (key: string) => rig.query<{ due: number }>("select due from core_timers where module = 'alpha' and key = ?", key)[0]?.due;
  try {
    const far = await rig.command("alpha later", { key: "x", ms: 400 * 86_400_000 });
    assert.equal(far.outcome.ok, false);
    assert.match(far.outcome.error!, /when is 34560000000 ms, over a year from now\. A number is a delay; a deadline \(Date\.now\(\) \+ ms, a stored time\) goes in as new Date\(deadline\)/);
    ok(await rig.command("alpha later", { key: "d", ms: 60_000 }));
    const first = due("d")!;
    await rig.command("alpha later", { key: "d", ms: 120_000, sooner: true });
    assert.equal(due("d"), first, "sooner: a later time leaves it");
    await rig.command("alpha later", { key: "d", ms: 1_000, sooner: true });
    assert.ok(due("d")! < first, "sooner: an earlier time moves it");
    await rig.command("alpha later", { key: "d", ms: 120_000 });
    assert.ok(due("d")! > first, "without sooner it moves either way");
    // Busy: Discord's fail-fast in a backlog. Its writes undone, it is set again 30 s on, and nothing is counted.
    rig.exec("delete from core_timers");
    await rig.command("alpha later", { key: "b", ms: -1_000, busy: true });
    const busy = (await rig.alarm())!;
    ok(busy);
    assert.equal(logged(busy, /\[alpha\] timer ping:b: Discord or camel asked to wait/).length, 1);
    assert.ok(due("b")! > Date.now() + 25_000);
    assert.deepEqual(rig.query("select name from sqlite_schema where name = 'kv'"), [], "the busy run's writes (its kv table too) were undone");
    assert.deepEqual(rig.query("select * from core_failures"), []);
  } finally { rig.close(); }
});

test("the sweep: one hourly manifest schedule for every module's sweep, daily on the first of each UTC day", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { alpha: ALPHA }), pool);
  try {
    assert.deepEqual(rig.version.manifest.schedules, [{ name: "core:sweep", every: "17 * * * *" }]);
    assert.deepEqual(logged(await rig.schedule("core:sweep"), /swept/), ["info: [alpha] swept true"]);
    assert.deepEqual(logged(await rig.schedule("core:sweep"), /swept/), ["info: [alpha] swept false"]);
  } finally { rig.close(); }
});

test("the registry: core.module(id) is that module's api, made with its own core, or null when it isn't in the bot; leveling announces level-ups on the bus", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes(["leveling"], { alpha: ALPHA }), pool);
  try {
    assert.match(textOf(lastMessage(await rig.command("alpha level"))), /^level null tickets null$/);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'leveling', ?)", IDS.guildA, JSON.stringify({ xpMin: 1000, xpMax: 1000, cooldown: 0, announce: false }));
    const up = await rig.message("hello");
    assert.deepEqual(logged(up, /level up/), ["info: [alpha] level up Ada 0 4"]);
    assert.match(textOf(lastMessage(await rig.command("alpha level"))), /^level \{"level":4,"xp":1000\} tickets null$/);
  } finally { rig.close(); }
});

const ADDRESSED = (id: string, mode: string) => `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "${id}", title: "${id}", manifest: { messageEvents: "${mode}" },
  async message(event, ctx, core) { if (!event.message.mentionsBot) return; core.log("${id} heard", event.message.content); },
});`;

test("messageEvents: \"addressed\" for the bot only when every module reading messages asks; else that module alone is skipped for the rest", { skip, timeout: 60_000 }, async () => {
  const both = await TemplateRig.start(await withProbes([], { gamma: ADDRESSED("gamma", "addressed"), delta: ADDRESSED("delta", "addressed") }), pool);
  try {
    assert.equal(both.version.manifest.messageEvents, "addressed");
    assert.equal((await both.message("chatter")).outcome.reason, "not_delivered");
    assert.deepEqual(logged(await both.message("mochi, hi", { mentionsBot: true }), /heard/), ["info: [gamma] gamma heard mochi, hi", "info: [delta] delta heard mochi, hi"]);
  } finally { both.close(); }
  const mixed = await TemplateRig.start(await withProbes(["leveling"], { gamma: ADDRESSED("gamma", "addressed") }), pool);
  try {
    assert.equal(mixed.version.manifest.messageEvents, undefined, "leveling reads every message");
    const chatter = await mixed.message("chatter");
    ok(chatter);
    assert.deepEqual(logged(chatter, /heard/), []);
    assert.ok(chatter.sql.some(sql => /insert into leveling_members/.test(sql)), "leveling still earns XP");
  } finally { mixed.close(); }
});

const AGENT = (id: string, first: boolean) => `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "${id}", title: "${id}", ${first ? "firstAgent: true," : ""}
  manifest: { agents: { ${id}: { instructions: "Be ${id}." } }, commands: [{ name: "ask", group: "${id}", description: "Ask" }] },
  async command(event, ctx, core) { await ctx.agent("k-" + event.user.id, "${id}").send("hi", { user: event.user, data: { from: "${id}" } }); await ctx.reply("sent"); },
  async agent(event, ctx, core) { core.log("${id} got", event.agent.name, event.agent.key, event.text, event.data.from); },
  tools: { ${id}_echo: { description: "Echo", input: { type: "object", properties: { text: { type: "string" } } }, run: (args, ctx, call, core) => ({ said: args.text, by: core.id, user: call.user?.id }) } },
});`;

test("agents: a module can take the bot's first agent (the voice persona); two can't; the rig records sends, delivers agent events and tool calls", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { early: AGENT("early", false), voice: AGENT("voice", true) }), pool);
  try {
    assert.deepEqual(Object.keys(rig.version.manifest.agents ?? {}), ["voice", "early"]);
    const asked = await rig.command("early ask");
    ok(asked);
    assert.deepEqual(asked.agentSends.map(send => [send.name, send.key, send.text, send.options.data]), [["early", `k-${IDS.ada}`, "hi", { from: "early" }]]);
    assert.deepEqual(logged(await rig.agent({ text: "hello back" }), /got/), [`info: [early] early got early k-${IDS.ada} hello back early`]);
    const tool = await rig.tool("voice_echo", { text: "x" });
    assert.deepEqual(tool.outcome.result, { said: "x", by: "voice", user: IDS.ada });
    rig.refusals.set("agent.send", "the bot's AI budget for today is used up");
    assert.equal((await rig.command("early ask")).outcome.ok, false);
  } finally { rig.close(); }
  const twice = await checkBotClean(await withProbes([], { one: AGENT("one", true), two: AGENT("two", true) }), { pool });
  assert.match(twice.problems.join("\n"), /one and two both want the bot's first agent/);
});

test("commands by group: two modules' setup each route to their own, with event.group; the single-module policy drops the group but the module still sees its own", { skip, timeout: 60_000 }, async () => {
  const setup = (id: string) => `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "${id}", title: "${id}", manifest: { commands: [{ name: "setup", group: "${id}", description: "Set up ${id}" }] },
  async command(event, ctx) { await ctx.reply("${id} " + event.group + " " + event.name); } });`;
  const rig = await TemplateRig.start(await withProbes([], { mod: setup("mod"), verify: setup("verify") }), pool);
  try {
    assert.equal(textOf(lastMessage(await rig.command("verify setup"))), "verify verify setup");
    assert.equal(textOf(lastMessage(await rig.command("mod setup"))), "mod mod setup");
    assert.throws(() => rig.command("setup"), /\/setup is in more than one group \(\/mod setup, \/verify setup\): name it with its group/);
    assert.match(textOf(lastMessage(await rig.command("help"))), /`\/mod setup` Set up mod[\s\S]*`\/verify setup` Set up verify/);
  } finally { rig.close(); }
  const flat = await TemplateRig.start(await withProbes([], { mod: setup("mod") }, files => {
    files["lib/core/compose.ts"] = files["lib/core/compose.ts"]!.replace('COMMAND_NAMES: "grouped" | "single-flat" = "grouped"', 'COMMAND_NAMES: "grouped" | "single-flat" = "single-flat"');
  }), pool);
  try {
    assert.deepEqual(flat.version.manifest.commands!.map(command => [command.group, command.name]), [[undefined, "help"], [undefined, "setup"]]);
    assert.equal(textOf(lastMessage(await flat.command("setup"))), "mod mod setup");
  } finally { flat.close(); }
});

test("core.command and help name shared and own app commands under grouped and single-flat policies", { skip, timeout: 120_000 }, async () => {
  const giveaway = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "giveaway", title: "Giveaway",
  manifest: { commands: [{ name: "end", group: "giveaway", description: "End a giveaway" }, { name: "status", description: "Show status" }] },
  async command(event, ctx, core) { await ctx.reply(JSON.stringify([core.command("end"), core.command("end", "giveaway"), core.command("status")])); },
  async message(event, ctx, core) { await ctx.reply("/" + core.command("end")); },
  async interaction(event, ctx, core) { await ctx.reply("/" + core.command("end")); },
});`;
  for (const { policy, other, grouped } of [
    { policy: "single-flat", other: false, grouped: false },
    { policy: "single-flat", other: true, grouped: true },
    { policy: "grouped", other: false, grouped: true },
  ]) {
    const files = await withProbes([], {
      giveaway,
      ...(other ? { other: `import { defineModule } from "../core/index.ts"; export default defineModule({ id: "other", title: "Other" });` } : {}),
    }, files => {
      files["lib/core/names.ts"] = files["lib/core/names.ts"]!.replace(/(export const COMMAND_NAMES:[^\n]+ = )"(?:grouped|single-flat)";/, `$1"${policy}";`);
    });
    const rig = await TemplateRig.start(files, pool);
    const reply = (run: Run) => { ok(run); return textOf(lastMessage(run)); };
    try {
      assert.equal(rig.commandPrefix, "");
      for (const prefix of ["", "mochi"]) {
        rig.commandPrefix = prefix;
        const lead = prefix ? `${prefix} ` : "";
        const end = `${lead}${grouped ? "giveaway " : ""}end`;
        const named = reply(await rig.command(grouped ? "giveaway end" : "end"));
        assert.deepEqual(JSON.parse(named), [end, end, `${lead}status`]);
        const help = reply(await rig.command("help"));
        assert.ok(help.includes(`\`/${end}\` End a giveaway`), help);
        assert.ok(help.includes(`\`/${lead}status\` Show status`), help);
        assert.ok(help.includes(`\`/${lead}help\``), help);
        assert.equal(reply(await rig.message("commands")), `/${end}`);
        assert.equal(reply(await rig.click("giveaway:commands")), `/${end}`);
      }
    } finally { rig.close(); }
  }
});

test("the rig: Discord refuses on demand, `requires` as Discord checks it, Ada owns the server, voice and speech recorded, the DM button reaches the dmChat module", { skip, timeout: 60_000 }, async () => {
  const VOICE = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "talk", title: "Talk", manifest: { listen: true, commands: [{ name: "join", group: "talk", description: "Join", requires: ["manageServer"] }, { name: "kick", group: "talk", description: "Kick Bo", requires: ["kick"] }] },
  async command(event, ctx) {
    if (event.name === "kick") { try { await ctx.discord.kick(event.guild!, "${IDS.bo}"); await ctx.reply("kicked"); } catch (error) { await ctx.reply("refused: " + (error as Error).message); } return; }
    const joined = await ctx.voice.join(); await ctx.reply("in " + joined.channel + " owner " + (await ctx.discord.getServer()).owner);
  },
  async speech(event, ctx, core) { core.log("heard", event.user.name, event.text, event.addressed); } });`;
  const rig = await TemplateRig.start(await withProbes([], { talk: VOICE, alpha: ALPHA }), pool);
  try {
    // Bo without Manage Server: Discord refuses it, the bot never runs. With it, it runs.
    const refused = await rig.command("talk join", {}, { user: bo });
    assert.deepEqual([refused.outcome.reason, refused.outcome.error, refused.calls], ["refused", "You need Manage Server to use this command.", []]);
    await rig.voiceChange("join", { user: bo });
    const joined = await rig.command("talk join", {}, { user: bo, permissions: ["manageServer"] });
    assert.equal(textOf(lastMessage(joined)), `in ${IDS.lounge} owner ${IDS.ada}`);
    assert.deepEqual(joined.voice.map(call => call.method), ["join"]);
    assert.deepEqual(logged(await rig.speech("hello there", { user: bo }), /heard/), ["info: [talk] heard Bo hello there true"]);
    rig.refusals.set(`kick:${IDS.bo}`, "Discord won't let the bot kick: its app's highest role must be above the member's");
    assert.match(textOf(lastMessage(await rig.command("talk kick"))), /^refused: Discord won't let the bot kick/);
    const dm = await rig.click("dm", { messageId: "123456789012345678" });
    assert.deepEqual(logged(dm, /button/), ["info: [alpha] button dm false"]);
  } finally { rig.close(); }
});

test("post() under a backlog: Discord's fail-fast is busy, not a refusal: nothing counted or shown", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    rig.exec("insert into core_settings (guild, module, value) values (?, 'leveling', ?)", IDS.guildA, JSON.stringify({ xpMin: 1000, xpMax: 1000, cooldown: 0, channel: IDS.levels }));
    rig.refuse.set(IDS.levels, `Discord POST /channels/${IDS.levels}/messages is rate limited for 1200 ms: not waited for, as the bot's other events are waiting their turn (try it again later)`);
    for (const text of ["a", "b", "c", "d"]) ok(await rig.message(text));
    assert.deepEqual(rig.query("select * from core_problems"), []);
  } finally { rig.close(); }
});

test("ICU in the sandbox: a daily 9:00 in New York stays 9:00 across the DST change", { skip, timeout: 60_000 }, async () => {
  const CLOCK = `import { defineModule, nextRepeat, zonedParts } from "../core/index.ts";
export default defineModule({ id: "clock", title: "Clock", manifest: { commands: [{ name: "next", group: "clock", description: "Next 9:00" }] },
  async command(event, ctx) {
    let at = Date.UTC(2026, 9, 30, 12);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) { at = nextRepeat({ kind: "daily", time: "09:00" }, at, "America/New_York"); const p = zonedParts(at, "America/New_York"); seen.push(new Date(at).toISOString().slice(5, 16) + "=" + p.hour + ":" + p.minute); }
    await ctx.reply(seen.join(" ") + " " + new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "numeric", hourCycle: "h23" }).format(0));
  } });`;
  const rig = await TemplateRig.start(await withProbes([], { clock: CLOCK }), pool);
  try {
    // Nov 1 2026 is the fall-back day: 13:00 UTC before it, 14:00 UTC after, 9:00 local each day. Tokyo is UTC+9.
    assert.equal(textOf(lastMessage(await rig.command("clock next"))), "10-30T13:00=9:0 10-31T13:00=9:0 11-01T14:00=9:0 11-02T14:00=9:0 09:00");
  } finally { rig.close(); }
});

// people: members read once per event, mayActOn, setGeneral, a hidden setting, a timer that keeps failing.
const PEOPLE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "people", title: "People", timezone: true, staff: true,
  settings: { faq: { kind: "channel", label: "FAQ channel" }, shown: { kind: "toggle", label: "Shown", default: true } },
  manifest: { roles: true, commands: [
    { name: "twice", group: "people", description: "Read Bo twice" },
    { name: "may", group: "people", description: "May Ada act on", options: [{ name: "target", description: "Who", type: "user", required: true }] },
    { name: "zone", group: "people", description: "Set the zone", options: [{ name: "to", description: "Zone", type: "string", required: true }] },
    { name: "fail", group: "people", description: "A failing timer" },
  ] },
  hidden: () => ["faq"],
  async command(event, ctx, core) {
    const guild = event.guild!;
    const say = (text: string) => ctx.reply({ content: text, ephemeral: true });
    if (event.name === "twice") {
      const first = await core.member(guild, "${IDS.bo}");
      const again = await core.member(guild, "${IDS.bo}");
      return say("same " + (first === again) + " staff " + await core.isStaff(guild, "${IDS.bo}") + " fresh " + ((await core.member(guild, "${IDS.bo}", { fresh: true })) !== first));
    }
    if (event.name === "may") return say("may " + (await core.mayActOn(guild, event.user.id, String(event.options.target), "kick") ?? "yes"));
    if (event.name === "zone") {
      try { await core.setGeneral(guild, "timezone", String(event.options.to)); return say("zone " + await core.timezone(guild)); }
      catch (error) { return say("refused " + (error as Error).message); }
    }
    if (event.name === "fail") { await core.timers.set({ guild, kind: "flaky", key: "k", when: -1 }); return say("set"); }
  },
  async timer(timer, ctx, core) {
    await ctx.sql.exec("create table if not exists people_tries (n integer primary key, tries integer not null)");
    await ctx.sql.exec("insert into people_tries (tries) values (?)", timer.tries);
    throw new Error("flaky on purpose, try " + timer.tries);
  },
  settingsChanged(guild, changed, ctx, core) { core.log("people heard", changed.join(",")); },
});`;

test("core.member reads a member once per event; mayActOn by owner and role order; setGeneral checked and heard by the others; a hidden setting; the zone picker", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { alpha: ALPHA, people: PEOPLE }), pool);
  const reply = (run: Run) => textOf(lastMessage(run));
  try {
    const twice = await rig.command("people twice");
    assert.equal(reply(twice), "same true staff false fresh true");
    assert.deepEqual(twice.calls.map(call => call.method), ["fetchMember", "getServer", "fetchMember", "reply"], "Bo read once (then fresh), the server once");
    // Ada owns the server: she may act on anyone but herself. Bo (a Member) may not act on Cy (a Moderator), and Cy may on Bo.
    assert.equal(reply(await rig.command("people may", { target: IDS.bo })), "may yes");
    assert.equal(reply(await rig.command("people may", { target: IDS.ada })), "may You can't kick yourself.");
    rig.roles.set(IDS.bo, new Set(["100000000000000012"]));
    rig.roles.set(IDS.cy, new Set(["100000000000000011"]));
    assert.equal(reply(await rig.command("people may", { target: IDS.cy }, { user: bo })), "may You can only kick members whose highest role is below yours.");
    assert.equal(reply(await rig.command("people may", { target: IDS.ada }, { user: bo })), "may Nobody can kick the server's owner.");
    assert.equal(reply(await rig.command("people may", { target: IDS.bo }, { user: { id: IDS.cy, name: "Cy" } })), "may yes");
    // setGeneral: checked as /settings is, and alpha (not people, which made the change) hears it.
    assert.match(reply(await rig.command("people zone", { to: "Narnia" })), /^refused Time zone: that value doesn't fit/);
    const set = await rig.command("people zone", { to: "tokyo" });
    assert.equal(reply(set), "zone Asia/Tokyo");
    assert.deepEqual(logged(set, /heard|changed/), ["info: [alpha] changed core.timezone"]);
    // /settings: people's FAQ channel is hidden there; General's zone is a select of common zones and a typed one.
    const general = await rig.command("settings");
    const picker = components(lastMessage(general)).find(component => component.customId === "core:s:set:core:timezone")!;
    assert.equal((picker.options as unknown[]).length, 25);
    assert.match(textOf(lastMessage(general)), /Time zone\*\*: Asia\/Tokyo \(\d{1,2}:\d{2} [AP]M there now\)[\s\S]*Type another[\s\S]*New York · \d{1,2}:\d{2} [AP]M now/);
    const chosen = await rig.click("core:s:set:core:timezone", { messageId: rig.lastMessageId(general), values: ["America/Sao_Paulo"] });
    assert.match(reply(chosen), /Saved: Time zone[\s\S]*Time zone\*\*: America\/Sao_Paulo/);
    assert.deepEqual(logged(chosen, /heard|changed/), ["info: [alpha] changed core.timezone", "info: [people] people heard core.timezone"]);
    const page = await rig.click("core:s:go", { messageId: rig.lastMessageId(general), values: ["people"] });
    assert.match(textOf(lastMessage(page)), /Shown/);
    assert.doesNotMatch(textOf(lastMessage(page)), /FAQ channel/);
  } finally { rig.close(); }
});

test("a timer whose handler throws runs again (its writes undone each time), later each time, 5 runs, then a problem in /settings", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { people: PEOPLE }), pool);
  const timer = () => rig.query<{ due: number; tries: number }>("select due, tries from core_timers where module = 'people'")[0];
  try {
    await rig.command("people fail");
    const waits: number[] = [];
    for (let run = 1; run <= 5; run++) {
      rig.exec("update core_timers set due = ? where module = 'people'", Date.now() - 1);
      const fired = (await rig.alarm()) ?? (await rig.schedule("core:timer"));
      assert.equal(logged(fired, new RegExp(`flaky on purpose, try ${run - 1}`)).length, 1, `run ${run}`);
      if (run < 5) waits.push(Math.round((timer()!.due - Date.now()) / 1000));
    }
    assert.deepEqual(waits.map(wait => Math.round(wait / 30) * 30), [30, 60, 120, 240]);
    assert.equal(timer(), undefined, "dropped after 5");
    assert.deepEqual(rig.query("select name from sqlite_schema where name = 'people_tries'"), [], "each run's writes undone");
    const [problem] = rig.query<{ purpose: string; detail: string }>("select purpose, detail from core_problems where module = 'people'");
    assert.equal(problem!.purpose, "timer:flaky");
    assert.match(problem!.detail, /Its flaky timer \(k\) failed 5 times and was dropped: flaky on purpose, try 4/);
  } finally { rig.close(); }
});

/** A template file's exports, run in Node (template code imports only types from camel-bots). */
const lib = (path: string) => import(new URL(`../templates/lib/${path}`, import.meta.url).href);

test("busy: Discord's and camel's waits, the AI service's 429, an event's caps for posts, and not a refusal", async () => {
  const { isBusy } = await lib("core/guard.ts");
  for (const text of ["You are being rate limited.", "slow down: camel allows 200 a minute", "the bot's backlog is full; try it again later",
    "The AI service is busy; try again in a moment", "Discord is limiting how fast the app opens DMs: try again in a while", "Discord request failed: 503", "timed out", "fetch failed"]) {
    assert.equal(isBusy(new Error(text)), true, text);
  }
  for (const text of ["Missing Permissions", "Unknown Member", "You've used today's AI budget", "the turn's budget is spent"]) {
    assert.equal(isBusy(new Error(text)), false, text);
  }
  // A post over an event's 200 Discord actions waits for a later event; it never counts toward stopping a channel.
  const { classifyRefusal } = await lib("core/post.ts");
  assert.equal(classifyRefusal("HostError: a handler can make at most 200 Discord actions per event"), "busy");
  assert.equal(classifyRefusal("RangeError: an event has 32 files at most"), "busy");
  assert.equal(classifyRefusal("RangeError: an event's files are 48 MiB at most"), "busy");
  assert.equal(classifyRefusal("RangeError: a file is 24 MiB at most"), "other");
  assert.equal(classifyRefusal("Missing Permissions (50013)"), "no_permission");
});

test("times in a zone: skipped and doubled local times, repeats by day, week, other week, month and hours, and zones typed or by city", async () => {
  const { canonicalZone, localDate, nextRepeat, zonedParts, zonedTime } = await lib("core/time.ts");
  const ny = "America/New_York";
  // Spring forward (Mar 8 2026): 2:30 doesn't exist, so 3:30 EDT (7:30 UTC). Fall back (Nov 1): 1:30 is the first, EDT.
  assert.equal(new Date(zonedTime({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, ny)).toISOString(), "2026-03-08T07:30:00.000Z");
  assert.equal(new Date(zonedTime({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, ny)).toISOString(), "2026-11-01T05:30:00.000Z");
  assert.equal(new Date(zonedTime({ year: 2026, month: 7, day: 1, hour: 9, minute: 0 }, "Asia/Kolkata")).toISOString(), "2026-07-01T03:30:00.000Z");
  const iso = (at: number) => new Date(at).toISOString().slice(0, 16);
  const wed = Date.UTC(2026, 10, 4, 19, 20); // Wed Nov 4 2026, 2:20 PM in New York
  assert.equal(iso(nextRepeat({ kind: "daily", time: "09:00" }, wed, ny)), "2026-11-05T14:00");
  assert.equal(iso(nextRepeat({ kind: "weekdays", time: "08:30" }, Date.UTC(2026, 10, 6, 15), ny)), "2026-11-09T13:30", "Friday after 8:30: Monday");
  assert.equal(iso(nextRepeat({ kind: "weekly", time: "19:00", days: [1, 4] }, wed, ny)), "2026-11-06T00:00", "Thursday 7 PM");
  const anchor = Date.UTC(2026, 9, 30, 23); // Fri Oct 30 7 PM
  assert.equal(iso(nextRepeat({ kind: "weekly", time: "19:00", days: [5], every: 2, anchor }, wed, ny)), "2026-11-14T00:00", "every other Friday: the 13th");
  assert.equal(iso(nextRepeat({ kind: "monthly", time: "10:00", day: 31 }, wed, ny)), "2026-11-30T15:00", "the 31st in a 30-day month: its last day");
  assert.equal(iso(nextRepeat({ kind: "hours", every: 6, anchor: Date.UTC(2026, 10, 4, 1) }, wed, ny)), "2026-11-05T01:00");
  assert.deepEqual([canonicalZone("america/new_york"), canonicalZone("London"), canonicalZone("new york"), canonicalZone("utc"), canonicalZone("Narnia"), canonicalZone("")], [ny, "Europe/London", ny, "UTC", null, null]);
  assert.equal(localDate(Date.UTC(2026, 10, 5, 3), ny), "2026-11-04", "still the 4th in New York");
  assert.equal(zonedParts(Date.UTC(2026, 10, 5, 3), ny).weekday, 3);
});

test("core's version is in NOTES.md, and adding modules says which core the bot has", async t => {
  // The module added is the test-only plain (tests/templates-pages-rig.ts), beside the real lib/core: one without a page
  // goes on any core, which a catalog module may stop being (the next test is one with a page on an older core).
  const from = pagedTemplates();
  t.after(() => from.close());
  const options = { starter: TEMPLATE, dir: from.dir, catalog: from.catalog.map(({ offered: _, ...entry }): CatalogEntry => entry) };
  const version = templatesCoreVersion();
  assert.equal(version, 7);
  assert.equal(templatesCoreVersion(from.dir), version);
  const { files } = await assembleTemplate([], from);
  assert.match(files["NOTES.md"]!, new RegExp(`lib/core is version ${version} \\(\`lib/core/version\\.ts\`\\)`));
  assert.deepEqual((await addModules(files, ["plain"], from)).core, { bot: version, templates: version });
  const v2 = { ...files, "lib/core/version.ts": "export const CORE_VERSION = 2;" };
  assert.deepEqual((await addModules(v2, ["plain"], from)).core, { bot: 2, templates: version });
  const v2Plan = await planTemplate(v2, ["plain"], options);
  assert.deepEqual(v2Plan.added, ["plain"]);
  assert.equal(v2Plan.writes["lib/core/version.ts"], undefined);
  assert.match(v2Plan.writes["NOTES.md"]!, /lib\/core is version 2 /);
  const older = { ...files };
  delete older["lib/core/version.ts"];
  const adding = await addModules(older, ["plain"], from);
  assert.deepEqual(adding.core, { bot: 1, templates: version });
  // Its older core's files stay as they are, so it gets no version.ts that would say they're new; NOTES.md says 1.
  assert.equal(adding.files["lib/core/version.ts"], undefined);
  const planned = await planTemplate(older, ["plain"], options);
  assert.deepEqual(planned.added, ["plain"]);
  assert.equal(planned.writes["lib/core/version.ts"], undefined);
  assert.match(planned.writes["NOTES.md"]!, /lib\/core is version 1 /);
  assert.deepEqual((await addModules({ "bot.ts": "" }, ["plain"], from)).core, { bot: null, templates: version });
});

test("a catalog module with a page isn't added to a bot whose lib/core is older than pages need: nothing is written, and the bot updates first", async () => {
  // Tickets has a dashboard page. An add never writes over the lib/core a bot has, so on core 2 (or 1, before versions)
  // its page would not pass the bot's check: use_template refuses, pointing to the update the owner approves.
  const version = templatesCoreVersion();
  const { files } = await assembleTemplate([]);
  const v2 = { ...files, "lib/core/version.ts": "export const CORE_VERSION = 2;" };
  const refusal = `This bot's ready-made parts are behind, so nothing is written. tickets comes with a dashboard page, and the bot's lib/core is version 2, older than pages need (version ${PAGES_CORE}). Update the ready-made parts first: template_updates shows what would change, then update_templates with the owner's yes. Then call use_template again.`;
  const adding = await addModules(v2, ["tickets"]);
  assert.deepEqual([adding.core, adding.problems], [{ bot: 2, templates: version }, [refusal]]);
  await assert.rejects(planTemplate(v2, ["tickets"], { starter: TEMPLATE }), { message: refusal });
  const older = { ...files };
  delete older["lib/core/version.ts"];
  await assert.rejects(planTemplate(older, ["tickets"], { starter: TEMPLATE }), { message: pagesProblem(1, ["tickets"])! });
  // Today's core takes it, page and all.
  const current = await planTemplate(files, ["tickets"], { starter: TEMPLATE });
  assert.deepEqual(current.added, ["tickets"]);
  assert.ok(current.writes["ui/tickets.tsx"]);
  assert.equal(current.writes["ui/tickets.tsx"], templateFiles("tickets")["ui/tickets.tsx"]);
  assert.equal(current.writes["bot.ts"], botTs(["tickets"], true));
});

const HOOKS = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "hooks", title: "Hooks",
  migrations: ["create table if not exists hooks_log (n integer primary key, what text not null)"],
  manifest: { mentionRoles: true, webhooks: [{ name: "hooks-game" }], twitch: { channels: ["somechan"] }, commands: [{ name: "where", group: "hooks", description: "Name a command" }] },
  async command(event, ctx, core) { await ctx.reply({ content: "Use /" + core.command("where"), ephemeral: true }); },
  async webhook(event, ctx) { await ctx.sql.exec("insert into hooks_log (what) values (?)", "hook " + event.name + " " + event.body); },
  async twitch(event, ctx) { await ctx.sql.exec("insert into hooks_log (what) values (?)", "hooks " + event.action + " " + event.streamer.login); },
});
`;
const WATCH = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "watch", title: "Watch",
  migrations: ["create table if not exists watch_log (n integer primary key, what text not null)"],
  manifest: { twitch: { events: ["offline"] }, feeds: [{ url: "https://example.com/feed.xml" }], erlc: { events: ["modcall"] }, pins: true },
  async twitch(event, ctx) { await ctx.sql.exec("insert into watch_log (what) values (?)", "watch " + event.action); },
  async feed(event, ctx) { await ctx.sql.exec("insert into watch_log (what) values (?)", "feed " + event.item.title); },
  async erlc(event, ctx) { await ctx.sql.exec("insert into watch_log (what) values (?)", "erlc " + event.entries.length); },
});
`;

test("the platform's newer parts compose: flags like mentionRoles kept, webhooks routed by name, Twitch heard by every module that listens", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { hooks: HOOKS, watch: WATCH }), pool);
  try {
    const manifest = rig.version.manifest;
    assert.equal(manifest.mentionRoles, true);
    assert.deepEqual(manifest.webhooks, [{ name: "hooks-game" }]);
    assert.deepEqual(manifest.twitch, { channels: ["somechan"], events: ["online", "offline"] });
    assert.deepEqual(manifest.feeds, [{ url: "https://example.com/feed.xml" }]);
    assert.deepEqual(manifest.erlc, { events: ["modcall"] });
    assert.equal(manifest.pins, true);
    const hooked = await rig.webhook("hooks-game", "{\"kills\":3}");
    ok(hooked);
    assert.deepEqual(logged(hooked, /failed/), []);
    ok(await rig.twitch("online", "somechan", { title: "Ranked" }));
    ok(await rig.twitch("offline", "somechan"));
    ok(await rig.feed("https://example.com/feed.xml", { title: "New video", link: "https://example.com/v/1" }));
    ok(await rig.erlc([{ type: "modcall", at: Date.now(), caller: { name: "Pat", id: 2 }, moderator: null }]));
    assert.deepEqual(rig.queryIn(null, "select what from hooks_log order by n").map(row => row.what), ["hook hooks-game {\"kills\":3}", "hooks online somechan", "hooks offline somechan"]);
    assert.deepEqual(rig.queryIn(null, "select what from watch_log order by n").map(row => row.what), ["watch online", "watch offline", "feed New video", "erlc 1"]);
    assert.equal(textOf(lastMessage(await rig.command("hooks where"))), "Use /hooks where");
  } finally { rig.close(); }

  // A module's webhooks carry its id, so a POST finds its module; a twitch handler alone still hears what its code follows.
  const misnamed = HOOKS.replace(`webhooks: [{ name: "hooks-game" }]`, `webhooks: [{ name: "game" }]`);
  await assert.rejects(TemplateRig.start(await withProbes([], { hooks: misnamed }), pool), /webhooks are named "hooks" or "hooks-…"/);
  const following = await TemplateRig.start(await withProbes([], { hooks: HOOKS.replace(`, twitch: { channels: ["somechan"] }`, "") }), pool);
  try {
    assert.deepEqual(following.version.manifest.twitch, {});
    // Alone in its bot, its commands have no group, and core.command names them so.
    assert.equal(textOf(lastMessage(await following.command("hooks where"))), "Use /where");
  } finally { following.close(); }
});

// A run's platform calls (scope.ts): camel-bots stops an event at 1,000 calls and undoes every write, so core counts the
// calls it hands out and an alarm run starts no more timers, jobs or sweep steps past 600.
const BURST = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "burst", title: "Burst",
  migrations: ["create table if not exists burst_log (n integer primary key, what text not null)"],
  manifest: { commands: [
    { name: "timers", group: "burst", description: "Set timers", options: [{ name: "count", description: "how many", type: "integer", required: true }] },
    { name: "jobs", group: "burst", description: "Queue jobs", options: [{ name: "count", description: "how many", type: "integer", required: true }] },
    { name: "failjob", group: "burst", description: "Queue a job that throws" },
    { name: "left", group: "burst", description: "Count calls down" },
    { name: "burn", group: "burst", description: "Use every call, then emit" },
  ] },
  async command(event, ctx, core) {
    const guild = event.guild ?? "";
    if (event.name === "timers") {
      for (let n = 0; n < Number(event.options.count); n++) await core.timers.set({ guild, kind: "work", key: "t" + String(n).padStart(3, "0"), when: 1 + n });
      await core.timers.set({ guild, kind: "work", key: "zlate", when: 5_000 });
      return ctx.reply({ content: "set", ephemeral: true });
    }
    if (event.name === "jobs") {
      await core.queue.add(guild, "work", Array.from({ length: Number(event.options.count) }, (_, n) => ({ n })), "other");
      return ctx.reply({ content: "queued", ephemeral: true });
    }
    if (event.name === "failjob") {
      await core.queue.add(guild, "work", [{ fail: true }], "other");
      return ctx.reply({ content: "queued", ephemeral: true });
    }
    if (event.name === "left") {
      const at = [core.callsLeft()];
      await ctx.sql.query("select 1");
      await ctx.sql.query("select 2");
      await ctx.sql.exec("insert into burst_log (what) values ('left')");
      at.push(core.callsLeft());
      await ctx.sql.transaction(async sql => { await sql.query("select 3"); await ctx.sql.query("select 4"); });
      at.push(core.callsLeft());
      ctx.log("not a platform call");
      await ctx.discord.send("${IDS.general}", "hi");
      at.push(core.callsLeft());
      return ctx.reply({ content: JSON.stringify(at), ephemeral: true });
    }
    // Every call but the last hundred, which are core's; then an event for the other modules.
    while (core.callsLeft() > 0) await ctx.sql.query("select 1");
    await core.emit("trivia:points", { guild, user: event.user.id, name: event.user.name, points: 5, reason: "round", players: 2, rank: 1 });
    await ctx.reply({ content: "burned", ephemeral: true });
  },
  async timer(timer, ctx, core) {
    if (timer.key.startsWith("bad")) throw new Error("bad on purpose");
    for (let i = 0; i < 12; i++) await ctx.sql.query("select 1");
    await ctx.sql.exec("insert into burst_log (what) values (?)", "timer " + timer.key);
    core.log("left", core.callsLeft());
  },
  async job(job, ctx, core) {
    const data = job.data as { n?: number; fail?: boolean };
    if (data.fail) throw new Error("job broke on purpose");
    for (let i = 0; i < 20; i++) await ctx.sql.query("select 1");
    await ctx.sql.exec("insert into burst_log (what) values (?)", "job " + data.n);
    core.log("left", core.callsLeft());
  },
});`;

/** A module whose hourly sweep makes 340 calls. */
const sweeper = (id: string) => `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "${id}", title: "${id}",
  async sweep(sweep, ctx, core) { for (let i = 0; i < 340; i++) await ctx.sql.query("select 1"); core.log("swept ${id}"); },
});`;

/** Every timer waiting is due now (a test moving time on): the alarm's own wait is a second at the soonest. */
const dueNow = (rig: TemplateRig) => rig.exec("update core_timers set due = ? where due > ?", Date.now() - 1, Date.now() - 1);
const burstLog = (rig: TemplateRig) => rig.query<{ what: string }>("select what from burst_log order by n").map(row => row.what);
/** The platform calls a module saw left, from the "left N" lines it logged. */
const leftIn = (run: Run) => logged(run, /^info: \[burst\] left \d+$/).map(line => Number(line.split(" ").at(-1)));

/** Make the rig's database refuse statements that match (a write that fails); the function that puts it right. */
function refuseWrites(rig: TemplateRig, pattern: RegExp): () => void {
  const db = (rig as unknown as { store(guild: string): Record<"exec" | "query", (statement: string, params: unknown[]) => unknown> }).store(IDS.guildA);
  const kept = { exec: db.exec, query: db.query };
  for (const name of ["exec", "query"] as const) {
    db[name] = (statement, params) => {
      if (pattern.test(statement)) throw new Error("the database refused that write, on purpose");
      return kept[name].call(db, statement, params);
    };
  }
  return () => { db.exec = kept.exec; db.query = kept.query; };
}

test("core.callsLeft() counts down as a module makes platform calls: a query or Discord call 1, a transaction 2, log none", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { burst: BURST }), pool);
  try {
    ok(await rig.command("burst left"));
    const run = await rig.command("burst left");
    ok(run);
    const [start, queried, transacted, sent] = JSON.parse(textOf(lastMessage(run))) as number[];
    // 1,000 less the 100 core keeps, and what core made to begin the event.
    assert.ok(start! <= 900 && start! > 850, `${start} calls left at the start`);
    assert.equal(start! - queried!, 3, "two queries and an insert");
    assert.equal(queried! - transacted!, 4, "a transaction (begin and commit) and two queries in it, one through the callback's own sql");
    assert.equal(transacted! - sent!, 1, "ctx.log is free, a send is one call");
  } finally { rig.close(); }
});

test("84 due timers that make 12 calls each: all run, once each, over successive alarms that each stay under 1,000 calls; a timer due after them runs too", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { burst: BURST }), pool);
  try {
    ok(await rig.command("burst timers", { count: 84 }));
    dueNow(rig);
    const lefts: number[] = [];
    const ran: number[] = [];
    for (let alarm = await rig.alarm(); alarm; alarm = await rig.alarm()) {
      ok(alarm);
      lefts.push(...leftIn(alarm));
      ran.push(burstLog(rig).length - ran.reduce((all, n) => all + n, 0));
      dueNow(rig);
      assert.ok(ran.length < 8, "it should take a few alarms, not forever");
    }
    const log = burstLog(rig);
    assert.equal(log.length, 85);
    assert.equal(new Set(log).size, 85, "each exactly once");
    assert.equal(log.at(-1), "timer zlate", "the late timer runs after the 84, in the same order they were due");
    assert.ok(ran.length >= 2 && ran.length <= 4, `${ran.length} alarms`);
    // Each alarm stopped starting timers near 600 calls (about 15 a timer): about 40 timers, never one near 1,000.
    assert.ok(ran[0]! >= 35 && ran[0]! <= 45, `the first alarm ran ${ran[0]} timers`);
    assert.ok(Math.min(...lefts) > 200, `a timer saw only ${Math.min(...lefts)} calls left`);
    assert.deepEqual(rig.query("select kind from core_timers"), []);
  } finally { rig.close(); }
});

test("a failed timer whose retry write (or problem write) fails doesn't fail the run: logged, dropped, and the timers after it run", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { burst: BURST }), pool);
  try {
    ok(await rig.command("burst timers", { count: 0 }));
    // bad1 fails for the first time (it would run again), bad5 for the fifth (it would show a problem).
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('burst', ?, 'work', 'bad1', ?, null, 0), ('burst', ?, 'work', 'bad5', ?, null, 4)", IDS.guildA, 1, IDS.guildA, 2);
    dueNow(rig);
    const allow = refuseWrites(rig, /insert into core_timers|insert into core_problems/);
    let run;
    try { run = await rig.alarm(); } finally { allow(); }
    ok(run!);
    assert.equal(logged(run!, /timer work:bad1: running it again couldn't be saved, so it is dropped/).length, 1);
    assert.equal(logged(run!, /timer work:bad5: its problem couldn't be saved, so it is dropped/).length, 1);
    assert.deepEqual(burstLog(rig), ["timer zlate"], "the timer after them ran");
    assert.deepEqual(rig.query("select key from core_timers where module = 'burst'"), [], "the two are dropped");
    assert.deepEqual(rig.query("select purpose from core_problems"), []);
  } finally { rig.close(); }
});

test("a failed timer whose write works still runs again and shows its problem", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { burst: BURST }), pool);
  try {
    ok(await rig.command("burst timers", { count: 0 }));
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('burst', ?, 'work', 'bad1', ?, null, 0), ('burst', ?, 'work', 'bad5', ?, null, 4)", IDS.guildA, 1, IDS.guildA, 2);
    dueNow(rig);
    ok((await rig.alarm())!);
    assert.deepEqual(rig.query("select key, tries from core_timers where kind = 'work' and key like 'bad%'"), [{ key: "bad1", tries: 1 }]);
    assert.deepEqual(rig.query("select purpose from core_problems"), [{ purpose: "timer:work" }]);
  } finally { rig.close(); }
});

test("60 queued jobs that make 20 calls each: all run, once each, over successive drains that each stay under 1,000 calls", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { burst: BURST }), pool);
  try {
    ok(await rig.command("burst jobs", { count: 60 }));
    const lefts: number[] = [];
    const sizes: number[] = [];
    dueNow(rig);
    for (let drain = await rig.alarm(); drain; drain = await rig.alarm()) {
      ok(drain);
      lefts.push(...leftIn(drain));
      sizes.push(burstLog(rig).length - sizes.reduce((all, n) => all + n, 0));
      dueNow(rig);
      assert.ok(sizes.length < 8, "it should take a few drains, not forever");
    }
    const log = burstLog(rig);
    assert.equal(log.length, 60);
    assert.deepEqual([...log].sort(), Array.from({ length: 60 }, (_, n) => "job " + n).sort(), "each exactly once");
    assert.ok(sizes.length >= 2 && sizes.length <= 4, `${sizes.length} drains`);
    assert.ok(sizes[0]! >= 20 && sizes[0]! <= 30, `the first drain ran ${sizes[0]} jobs`);
    assert.ok(Math.min(...lefts) > 200, `a job saw only ${Math.min(...lefts)} calls left`);
    assert.deepEqual(rig.query("select id from core_queue"), []);
  } finally { rig.close(); }
});

test("a job that throws while the failure count can't be written doesn't fail the drain: it is tried again", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { burst: BURST }), pool);
  try {
    ok(await rig.command("burst failjob"));
    dueNow(rig);
    const allow = refuseWrites(rig, /core_failures/);
    let run;
    try { run = await rig.alarm(); } finally { allow(); }
    ok(run!);
    assert.equal(logged(run!, /job broke on purpose/).length >= 1, true);
    assert.deepEqual(rig.query("select tries from core_queue"), [{ tries: 1 }]);
  } finally { rig.close(); }
});

test("the sweep starts no module's sweep past 600 calls: 3 that make 340 each run 2 now and the 3rd from a timer", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { sw1: sweeper("sw1"), sw2: sweeper("sw2"), sw3: sweeper("sw3") }), pool);
  try {
    const first = await rig.schedule("core:sweep");
    ok(first);
    assert.deepEqual(logged(first, /swept/), ["info: [sw1] swept sw1", "info: [sw2] swept sw2"]);
    dueNow(rig);
    const rest = await rig.alarm();
    ok(rest!);
    assert.deepEqual(logged(rest!, /swept/), ["info: [sw3] swept sw3"]);
    assert.equal(await rig.alarm(), undefined, "nothing is left to run");
  } finally { rig.close(); }
});

test("the bus delivers nothing once a run has used its calls: the emitter keeps what it did, and the next event is delivered", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(await withProbes([], { alpha: ALPHA, beta: BETA, burst: BURST }), pool);
  try {
    const burned = await rig.command("burst burn");
    ok(burned);
    assert.match(textOf(lastMessage(burned)), /burned/);
    assert.equal(logged(burned, /\[burst\] trivia:points: not delivered to alpha or the listeners after it, as this run has used its platform calls/).length, 1);
    assert.deepEqual(rig.query("select what from alpha_log"), []);
    const points = await rig.command("alpha points");
    ok(points);
    assert.deepEqual(rig.query("select what from alpha_log").map(row => row.what), ["alpha 5"]);
  } finally { rig.close(); }
});
