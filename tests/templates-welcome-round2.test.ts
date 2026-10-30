// Welcome, round 2 of the critic's review (docs/templates/work/findings.md, "welcome: round 2"): the blocker's probe
// (critic/welcome-r2/decide-failures.test.ts, here as assertions), then a test for each fix. B1 is the blocker, S1 and S2
// the should-fixes, N1-N6 the nice-to-haves in the order the findings list them (the spec lines are docs only). The
// test server is "Server A".
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { DECIDE_TOO_SLOW, DECIDE_UNAVAILABLE } from "../src/app/ai.ts";
import type { GuildMember, GuildRole } from "../src/types.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const A = IDS.guildA;
const WELCOME = "200000000000000041", LOG = "200000000000000045";
const DAY = 86_400_000;

type Who = { id: string; name: string };
const who = (n: number, name: string): Who => ({ id: `3000000000000002${String(n).padStart(2, "0")}`, name });

// ---- The test server, as each test sets it ----

const world = { members: 300, systemChannel: WELCOME as string | null, joinedAt: new Map<string, number>(), powers: new Map<string, GuildRole["permissions"]>() };
{
  const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
  const original = { getServer: host.getServer!, fetchMember: host.fetchMember!, listRoles: host.listRoles! };
  // Roles a test gives permissions to are in the server with them (the preview's own roles have none).
  host.listRoles = async function (this: unknown, ...args: never[]) {
    const listed = await original.listRoles.apply(this, args) as GuildRole[];
    const given = [...world.powers].map(([id, permissions]): GuildRole => ({ id, name: `Role ${id.slice(-2)}`, color: 0, position: 5, hoist: false, mentionable: false, managed: false, permissions }));
    return [...listed.filter(found => !world.powers.has(found.id)), ...given];
  };
  host.getServer = async function (this: unknown, ...args: never[]) {
    const server = await original.getServer.apply(this, args) as Record<string, unknown>;
    return { ...server, name: "Server A", members: world.members, systemChannel: world.systemChannel, icon: null };
  };
  host.fetchMember = async function (this: unknown, ...args: never[]) {
    const member = await original.fetchMember.apply(this, args) as GuildMember;
    return { ...member, joinedAt: world.joinedAt.get(member.id) ?? member.joinedAt };
  };
}

// ---- Reading what happened ----

const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const sent = (run: Run, channel?: string) => called(run, "send").filter(call => channel === undefined || call.args[0] === channel).map(call => call.args[1]);
const stateOf = (rig: TemplateRig) => JSON.parse(rig.query<{ data: string }>("select data from welcome_state where guild_id = ?", A)[0]?.data ?? "{}");
const joinRow = (rig: TemplateRig, user: string) => rig.query<Record<string, unknown>>("select * from welcome_joins where guild_id = ? and user_id = ?", A, user)[0];
const timers = (rig: TemplateRig, kind: string) => rig.query<{ key: string; due: number; data: string | null }>("select key, due, data from core_timers where module = 'welcome' and kind = ?", kind);
const lastReplyId = (run: Run) => [...run.actions].reverse().find(action => action.type === "reply") as { id: string } | undefined;
const quiet = (rig: TemplateRig) => patchState(rig, { lastCard: 0, batchDue: null, waveUntil: 0 });
function patchState(rig: TemplateRig, change: Record<string, unknown>) {
  rig.exec("insert into welcome_state (guild_id, data) values (?, ?) on conflict (guild_id) do update set data = excluded.data", A, JSON.stringify({ ...stateOf(rig), ...change }));
}
function setWelcome(rig: TemplateRig, values: Record<string, unknown>) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'welcome'", A);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'welcome', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify({ ...(row ? JSON.parse(row.value) : {}), ...values }));
}
/** Bring these kinds of welcome's timers due now, and fire core's alarm. */
async function fire(rig: TemplateRig, ...kinds: string[]): Promise<Run> {
  for (const kind of kinds) rig.exec("update core_timers set due = ? where module = 'welcome' and kind = ?", Date.now() - 1, kind);
  rig.alarms.set("core:timer", Date.now());
  const run = await rig.alarm();
  assert.ok(run, "the timer alarm was set");
  return run;
}
/** Welcome alone, or with the modules given, in a fresh rig whose tables exist. */
async function open(from: string[] | Record<string, string> = ["welcome"]): Promise<TemplateRig> {
  Object.assign(world, { members: 300, systemChannel: WELCOME });
  world.joinedAt.clear();
  world.powers.clear();
  const rig = await TemplateRig.start(from, pool);
  assert.equal((await rig.command("help")).outcome.ok, true);
  return rig;
}
const ok = (run: Run | undefined) => assert.equal(run?.outcome.ok, true, run?.outcome.error);

// ---- B1: only the budget (and a refused request) goes to the pattern; any other camel failure waits ----

/** What camel's `ctx.decide` throws when it is out, slow, down, or has no budget (src/app/ai.ts), word for word. */
const OUTAGES: Array<[string, string]> = [
  ["camel's outage or network error (5xx, no answer)", "The decision failed; try again"],
  ["camel's timeout", DECIDE_TOO_SLOW],
  ["decisions down for a while", DECIDE_UNAVAILABLE],
];
const NO_BUDGET: Array<[string, string]> = [
  ["the bot's AI budget used up", "This bot has used today's AI budget ($5); it resets at midnight UTC"],
  ["camel's own spending limit", "AI is unavailable right now: the AI service's spending limit has been reached"],
  ["a request camel refused", "ctx.decide's request was refused: the state is too large"],
];

for (const [what, error] of OUTAGES) {
  test(`B1: ${what} is a wait: the name isn't posted unchecked, the card asks again, and a later answer decides`, { skip, timeout: 60_000 }, async () => {
    const rig = await open();
    let said: string | null = error;
    rig.decide = (async (request: { items: Array<{ state: string }> }) => {
      if (said !== null) throw new Error(said);
      return { results: request.items.map(() => ({ answers: { unfit: { type: "noul", noul: 0.95 } } })) };
    }) as typeof rig.decide;
    try {
      const rude = who(21, "Rude Name");
      const first = await rig.member("join", { user: rude });
      ok(first);
      assert.deepEqual(sent(first, WELCOME), [], "no card yet, so no name is posted");
      assert.equal(joinRow(rig, rude.id)!.state, "waiting");
      assert.ok(Math.abs(timers(rig, "flush")[0]!.due - (Date.now() + 30_000)) < 5_000, "asks again in 30 s");
      assert.ok(stateOf(rig).namesBusySince > 0);

      said = null;
      const done = await fire(rig, "flush");
      const card = textOf(sent(done, WELCOME)[0]);
      assert.match(card, /## Welcome!/);
      assert.doesNotMatch(card, /Rude Name/, "camel answered: unfit, so the card names nobody");
      assert.equal(stateOf(rig).namesBusySince, 0);
    } finally { rig.close(); }
  });
}

for (const [what, error] of NO_BUDGET) {
  test(`B1: ${what} is not a wait: the pattern decides at once, and the card goes`, { skip, timeout: 60_000 }, async () => {
    const rig = await open();
    rig.decide = (async () => { throw new Error(error); }) as typeof rig.decide;
    try {
      const run = await rig.member("join", { user: who(22, "Fine Name") });
      ok(run);
      assert.match(textOf(sent(run, WELCOME)[0]), /## Welcome, Fine Name!/);
      assert.equal(stateOf(rig).namesBusySince, 0);
    } finally { rig.close(); }
  });
}

// ---- S1: the raid-end line counts the people who get roles ----

const RAIDER = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "raider", title: "Raider",
  manifest: { commands: [{ name: "raid", group: "raider", description: "Raid mode", options: [{ name: "on", description: "On", type: "boolean", required: true }] }] },
  async command(event, ctx, core) {
    if (event.options.on) await core.raid.start(event.guild ?? "", { by: "raider", reason: "a test", force: true });
    else await core.raid.end(event.guild ?? "", event.user.id);
    await ctx.reply({ content: "ok", ephemeral: true });
  },
});`;
/** Welcome with a test module that can turn raid mode on and off. */
async function openWithRaids(): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["welcome"]);
  return open({ ...files, "bot.ts": botTs([...modules, "raider"]), "lib/raider/index.ts": RAIDER });
}
const raidEndLines = (rig: TemplateRig) => rig.query<{ line: string }>("select line from welcome_log where guild_id = ? and kind = 'raid' and line like '%raid is over%'", A).map(row => row.line);
const roleJobs = (rig: TemplateRig) => rig.query<{ data: string }>("select data from core_queue where module = 'welcome' and kind = 'role' order by id").map(row => JSON.parse(row.data) as { user: string; role: string });
/** The rules page's I agree, pressed by someone. */
async function agree(rig: TemplateRig, person: Who, joined: number): Promise<void> {
  world.joinedAt.set(person.id, joined);
  const rules = lastReplyId(await rig.click("welcome:rules", { user: person }))!.id;
  ok(await rig.click("welcome:agree", { messageId: rules, user: person }));
}

test("S1: the raid-end line says how many people get roles, counting the jobs queued: one for only the I agree role, each person once, and no line when nothing is owed", { skip, timeout: 120_000 }, async () => {
  const rig = await openWithRaids();
  try {
    setWelcome(rig, { logChannel: LOG, when: "rules", agreeRole: IDS.roleA, autoRoles: [] });
    patchState(rig, { rules: ["Be kind."] });

    // Only the I agree role was held (there are no join roles): one person, and not "join roles".
    ok(await rig.command("raider raid", { on: true }));
    await agree(rig, who(31, "Old Timer"), Date.now() - 400 * DAY);
    ok(await rig.command("raider raid", { on: false }));
    assert.equal(roleJobs(rig).length, 1);
    assert.deepEqual(raidEndLines(rig), ["🌊 The raid is over. I'm giving 1 person the roles they waited for."]);

    // Join roles and the I agree role: a person who waited for both is one person with two jobs.
    rig.exec("delete from welcome_log");
    rig.exec("delete from core_queue");
    setWelcome(rig, { autoRoles: [IDS.roleB] });
    ok(await rig.command("raider raid", { on: true }));
    await rig.member("join", { user: who(32, "Dee") });
    await agree(rig, who(32, "Dee"), Date.now());
    await rig.member("join", { user: who(33, "Eve") });
    await agree(rig, who(34, "Another Regular"), Date.now() - 400 * DAY);
    ok(await rig.command("raider raid", { on: false }));
    assert.equal(roleJobs(rig).length, 4, "dee: 2, eve: 1, the regular: 1");
    assert.deepEqual(raidEndLines(rig), ["🌊 The raid is over. I'm giving 3 people the roles they waited for."]);

    // Roles that are gone by the time it ends (staff took them off): nothing is queued, so no line says it was.
    rig.exec("delete from welcome_log");
    rig.exec("delete from core_queue");
    ok(await rig.command("raider raid", { on: true }));
    await rig.member("join", { user: who(35, "Fay") });
    setWelcome(rig, { autoRoles: [], agreeRole: null });
    ok(await rig.command("raider raid", { on: false }));
    assert.deepEqual(roleJobs(rig), []);
    assert.deepEqual(raidEndLines(rig), []);
  } finally { rig.close(); }
});

// ---- S2: staff are never shown Discord's raw wait ----

const SLOW = "slow down: a bot can make 30 moderation actions per 60 s";
const BACKLOG = "rate limited by Discord for 2000 ms (try it again later)";
const reply = (run: Run) => textOf(lastMessage(run));

test("S2: when Discord says wait, Send a test, Start here and Post here tell the owner to try in a minute, not Discord's words", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const setup = await rig.command("welcome setup");
    const panel = lastReplyId(setup)!.id;
    const menuList = await rig.command("welcome menu");
    const menu = await rig.click("welcome:mn:new", { messageId: lastReplyId(menuList)!.id, values: ["pings"] });
    ok(menu);
    const menuId = String(components(lastMessage(menu)).find(found => String(found.customId).endsWith(":roles"))!.customId).split(":")[2]!;
    const WAIT = /I couldn't (send|post) it( here)?\. Discord asked me to wait\. Try again in a minute\./;

    for (const said of [SLOW, BACKLOG]) {
      rig.refuse.set(WELCOME, said);
      const tested = reply(await rig.click("welcome:su:test", { messageId: panel }));
      assert.match(tested, /I couldn't send it\. Discord asked me to wait\. Try again in a minute\./);
      assert.doesNotMatch(tested, /rate limited|slow down|moderation actions|2000 ms/);
      rig.refuse.delete(WELCOME);

      rig.refuse.set(IDS.general, said);
      const started = reply(await rig.click("welcome:su:start", { messageId: panel }));
      assert.match(started, /I couldn't post it here\. Discord asked me to wait\. Try again in a minute\./);
      assert.doesNotMatch(started, /rate limited|slow down|moderation actions|2000 ms/);
      const posted = reply(await rig.click(`welcome:mb:${menuId}:post`, { messageId: lastReplyId(menuList)!.id }));
      assert.match(posted, WAIT);
      assert.doesNotMatch(posted, /rate limited|slow down|moderation actions|2000 ms/);
      rig.refuse.delete(IDS.general);
    }

    // A refusal (not a wait) still says what Discord said and what to fix.
    rig.refuse.set(WELCOME, "the bot's Discord app lacks the Send Messages permission here (Missing Permissions)");
    assert.match(reply(await rig.click("welcome:su:test", { messageId: panel })), /I couldn't send it\. The bot can't post in <#200000000000000041>/);
  } finally { rig.close(); }
});

// ---- N1: an event's action cap is a wait for welcome's edits and deletes ----

const CAP = "an event may make 200 Discord actions per event";
const START = "200000000000000042";
const cy: Who = { id: IDS.cy, name: "Cy" };
const sentIds = (run: Run, channel: string) => run.actions.flatMap(action => (action.type === "send" && action.channel === channel ? [action.id] : []));
const deleted = (run: Run) => called(run, "delete").map(call => call.args[1] as string);
async function newMenu(rig: TemplateRig, preset: string): Promise<{ panel: string; id: string }> {
  const panel = lastReplyId(await rig.command("welcome menu"))!.id;
  const run = await rig.click("welcome:mn:new", { messageId: panel, values: [preset] });
  ok(run);
  return { panel, id: String(components(lastMessage(run)).find(found => String(found.customId).endsWith(":roles"))!.customId).split(":")[2]! };
}

test("N1: the per-event cap on Discord actions is a wait in welcome: a quick leaver's card, a Start here card, a menu and an old message are tried again, not forgotten", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    // A quick leaver's card: the delete hits the cap, so the card row stays and a timer takes the message down later.
    const card = sentIds(await rig.member("join", { user: cy }), WELCOME)[0]!;
    rig.refusals.set("delete", CAP);
    ok(await rig.member("leave", { user: cy }));
    assert.equal(rig.query("select * from welcome_cards where message_id = ?", card).length, 1, "the card is kept until it is deleted");
    assert.equal(timers(rig, "card")[0]?.key, card);
    rig.refusals.delete("delete");
    assert.deepEqual(deleted(await fire(rig, "card")), [card]);
    assert.equal(rig.query("select * from welcome_cards where message_id = ?", card).length, 0);

    // A Start here card and a posted menu whose edits hit the cap: not marked "post it again", edited by a timer.
    const setup = await rig.command("welcome setup", {}, { channel: START });
    const panel = lastReplyId(setup)!.id;
    const startId = sentIds(await rig.click("welcome:su:start", { messageId: panel, channel: START }), START)[0]!;
    const menu = await newMenu(rig, "colors");
    const posted = sentIds(await rig.click(`welcome:mb:${menu.id}:post`, { messageId: menu.panel, channel: START }), START)[0]!;
    rig.refusals.set(`edit:${startId}`, CAP);
    rig.refusals.set(`edit:${posted}`, CAP);
    ok(await rig.click("welcome:ru:common", { messageId: panel, channel: START }));
    const red = (JSON.parse(rig.query<{ data: string }>("select data from welcome_menus where menu_id = ?", Number(menu.id))[0]!.data).roles as Array<{ id: string }>)[0]!;
    ok(await rig.click(`welcome:mb:${menu.id}:roles`, { messageId: menu.panel, values: [red.id] }));
    assert.equal(stateOf(rig).start.ok, true, "the Start here card isn't given up on");
    assert.equal(timers(rig, "start")[0]?.key, A);
    assert.equal(timers(rig, "menu")[0]?.key, menu.id);
    rig.refusals.delete(`edit:${startId}`);
    rig.refusals.delete(`edit:${posted}`);
    const edits = called(await fire(rig, "start", "menu"), "edit").map(call => call.args[1]);
    assert.ok(edits.includes(startId) && edits.includes(posted), "both are edited by the timers");

    // An old Start here card, when the new one goes elsewhere: its delete is a timer.
    rig.refusals.set("delete", CAP);
    ok(await rig.click("welcome:su:start", { messageId: panel, channel: WELCOME }));
    assert.equal(timers(rig, "delete")[0]?.key, startId);
    rig.refusals.delete("delete");
    assert.deepEqual(deleted(await fire(rig, "delete")), [startId]);
  } finally { rig.close(); }
});

// ---- N2: one name camel can't read doesn't hold the card or throw away the answers for the others ----

const busyBatch = (rig: TemplateRig) => patchState(rig, { lastCard: Date.now() - 5_000 });
const logLines = (rig: TemplateRig, kind: string) => rig.query<{ line: string; user_id: string }>("select line, user_id from welcome_log where guild_id = ? and kind = ? order by at", A, kind);

test("N2: a card whose names camel answers for all but one goes at once: the answered names are kept, and only the unanswered one is left out (and the log says it wasn't checked)", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { logChannel: LOG });
    const asked: string[][] = [];
    rig.decide = (async (request: { items: Array<{ state: string }> }) => {
      asked.push(request.items.map(item => item.state));
      return { results: request.items.map(item => item.state === "Unreadable" ? { error: { message: "it failed" } } : { answers: { unfit: { type: "noul", noul: item.state === "Rude Name" ? 0.95 : 0.01 } } }) };
    }) as typeof rig.decide;
    busyBatch(rig);
    const people = [who(41, "Ann"), who(42, "Unreadable"), who(43, "Rude Name"), who(44, "Bob")];
    for (const person of people) ok(await rig.member("join", { user: person }));
    const card = sent(await fire(rig, "flush"), WELCOME).map(textOf);
    assert.equal(card.length, 1, "the card goes now, not in ten minutes");
    assert.equal(asked.length, 1, "camel was asked once");
    assert.match(card[0]!, /Hi <@300000000000000241>, <@300000000000000244> and 2 more,/, "Ann and Bob are named, the other two are 2 more");
    assert.doesNotMatch(card[0]!, /Unreadable|Rude Name|<@300000000000000242>|<@300000000000000243>/);
    assert.equal(joinRow(rig, people[1]!.id)!.state, "hidden");
    assert.equal(joinRow(rig, people[2]!.id)!.state, "hidden");
    assert.equal(stateOf(rig).namesBusySince, 0);
    assert.deepEqual(logLines(rig, "hidden").map(row => row.line).sort(), [
      `🙈 I left <@${people[1]!.id}>'s name out of the welcome. I couldn't check it.`,
      `🙈 I left <@${people[2]!.id}>'s name out of the welcome. It looked rude or like an ad.`,
    ].sort());

    // Nobody answered (every name's check failed, like camel being out): the card still waits, as before.
    quiet(rig);
    busyBatch(rig);
    rig.decide = (async (request: { items: Array<{ state: string }> }) => ({ results: request.items.map(() => ({ error: { message: "it failed" } })) })) as typeof rig.decide;
    for (const person of [who(45, "Cat"), who(46, "Dan")]) ok(await rig.member("join", { user: person }));
    assert.deepEqual(sent(await fire(rig, "flush"), WELCOME), []);
    assert.ok(stateOf(rig).namesBusySince > 0);
  } finally { rig.close(); }
});

// ---- N3: a regular who agreed in a raid is a regular when they leave ----

test("N3: a regular whose only row is the quiet one from agreeing in a raid gets a goodbye and lowers the count when they leave, as one with no row does", { skip, timeout: 60_000 }, async () => {
  const rig = await openWithRaids();
  try {
    setWelcome(rig, { goodbye: true, when: "rules", agreeRole: IDS.roleA, autoRoles: [] });
    patchState(rig, { rules: ["Be kind."], count: 50 });
    const regular = who(51, "Old Timer");
    ok(await rig.command("raider raid", { on: true }));
    await agree(rig, regular, Date.now() - 400 * DAY);
    ok(await rig.command("raider raid", { on: false }));
    assert.equal(joinRow(rig, regular.id)!.state, "quiet", "agreeing in a raid left a quiet row with their old join date");

    const left = await rig.member("leave", { user: regular });
    ok(left);
    assert.deepEqual(sent(left, WELCOME), ["**Old Timer** left. We're 49 now."]);
    assert.equal(stateOf(rig).count, 49);

    // Someone still waiting for the rules (a recent join, a quiet row) is not counted and gets no goodbye, as before.
    const waiting = who(52, "Just Joined");
    await rig.member("join", { user: waiting });
    assert.equal(joinRow(rig, waiting.id)!.state, "quiet");
    const gone = await rig.member("leave", { user: waiting });
    assert.deepEqual(sent(gone, WELCOME), []);
    assert.equal(stateOf(rig).count, 49);
  } finally { rig.close(); }
});

// ---- N4, N6: a menu role that has gained staff powers is not given, and staff are told plainly ----

const bo: Who = { id: IDS.bo, name: "Bo" };
const roleHeld = (rig: TemplateRig, user: string, role: string) => rig.roles.get(user)?.has(role) === true;

test("N4, N6: a role that gained Kick, Ban or Admin since it went into a menu is taken out at the next press, not given (taking one off still works); staff read what was done first", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const menu = await newMenu(rig, "empty");
    const data = () => JSON.parse(rig.query<{ data: string }>("select data from welcome_menus where menu_id = ?", Number(menu.id))[0]!.data);
    const roles = [IDS.roleA, IDS.roleB, IDS.roleC];
    rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...data(), roles: roles.map((id, at) => ({ id, name: `Pick ${at}`, ...(id === IDS.roleA ? { emoji: "🎨" } : {}) })), title: "Colors" }), Number(menu.id));
    const posted = sentIds(await rig.click(`welcome:mb:${menu.id}:post`, { messageId: menu.panel, channel: START }), START)[0]!;
    const press = (role: string, user: Who = cy) => {
      rig.exec("delete from welcome_clicks");
      return rig.click(`welcome:r:${menu.id}:${role}`, { messageId: posted, user });
    };
    const ids = () => data().roles.map((found: { id: string }) => found.id);
    const problems = () => rig.query<{ detail: string }>("select detail from core_problems where module = 'welcome' and purpose = 'role-menu'")[0]?.detail ?? "";

    // As it was put in, a role is given (one listRoles call checks it).
    const first = await press(IDS.roleA, bo);
    assert.match(reply(first), /Added/);
    assert.equal(roleHeld(rig, bo.id, IDS.roleA), true);
    assert.equal(called(first, "listRoles").length, 1);

    // Now it can Ban: the next press gives nothing, takes it out of the menu and its post, and the staff are told.
    world.powers.set(IDS.roleA, ["ban"]);
    const refused = await press(IDS.roleA);
    assert.match(reply(refused), /That role isn't in this menu any more\./);
    assert.equal(roleHeld(rig, cy.id, IDS.roleA), false);
    assert.deepEqual(ids(), [IDS.roleB, IDS.roleC]);
    const edit = called(refused, "edit").find(found => found.args[1] === posted);
    assert.ok(edit && !JSON.stringify(edit.args[2]).includes(`welcome:r:${menu.id}:${IDS.roleA}`), "the posted menu loses its button");
    assert.equal(problems(), `I took <@&${IDS.roleA}> out of the menu "Colors". <@&${IDS.roleA}> can moderate or change the server, so I left it out.`);

    // Taking a role off is never refused: bo may still let go of the one they have, with no powers check.
    rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...data(), roles: [{ id: IDS.roleA, name: "Pick 0" }] }), Number(menu.id));
    const off = await press(IDS.roleA, bo);
    assert.match(reply(off), /Took off/);
    assert.equal(roleHeld(rig, bo.id, IDS.roleA), false);
    assert.equal(called(off, "listRoles").length, 0);

    // Kick and Admin are the same, and a wait from Discord for the check is a wait for the member, not a refusal.
    for (const power of ["kick", "administrator"] as const) {
      world.powers.set(IDS.roleB, [power]);
      rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...data(), roles: [{ id: IDS.roleB, name: "Pick 1" }] }), Number(menu.id));
      assert.match(reply(await press(IDS.roleB)), /That role isn't in this menu any more\./);
      assert.equal(roleHeld(rig, cy.id, IDS.roleB), false, power);
    }
    world.powers.clear();
    rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...data(), roles: [{ id: IDS.roleC, name: "Pick 2" }] }), Number(menu.id));
    rig.refusals.set("listRoles", "rate limited by Discord for 2000 ms (try it again later)");
    assert.match(reply(await press(IDS.roleC)), /Lots of people are changing roles right now\. Try again in a minute\./);
    assert.equal(roleHeld(rig, cy.id, IDS.roleC), false);
    assert.deepEqual(ids(), [IDS.roleC], "still in the menu");
    rig.refusals.delete("listRoles");
    assert.match(reply(await press(IDS.roleC)), /Added/);
    assert.equal(roleHeld(rig, cy.id, IDS.roleC), true);
  } finally { rig.close(); }
});

// ---- N5: a server the bot has left does not keep a batch timer going ----

test("N5: when the server can't be read for a reason that isn't a wait (the bot left it), the batch is cleared and the sweep doesn't set it going again; a wait still holds it", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    busyBatch(rig);
    const ann = who(61, "Ann");
    ok(await rig.member("join", { user: ann }));
    assert.equal(timers(rig, "flush").length, 1);

    // A wait: held, due again soon.
    rig.refusals.set("getServer", "rate limited by Discord for 2000 ms (try it again later)");
    ok(await fire(rig, "flush"));
    assert.ok(stateOf(rig).batchDue > Date.now(), "held");
    assert.equal(timers(rig, "flush").length, 1);

    // The bot isn't in the server any more: nothing to flush, so the batch is cleared and no timer is left.
    rig.refusals.set("getServer", "Unknown Guild (10004)");
    ok(await fire(rig, "flush"));
    assert.equal(stateOf(rig).batchDue, null);
    assert.deepEqual(timers(rig, "flush"), []);
    assert.deepEqual(rig.query("select what, detail from core_failures where module = 'welcome'"), []);
    // The hourly sweep finds nothing overdue, and its daily clean-up goes on.
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(timers(rig, "flush"), []);

    // Added back: the next join starts a batch again, and the person who waited is on its card.
    rig.refusals.delete("getServer");
    busyBatch(rig);
    const bob = who(62, "Bob");
    ok(await rig.member("join", { user: bob }));
    const card = sent(await fire(rig, "flush"), WELCOME).map(textOf);
    assert.equal(card.length, 1);
    assert.match(card[0]!, /<@300000000000000261> and <@300000000000000262>/);
  } finally { rig.close(); }
});
