// Welcome, after its first review: the 12 probes the reviewer wrote,
// then each fix's own tests. The theme is "wait" (isBusy): when Discord or camel says wait, a name is never posted
// unchecked, a join is never lost, and Discord and the database never end up out of step. Each test names the finding it
// covers (B1-B3 blockers, S1-S10 should-fixes, N1-N6 nice-to-haves). The test server is "Server A" as in the main file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { GuildMember, ServerInfo } from "../src/types.ts";
import { checkBot, checkBotClean, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const A = IDS.guildA;
const WELCOME = "200000000000000041", LOG = "200000000000000045";
const SLOW = "slow down: a bot can make 30 moderation actions per 60 s";
const BACKLOG = "rate limited by Discord for 2000 ms (try it again later)";
const AI_BUSY = "The AI service is busy; try again in a moment";
const DAY = 86_400_000;

type Who = { id: string; name: string };
const who = (n: number, name: string): Who => ({ id: `3000000000000002${String(n).padStart(2, "0")}`, name });
const cy: Who = { id: IDS.cy, name: "Cy" }, bo: Who = { id: IDS.bo, name: "Bo" };

// ---- The test server, as each test sets it ----

const world = {
  members: 300, systemChannel: WELCOME as string | null, joinedAt: new Map<string, number>(), perms: new Map<string, string[]>(),
  /** Reads of the server in one event that go through before Discord says wait (null: it never does). */
  serverReads: null as number | null,
};
const readsOfServer = new WeakMap<object, number>();
{
  const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
  const original = { getServer: host.getServer!, fetchMember: host.fetchMember!, memberPermissions: host.memberPermissions! };
  // Permissions a test gives someone (a staff member's, say); everyone else's are the preview's.
  host.memberPermissions = async function (this: unknown, ...args: never[]) {
    return world.perms.get(args[1] as unknown as string) ?? await original.memberPermissions.apply(this, args);
  };
  host.getServer = async function (this: unknown, ...args: never[]) {
    const reads = (readsOfServer.get(this as object) ?? 0) + 1;
    readsOfServer.set(this as object, reads);
    if (world.serverReads !== null && reads > world.serverReads) throw new Error(BACKLOG);
    const server = await original.getServer.apply(this, args) as ServerInfo;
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
const sentIds = (run: Run, channel: string) => run.actions.flatMap(action => (action.type === "send" && action.channel === channel ? [action.id] : []));
const deleted = (run: Run) => called(run, "delete").map(call => call.args[1] as string);
const roleCalls = (run: Run) => run.calls.filter(call => call.method === "addRole" || call.method === "removeRole").map(call => `${call.method} ${call.args[1]} ${call.args[2]}`);
const lastReplyId = (run: Run) => [...run.actions].reverse().find(action => action.type === "reply") as { id: string } | undefined;
const stateOf = (rig: TemplateRig) => JSON.parse(rig.query<{ data: string }>("select data from welcome_state where guild_id = ?", A)[0]?.data ?? "{}");
function patchState(rig: TemplateRig, change: Record<string, unknown>) {
  rig.exec("insert into welcome_state (guild_id, data) values (?, ?) on conflict (guild_id) do update set data = excluded.data", A, JSON.stringify({ ...stateOf(rig), ...change }));
}
const quiet = (rig: TemplateRig) => patchState(rig, { lastCard: 0, batchDue: null, waveUntil: 0 });
const busyBatch = (rig: TemplateRig) => patchState(rig, { lastCard: Date.now() - 5_000 });
function setWelcome(rig: TemplateRig, values: Record<string, unknown>) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'welcome'", A);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'welcome', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify({ ...(row ? JSON.parse(row.value) : {}), ...values }));
}
const joinRow = (rig: TemplateRig, user: string) => rig.query<Record<string, unknown>>("select * from welcome_joins where guild_id = ? and user_id = ?", A, user)[0];
const timers = (rig: TemplateRig, kind: string) => rig.query<{ key: string; due: number; data: string | null }>("select key, due, data from core_timers where module = 'welcome' and kind = ?", kind);
const timerKinds = (rig: TemplateRig) => rig.query<{ kind: string }>("select kind from core_timers where module = 'welcome' order by kind").map(row => row.kind);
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
  world.perms.clear();
  world.serverReads = null;
  const rig = await TemplateRig.start(from, pool);
  assert.equal((await rig.command("help")).outcome.ok, true);
  return rig;
}
/** Welcome with switches flipped in its config.ts (ROLE_PINGS, say). */
async function withConfig(change: Record<string, string>): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["welcome"]);
  let config = files["lib/welcome/config.ts"]!;
  for (const [from, to] of Object.entries(change)) {
    assert.ok(config.includes(from), from);
    config = config.replace(from, to);
  }
  return { ...files, "lib/welcome/config.ts": config };
}
const ok = (run: Run | undefined) => assert.equal(run?.outcome.ok, true, run?.outcome.error);

// ---- B1: Ping a role is off in code ----

test("B1: Ping a role is off (ROLE_PINGS = false): no mentionRoles, no setting, no ping on the card; turned on, it all comes back", { skip, timeout: 120_000 }, async () => {
  const alone = await checkBotClean((await assembleTemplate(["welcome"])).files, { pool });
  const composed = await checkBotClean((await assembleTemplate(["tickets", "welcome"])).files, { pool });
  assert.deepEqual(alone.problems, []);
  assert.deepEqual(alone.warnings, []);
  assert.ok(!alone.manifest?.mentionRoles, "welcome alone asks for no role pings");
  assert.ok(!composed.manifest?.mentionRoles, "nor does tickets with welcome");

  // A role stored by a bot that had the setting on is not mentioned either, and setup says nothing about it.
  const rig = await open();
  try {
    setWelcome(rig, { pingRole: IDS.roleA });
    const card = sent(await rig.member("join", { user: cy }), WELCOME)[0];
    assert.doesNotMatch(JSON.stringify(card), /<@&/, "no role mention on the card");
    const panel = textOf(lastMessage(await rig.command("welcome setup")));
    assert.doesNotMatch(panel, /Allow anyone to @mention/);
    const settingsPage = await rig.command("settings");
    const page = await rig.click("core:s:go:welcome:0", { messageId: lastReplyId(settingsPage)!.id });
    assert.doesNotMatch(textOf(lastMessage(page)), /Ping a role/);
  } finally { rig.close(); }

  const files = await withConfig({ "export const ROLE_PINGS: boolean = false;": "export const ROLE_PINGS: boolean = true;" });
  const on = await checkBotClean(files, { pool });
  assert.deepEqual(on.problems, []);
  assert.equal(on.manifest?.mentionRoles, true);
  const rigOn = await open(files);
  try {
    setWelcome(rigOn, { pingRole: IDS.roleA });
    assert.match(JSON.stringify(sent(await rigOn.member("join", { user: cy }), WELCOME)[0]), new RegExp(`<@&${IDS.roleA}>, come say hi!`));
  } finally { rigOn.close(); }
});

// ---- After merging the templates branch: core's isBusy and classifyRefusal ----

test("every kind of wait queues a role change: a 5xx, a timeout, a failed fetch, an event's action cap; a refusal doesn't", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { autoRoles: [IDS.roleA] });
    const queued = () => rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'welcome' and kind = 'role'")[0]!.n;
    let person = 0;
    const joinWith = async (said: string) => {
      rig.exec("delete from core_queue");
      rig.refuseRoles.set(IDS.roleA, said);
      quiet(rig);
      const run = await rig.member("join", { user: who(++person, `Person ${person}`) });
      ok(run);
      assert.equal(called(run, "addRole").length, 1, "the role is tried once");
      assert.equal(sent(run, WELCOME).length, 1, "and the card still goes");
      return queued();
    };
    for (const said of ["Discord API request failed: 503", "The request timed out", "fetch failed", "an event may make 200 Discord actions per event", SLOW]) {
      assert.equal(await joinWith(said), 1, `"${said}" is a wait: the role is queued`);
    }
    assert.equal(await joinWith("Missing Permissions (50013)"), 0, "a refusal is not a wait: nothing is queued");
    assert.equal(stateOf(rig).roleProblem, IDS.roleA);
  } finally { rig.close(); }
});

// ---- Helpers for the tests below ----

const START = "200000000000000042", LOBBY = "200000000000000043";
/** A name check that answers `unfit` with this probability, and records the names it was asked about. */
function names(rig: TemplateRig, mode: { is: "busy" | "item" | "budget" | number }): string[] {
  const asked: string[] = [];
  rig.decide = (async (request: { items: Array<{ state: string }> }) => {
    asked.push(...request.items.map(item => item.state));
    if (mode.is === "busy") throw new Error(AI_BUSY);
    if (mode.is === "budget") throw new Error("the AI budget is used up for today");
    if (mode.is === "item") return { results: request.items.map(() => ({ error: { message: "one of them failed" } })) };
    return { results: request.items.map(() => ({ answers: { unfit: { type: "noul", noul: mode.is } } })) };
  }) as typeof rig.decide;
  return asked;
}
/** Let every timer come due, as often as it takes (a retry sets a new one), until none is left. */
async function settle(rig: TemplateRig, rounds = 8): Promise<void> {
  for (let at = 0; at < rounds; at++) {
    if (!rig.query<{ n: number }>("select count(*) as n from core_timers")[0]!.n) return;
    rig.exec("update core_timers set due = ?", Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    await rig.alarm();
  }
}
/** Every card welcome has put in the welcome channel, across all runs so far. */
const cards = (rig: TemplateRig) => rig.runs.flatMap(run => sentIds(run, WELCOME));
const cardTexts = (rig: TemplateRig) => rig.runs.flatMap(run => sent(run, WELCOME)).map(textOf);
const roleHeld = (rig: TemplateRig, user: string, role: string) => rig.roles.get(user)?.has(role) === true;
const post = async (rig: TemplateRig, menu: { panel: string; id: string }) => {
  const run = await rig.click(`welcome:mb:${menu.id}:post`, { messageId: menu.panel });
  ok(run);
  return { id: sentIds(run, IDS.general)[0]!, run };
};
async function newMenu(rig: TemplateRig, preset: string): Promise<{ panel: string; id: string; run: Run }> {
  const list = await rig.command("welcome menu");
  const panel = lastReplyId(list)!.id;
  const run = await rig.click("welcome:mn:new", { messageId: panel, values: [preset] });
  ok(run);
  const id = String(components(lastMessage(run)).find(found => String(found.customId).endsWith(":roles"))!.customId).split(":")[2]!;
  return { panel, id, run };
}

// ---- B2: a busy name check ----

test("B2: when camel says wait, a name isn't posted unchecked: the card waits and asks again; a budget error, or ten minutes of waiting, leaves it to the pattern", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  const mode: { is: "busy" | "item" | "budget" | number } = { is: "busy" };
  const asked = names(rig, mode);
  try {
    const rude = who(2, "Rude Name");
    const first = await rig.member("join", { user: rude });
    ok(first);
    assert.deepEqual(sent(first, WELCOME), [], "no card yet, so no name is posted");
    assert.equal(joinRow(rig, rude.id)!.state, "waiting");
    assert.ok(Math.abs(timers(rig, "flush")[0]!.due - (Date.now() + 30_000)) < 5_000, "asks again in 30 s");
    assert.ok(stateOf(rig).namesBusySince > 0);
    assert.equal(asked.length, 1);

    // One name's check failing is a wait too (its own error, no answers).
    mode.is = "item";
    assert.deepEqual(sent(await fire(rig, "flush"), WELCOME), []);
    assert.equal(joinRow(rig, rude.id)!.state, "waiting");

    // Camel answers: unfit, so the card says "Welcome!" and names nobody.
    mode.is = 0.95;
    const done = await fire(rig, "flush");
    const card = textOf(sent(done, WELCOME)[0]);
    assert.match(card, /## Welcome!/);
    assert.doesNotMatch(card, /Rude Name/);
    assert.equal(joinRow(rig, rude.id)!.state, "hidden");
    assert.equal(stateOf(rig).namesBusySince, 0);
    assert.equal(cards(rig).length, 1, "one card in all");

    // A group waits as one: nobody on it is named until all are checked.
    quiet(rig);
    mode.is = "busy";
    const group = [who(3, "Ann"), who(4, "Bob")];
    for (const person of group) await rig.member("join", { user: person });
    assert.equal(cards(rig).length, 1);
    mode.is = 0.01;
    const pair = textOf(sent(await fire(rig, "flush"), WELCOME)[0]);
    assert.match(pair, /## Welcome, everyone!\nHi <@300000000000000203> and <@300000000000000204>/);
    assert.equal(cards(rig).length, 2);

    // Camel busy for ten minutes: the pattern alone decides, as with no budget.
    quiet(rig);
    patchState(rig, { namesBusySince: Date.now() - 11 * 60_000 });
    mode.is = "busy";
    const before = asked.length;
    const late = textOf(sent(await rig.member("join", { user: who(5, "Dee") }), WELCOME)[0]);
    assert.match(late, /## Welcome, Dee!/);
    assert.equal(asked.length, before, "not asked again");
    assert.equal(stateOf(rig).namesBusySince, 0);

    // A budget error is not a wait: the pattern decides at once.
    quiet(rig);
    mode.is = "budget";
    assert.match(textOf(sent(await rig.member("join", { user: who(6, "Eve") }), WELCOME)[0]), /## Welcome, Eve!/);
    assert.equal(stateOf(rig).namesBusySince, 0);

    // A pattern ad is hidden without asking.
    quiet(rig);
    mode.is = "busy";
    const ad = await rig.member("join", { user: who(7, "join discord.gg/abc") });
    assert.match(textOf(sent(ad, WELCOME)[0]), /## Welcome!\nWelcome to \*\*Server A\*\*, new member!/);

    // Everyone waiting leaves while camel is busy: the wait is forgotten, not carried to the next card.
    quiet(rig);
    const gone = who(8, "Gone Soon");
    await rig.member("join", { user: gone });
    assert.ok(stateOf(rig).namesBusySince > 0);
    await rig.member("leave", { user: gone });
    await fire(rig, "flush");
    assert.equal(stateOf(rig).namesBusySince, 0);
    assert.equal(stateOf(rig).batchDue, null);
  } finally { rig.close(); }
});

// ---- B3: a join, a flush and I agree end with the person welcomed once, by a checked name, with one card ----

type Step = { step: string; holds: boolean; on(rig: TemplateRig, mode: { is: "busy" | number }): void; off(rig: TemplateRig, mode: { is: "busy" | number }): void };
const STEPS: Step[] = [
  { step: "the server read", holds: true, on: rig => rig.refusals.set("getServer", BACKLOG), off: rig => rig.refusals.delete("getServer") },
  { step: "the name check", holds: true, on: (_, mode) => { mode.is = "busy"; }, off: (_, mode) => { mode.is = 0.01; } },
  { step: "the post", holds: true, on: rig => rig.refuse.set(WELCOME, SLOW), off: rig => rig.refuse.delete(WELCOME) },
  { step: "the role", holds: false, on: rig => rig.refuseRoles.set(IDS.roleA, SLOW), off: rig => rig.refuseRoles.delete(IDS.roleA) },
  { step: "the join log's post", holds: false, on: rig => rig.refuse.set(LOG, SLOW), off: rig => rig.refuse.delete(LOG) },
];

for (const { step, holds, on, off } of STEPS) {
  test(`B3: Discord or camel waiting at ${step} of a join, a flush and I agree: welcomed once, by a checked name, with one card`, { skip, timeout: 60_000 }, async () => {
    // A join in a quiet spell.
    const rig = await open();
    const mode: { is: "busy" | number } = { is: 0.01 };
    const asked = names(rig, mode);
    try {
      setWelcome(rig, { autoRoles: [IDS.roleA], logChannel: LOG });
      on(rig, mode);
      const run = await rig.member("join", { user: cy });
      ok(run);
      assert.ok(joinRow(rig, cy.id), "the join is kept");
      off(rig, mode);
      await settle(rig);
      assert.equal(cards(rig).length, 1, "one card");
      assert.match(cardTexts(rig)[0]!, /## Welcome, Cy!/);
      assert.ok(asked.includes("Cy"), "the name was checked");
      assert.equal(roleHeld(rig, cy.id, IDS.roleA), true, "the role");
      const row = joinRow(rig, cy.id)!;
      assert.equal(row.state, "welcomed");
      assert.ok(row.card_id);
      assert.equal(rig.query("select * from welcome_cards").length, 1);
      assert.equal(rig.query("select * from welcome_log").length, 0, "the join log has nothing left to say");
      const logged = rig.runs.flatMap(found => sent(found, LOG)).map(textOf).join("\n");
      assert.equal(logged.match(new RegExp(`<@${cy.id}> joined`, "g"))?.length, 1, "one line in the join log");
    } finally { rig.close(); }

    // A batch whose flush timer meets the wait.
    const batch = await open();
    const batchMode: { is: "busy" | number } = { is: 0.01 };
    const batchAsked = names(batch, batchMode);
    try {
      setWelcome(batch, { logChannel: LOG });
      busyBatch(batch);
      for (const person of [who(11, "Dee"), who(12, "Eve")]) ok(await batch.member("join", { user: person }));
      on(batch, batchMode);
      ok(await fire(batch, "flush"));
      assert.equal(joinRow(batch, who(11, "").id)!.state, holds ? "waiting" : "welcomed");
      off(batch, batchMode);
      await settle(batch);
      assert.equal(cards(batch).length, 1, "one card for both");
      assert.match(cardTexts(batch)[0]!, /## Welcome, everyone!/);
      assert.ok(batchAsked.includes("Dee") && batchAsked.includes("Eve"));
      assert.equal(batch.query("select * from welcome_joins where state = 'welcomed'").length, 2);
    } finally { batch.close(); }

    // I agree, when Welcome them waits for the rules.
    const agree = await open();
    const agreeMode: { is: "busy" | number } = { is: 0.01 };
    const agreeAsked = names(agree, agreeMode);
    try {
      setWelcome(agree, { when: "rules", agreeRole: IDS.roleA, logChannel: LOG });
      patchState(agree, { rules: ["Be kind."] });
      assert.deepEqual(sent(await agree.member("join", { user: cy }), WELCOME), []);
      world.joinedAt.set(cy.id, Date.now());
      const shown = await agree.click("welcome:rules", { user: cy });
      const rulesId = lastReplyId(shown)!.id;
      on(agree, agreeMode);
      const pressed = await agree.click("welcome:agree", { messageId: rulesId, user: cy });
      ok(pressed);
      assert.ok(joinRow(agree, cy.id), "the press is kept");
      off(agree, agreeMode);
      await settle(agree);
      assert.equal(cards(agree).length, 1, "one card");
      assert.match(cardTexts(agree)[0]!, /## Welcome, Cy!/);
      assert.ok(agreeAsked.includes("Cy"));
      assert.equal(roleHeld(agree, cy.id, IDS.roleA), true);
      const again = await agree.click("welcome:agree", { messageId: rulesId, user: cy });
      assert.match(textOf(lastMessage(again)), /You've already agreed\. Thanks!/);
      assert.equal(cards(agree).length, 1, "pressing again adds no card");
    } finally { agree.close(); }
  });
}

test("B3: a wait on the very first read of I agree (the member) changes nothing, and the next press works", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { when: "rules", agreeRole: IDS.roleA });
    patchState(rig, { rules: ["Be kind."] });
    world.joinedAt.set(cy.id, Date.now());
    const shown = await rig.click("welcome:rules", { user: cy });
    const rulesId = lastReplyId(shown)!.id;
    rig.refusals.set("fetchMember", BACKLOG);
    await rig.click("welcome:agree", { messageId: rulesId, user: cy });
    assert.equal(roleHeld(rig, cy.id, IDS.roleA), false);
    assert.equal(joinRow(rig, cy.id), undefined);
    rig.refusals.delete("fetchMember");
    const second = await rig.click("welcome:agree", { messageId: rulesId, user: cy });
    assert.match(textOf(lastMessage(second)), /Thanks for agreeing! 🎉 You now have/);
    assert.equal(cards(rig).length, 1);
  } finally { rig.close(); }
});

test("B3: the DM waits for Discord, or camel, in the queue", { skip, timeout: 60_000 }, async () => {
  const files = await withConfig({ "export const WELCOME_DM: boolean = false;": "export const WELCOME_DM: boolean = true;" });
  for (const refused of ["getServer", "dm"]) {
    const rig = await open(files);
    try {
      setWelcome(rig, { dm: true });
      // The card needs the server too, so the DM's wait is the second read of it: the first goes through.
      rig.refusals.set(refused, BACKLOG);
      const run = await rig.member("join", { user: cy });
      ok(run);
      if (refused === "dm") assert.equal(cards(rig).length, 1);
      assert.equal(rig.query<{ n: number }>("select count(*) as n from core_queue where kind = 'dm'")[0]!.n, 1, `a DM job waits when ${refused} is busy`);
      rig.refusals.delete(refused);
      await settle(rig);
      assert.equal(rig.query<{ n: number }>("select count(*) as n from core_queue")[0]!.n, 0, "the DM went");
      const sentDm = rig.runs.flatMap(found => called(found, "dm")).length;
      assert.ok(sentDm >= 1);
    } finally { rig.close(); }
  }
});

// ---- B3: a leave, and S3: edits and deletes that wait ----

test("B3, S3: a leave never throws a wait: the leaver stays left, and the card and the goodbye are tried again", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { goodbye: true });
    // A quick leaver on a single card, with the delete waiting.
    const card = sentIds(await rig.member("join", { user: cy }), WELCOME)[0]!;
    rig.refusals.set("delete", BACKLOG);
    const gone = await rig.member("leave", { user: cy });
    ok(gone);
    assert.ok(joinRow(rig, cy.id)!.left_at);
    assert.equal(rig.query("select * from welcome_cards where message_id = ?", card).length, 1, "the card is kept until it is deleted");
    assert.equal(timers(rig, "card")[0]?.key, card);
    rig.refusals.delete("delete");
    assert.deepEqual(deleted(await fire(rig, "card")), [card]);
    assert.equal(rig.query("select * from welcome_cards where message_id = ?", card).length, 0);
    assert.deepEqual(timers(rig, "card"), []);

    // A group card drawn again for the rest, with the server read waiting: the same.
    busyBatch(rig);
    const trio = [who(21, "Ann"), who(22, "Bob"), who(23, "Dee")];
    for (const person of trio) await rig.member("join", { user: person });
    const group = sentIds(await fire(rig, "flush"), WELCOME)[0]!;
    rig.refusals.set("getServer", BACKLOG);
    ok(await rig.member("leave", { user: trio[2]! }));
    assert.equal(timers(rig, "card")[0]?.key, group);
    rig.refusals.delete("getServer");
    const redrawn = await fire(rig, "card");
    const edit = called(redrawn, "edit").find(found => found.args[1] === group);
    assert.ok(edit && !textOf(edit.args[2]).includes(trio[2]!.id) && textOf(edit.args[2]).includes(trio[0]!.id));
    // Run again by mistake, it finds the card as it should be and does nothing.
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('welcome', ?, 'card', ?, ?, null, 0)", A, group, Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    const twice = await rig.alarm();
    assert.deepEqual([...called(twice!, "edit"), ...called(twice!, "delete")], []);
  } finally { rig.close(); }
});

test("B3, S4: a goodbye waits for Discord and is said once, and only for someone a card named", { skip, timeout: 60_000 }, async () => {
  for (const refused of [{ getServer: BACKLOG }, { "send:200000000000000041": SLOW }] as Array<Record<string, string>>) {
    const rig = await open();
    try {
      setWelcome(rig, { goodbye: true });
      await rig.member("join", { user: cy });
      rig.exec("update welcome_joins set joined_at = ?, welcomed_at = ? where user_id = ?", Date.now() - 2 * DAY, Date.now() - 2 * DAY, cy.id);
      for (const [method, said] of Object.entries(refused)) rig.refusals.set(method, said);
      const left = await rig.member("leave", { user: cy });
      ok(left);
      assert.ok(joinRow(rig, cy.id)!.left_at, "markLeft stays");
      const posted = cards(rig).length;
      assert.equal(posted, 1, "only the welcome card so far");
      assert.equal(timers(rig, "bye").length, 1);
      for (const method of Object.keys(refused)) rig.refusals.delete(method);
      const later = await fire(rig, "bye");
      assert.deepEqual(sent(later, WELCOME), [`**Cy** left. We're ${stateOf(rig).count} now.`]);
      assert.equal(cards(rig).length, posted + 1, "said once");
      assert.deepEqual(timers(rig, "bye"), []);
    } finally { rig.close(); }
  }
});

test("S4: no goodbye for a name nobody checked: waiting in a batch, waiting for rules, welcomed in a wave or a raid, hidden; an old member's passes a link check", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { goodbye: true });
    world.members = 20_000;
    names(rig, { is: 0.99 });
    const spam = who(7, "Buy followers cheap");
    patchState(rig, { lastCard: Date.now() - 60_000, count: 20_000 });
    await rig.member("join", { user: spam });
    assert.equal(joinRow(rig, spam.id)!.state, "waiting");
    rig.exec("update welcome_joins set joined_at = ? where user_id = ?", Date.now() - 11 * 60_000, spam.id);
    assert.deepEqual(sent(await rig.member("leave", { user: spam }), WELCOME), [], "waiting in a big server's batch");

    // Welcomed in a wave (no card): no goodbye, even after two days.
    quiet(rig);
    patchState(rig, { waveUntil: Date.now() + 5 * 60_000 });
    const raider = who(8, "Buy followers cheap");
    await rig.member("join", { user: raider });
    await fire(rig, "flush");
    assert.equal(joinRow(rig, raider.id)!.state, "welcomed");
    assert.equal(joinRow(rig, raider.id)!.card_id, null);
    rig.exec("update welcome_joins set joined_at = ? where user_id = ?", Date.now() - 2 * DAY, raider.id);
    patchState(rig, { waveUntil: 0 });
    assert.deepEqual(sent(await rig.member("leave", { user: raider }), WELCOME), [], "welcomed in a wave");

    // Waiting for the rules ("quiet"), and a name left out ("hidden").
    setWelcome(rig, { when: "rules" });
    const quietOne = who(9, "Quiet One");
    await rig.member("join", { user: quietOne });
    assert.equal(joinRow(rig, quietOne.id)!.state, "quiet");
    rig.exec("update welcome_joins set joined_at = ? where user_id = ?", Date.now() - 2 * DAY, quietOne.id);
    assert.deepEqual(sent(await rig.member("leave", { user: quietOne }), WELCOME), []);
    setWelcome(rig, { when: "auto" });
    quiet(rig);
    patchState(rig, { count: 0 });
    world.members = 300;
    const hidden = who(10, "join discord.gg/abc");
    await rig.member("join", { user: hidden });
    assert.equal(joinRow(rig, hidden.id)!.state, "hidden");
    rig.exec("update welcome_joins set joined_at = ? where user_id = ?", Date.now() - 2 * DAY, hidden.id);
    assert.deepEqual(sent(await rig.member("leave", { user: hidden }), WELCOME), []);

    // An old member (no row) with a link for a name gets none; one without gets the goodbye.
    assert.deepEqual(sent(await rig.member("leave", { user: who(11, "www.spam.example") }), WELCOME), []);
    assert.equal(sent(await rig.member("leave", { user: who(12, "Old Timer") }), WELCOME).length, 1);
  } finally { rig.close(); }
});

test("S3: a Say hi whose edit waits is shown later by the hi timer", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const card = sentIds(await rig.member("join", { user: cy }), WELCOME)[0]!;
    rig.refusals.set("edit", SLOW);
    const hi = await rig.click("welcome:hi", { messageId: card, channel: WELCOME, user: bo });
    ok(hi);
    assert.match(textOf(lastMessage(hi)), /You said hi to Cy\. 👋/);
    assert.equal(timers(rig, "hi")[0]?.key, card, "a timer shows it");
    rig.refusals.delete("edit");
    const later = await fire(rig, "hi");
    const [edit] = called(later, "edit");
    assert.match(textOf(edit!.args[2]), /👋 Bo said hi\./);
    assert.deepEqual(timers(rig, "hi"), []);
  } finally { rig.close(); }
});

test("S3: the test card goes even when Discord waits (core runs the timer again), and an old Start here card or menu message is deleted later", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const setup = await rig.command("welcome setup", {}, { channel: START });
    const id = lastReplyId(setup)!.id;
    const tested = await rig.click("welcome:su:test", { messageId: id });
    const testCard = sentIds(tested, WELCOME)[0]!;
    rig.refusals.set("delete", SLOW);
    const waited = await fire(rig, "delete");
    ok(waited);
    assert.equal(timers(rig, "delete").length, 1, "the timer is still there");
    rig.refusals.delete("delete");
    assert.deepEqual(deleted(await fire(rig, "delete")), [testCard]);
    assert.deepEqual(timers(rig, "delete"), []);

    // Posting the Start here card again, with the old one's delete waiting: the old one goes later.
    const first = sentIds(await rig.click("welcome:su:start", { messageId: id, channel: START }), START)[0]!;
    rig.refusals.set("delete", BACKLOG);
    const second = await rig.click("welcome:su:start", { messageId: id, channel: LOBBY });
    ok(second);
    assert.equal(sent(second, LOBBY).length, 1);
    assert.equal(timers(rig, "delete")[0]?.key, first);
    rig.refusals.delete("delete");
    assert.deepEqual(deleted(await fire(rig, "delete")), [first]);

    // A posted menu that is deleted: the same.
    const menu = await newMenu(rig, "colors");
    const posted = await post(rig, menu);
    await rig.click(`welcome:mb:${menu.id}:delete`, { messageId: menu.panel });
    rig.refusals.set("delete", SLOW);
    ok(await rig.click(`welcome:mb:${menu.id}:confirm`, { messageId: menu.panel }));
    assert.equal(rig.query("select * from welcome_menus where menu_id = ?", Number(menu.id)).length, 0);
    assert.equal(timers(rig, "delete")[0]?.key, posted.id);
    rig.refusals.delete("delete");
    assert.deepEqual(deleted(await fire(rig, "delete")), [posted.id]);

    // Posting a menu somewhere else: the old message goes later.
    const more = await newMenu(rig, "pings");
    const there = await post(rig, more);
    rig.refusals.set("delete", SLOW);
    const moved = await rig.click(`welcome:mb:${more.id}:post`, { messageId: more.panel, channel: LOBBY });
    ok(moved);
    assert.equal(timers(rig, "delete")[0]?.key, there.id);
  } finally { rig.close(); }
});

test("S3: a Start here card or a posted menu whose edit waits is edited later", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const setup = await rig.command("welcome setup", {}, { channel: START });
    const id = lastReplyId(setup)!.id;
    const startId = sentIds(await rig.click("welcome:su:start", { messageId: id, channel: START }), START)[0]!;
    const menu = await newMenu(rig, "colors");
    const posted = await post(rig, menu);
    rig.refusals.set(`edit:${startId}`, SLOW);
    rig.refusals.set(`edit:${posted.id}`, SLOW);
    await rig.click("welcome:su:rules", { messageId: id, channel: START });
    // The rule is saved; the card shows it later.
    const ruled = await rig.click("welcome:ru:common", { messageId: id, channel: START });
    assert.equal(stateOf(rig).rules.length, 7);
    ok(ruled);
    assert.equal(timers(rig, "start")[0]?.key, A);
    // The menu's roles changed: the posted message too.
    const red = (JSON.parse(rig.query<{ data: string }>("select data from welcome_menus where menu_id = ?", Number(menu.id))[0]!.data).roles as Array<{ id: string }>)[0]!;
    ok(await rig.click(`welcome:mb:${menu.id}:roles`, { messageId: menu.panel, values: [red.id] }));
    assert.equal(timers(rig, "menu")[0]?.key, menu.id);
    rig.refusals.delete(`edit:${startId}`);
    rig.refusals.delete(`edit:${posted.id}`);
    const later = await fire(rig, "start", "menu");
    const edits = called(later, "edit").map(found => found.args[1]);
    assert.ok(edits.includes(startId), "the Start here card");
    assert.ok(edits.includes(posted.id), "the posted menu");
    assert.deepEqual([...timers(rig, "start"), ...timers(rig, "menu")], []);
  } finally { rig.close(); }
});

// ---- S5: a rejoiner's quick leave ----

test("S5: a rejoiner who leaves within 10 minutes keeps the card from their first stay", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const card = sentIds(await rig.member("join", { user: cy }), WELCOME)[0]!;
    await rig.click("welcome:hi", { messageId: card, channel: WELCOME, user: bo });
    rig.exec("update welcome_joins set joined_at = ?, welcomed_at = ? where user_id = ?", Date.now() - 2 * DAY, Date.now() - 2 * DAY, cy.id);
    await rig.member("leave", { user: cy });
    await rig.member("join", { user: cy });
    const gone = await rig.member("leave", { user: cy });
    assert.deepEqual(deleted(gone), [], "the 2-day-old card stays");
    assert.equal(rig.query("select * from welcome_cards where message_id = ?", card).length, 1);
    // A quick leave within the stay a card was posted in still takes it down.
    quiet(rig);
    const dee = who(31, "Dee");
    const second = sentIds(await rig.member("join", { user: dee }), WELCOME)[0]!;
    assert.deepEqual(deleted(await rig.member("leave", { user: dee })), [second]);
  } finally { rig.close(); }
});

// ---- S9: the member number ----

test("S9: day one in a 20-member server says #20, never repeats, and a by-name welcome or a card-less welcome is counted once", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    world.members = 20;
    const first = await rig.member("join", { user: cy });
    assert.match(textOf(sent(first, WELCOME)[0]), /-# You're member #20\./);
    quiet(rig);
    const second = await rig.member("join", { user: who(41, "Dee") });
    assert.match(textOf(sent(second, WELCOME)[0]), /-# You're member #21\./, "the estimate hasn't moved, the number has");
    assert.equal(stateOf(rig).count, 21);

    // Welcome them by name: the person was counted on their first card.
    quiet(rig);
    names(rig, { is: 0.99 });
    const rude = who(42, "Rude Name");
    await rig.member("join", { user: rude });
    assert.equal(stateOf(rig).count, 22);
    names(rig, { is: 0.01 });
    quiet(rig);
    rig.exec("update welcome_joins set state = 'hidden' where user_id = ?", rude.id);
    const logId = "900000000000000999";
    const byName = await rig.click(`welcome:log:name:${rude.id}`, { messageId: logId, channel: LOG });
    ok(byName);
    assert.equal(stateOf(rig).count, 22, "not counted again");

    // No welcome channel: they are welcomed without a card, but still counted, so their leave takes one off.
    world.systemChannel = null;
    quiet(rig);
    await rig.member("join", { user: who(43, "Eve") });
    assert.equal(stateOf(rig).count, 23);
    await rig.member("leave", { user: who(43, "Eve") });
    assert.equal(stateOf(rig).count, 22);
  } finally { rig.close(); }
});

// ---- S1, S2: do joins reach the bot? ----

test("S1, S2: joins reaching the bot is asked again after a day without a join (setup, and I agree), and a wait keeps the old answer", { skip, timeout: 60_000 }, async () => {
  const NO_JOINS = /Discord isn't telling me when people join right now/;
  const intent = "this bot's app doesn't have Discord's Server Members intent";
  const rig = await open();
  try {
    // A join says yes, and for a day setup doesn't ask.
    await rig.member("join", { user: cy });
    assert.equal(stateOf(rig).joins, "yes");
    assert.ok(stateOf(rig).lastJoinAt > 0);
    rig.refusals.set("listMembers", intent);
    const fresh = await rig.command("welcome setup");
    assert.deepEqual(called(fresh, "listMembers"), []);
    assert.doesNotMatch(textOf(lastMessage(fresh)), NO_JOINS);

    // Two days with no join, and the intent taken away: setup asks, and says so.
    const old = Date.now() - 2 * DAY;
    patchState(rig, { lastJoinAt: old, joinsCheckedAt: old });
    const asked = await rig.command("welcome setup");
    assert.equal(called(asked, "listMembers").length, 1);
    assert.match(textOf(lastMessage(asked)), NO_JOINS);
    assert.equal(stateOf(rig).joins, "no");

    // Camel or Discord saying wait is not a "no": the old answer and its time stay.
    patchState(rig, { joins: "yes", lastJoinAt: old, joinsCheckedAt: old });
    rig.refusals.set("listMembers", BACKLOG);
    const waited = await rig.command("welcome setup");
    ok(waited);
    assert.doesNotMatch(textOf(lastMessage(waited)), NO_JOINS);
    assert.equal(stateOf(rig).joins, "yes");
    assert.equal(stateOf(rig).joinsCheckedAt, old);
    patchState(rig, { joins: "no" });
    const stillNo = await rig.command("welcome setup");
    assert.match(textOf(lastMessage(stillNo)), NO_JOINS);
    assert.equal(stateOf(rig).joins, "no");
    assert.equal(stateOf(rig).joinsCheckedAt, old);

    // I agree asks when the answer is old: joins stopped, so it welcomes someone who joined two days ago.
    patchState(rig, { joins: "yes", lastJoinAt: old, joinsCheckedAt: old });
    rig.refusals.set("listMembers", intent);
    quiet(rig);
    const dee = who(51, "Dee");
    world.joinedAt.set(dee.id, Date.now() - 2 * DAY);
    const shown = await rig.click("welcome:rules", { user: dee });
    patchState(rig, { rules: ["Be kind."] });
    const agreed = await rig.click("welcome:agree", { messageId: lastReplyId(shown)!.id, user: dee });
    ok(agreed);
    assert.equal(stateOf(rig).joins, "no");
    assert.match(textOf(sent(agreed, WELCOME)[0]), /## Welcome, Dee!/);
  } finally { rig.close(); }
});

// ---- S6: the hourly sweep ----

test("S6: the sweep reads only the overdue times, so 500 servers with 15 long rules don't pass the 1 MB, and it stops before the call limit", { skip, timeout: 120_000 }, async () => {
  const rig = await open({ ...(await assembleTemplate(["welcome"])).files, "bot.ts": botTs(["core", "welcome"], false, "bot") });
  try {
    const rules = Array.from({ length: 15 }, (_, at) => `${at + 1}. ${"x".repeat(195)}`);
    const late = Date.now() - 10 * 60_000;
    for (let at = 0; at < 500; at++) {
      // Servers 0 and 1 have a batch and a join log overdue; 2 has a batch not due yet.
      const times = at === 0 ? { batchDue: late, logDue: late } : at === 1 ? { batchDue: late } : at === 2 ? { batchDue: Date.now() + 60_000 } : {};
      rig.exec("insert into welcome_state (guild_id, data) values (?, ?)", `9${String(at).padStart(17, "0")}`, JSON.stringify({ count: 10, rules, notes: {}, ...times }));
    }
    rig.exec("insert into welcome_joins (guild_id, user_id, joined_at, name, avatar, state) values (?, ?, ?, 'Old', null, 'welcomed')", A, "300000000000000299", Date.now() - 30 * DAY);
    const run = await rig.schedule("core:sweep");
    ok(run);
    assert.deepEqual(rig.query("select what, detail from core_failures where module = 'welcome'"), [], "the sweep didn't fail");
    assert.equal(rig.query("select * from welcome_joins where user_id = '300000000000000299'").length, 0, "old rows go");
    assert.deepEqual(timers(rig, "flush").map(timer => timer.key).sort(), ["900000000000000000", "900000000000000001"]);
    assert.deepEqual(timers(rig, "log").map(timer => timer.key), ["900000000000000000"]);
  } finally { rig.close(); }
});

test("S6: with 400 servers overdue the sweep takes a bounded number of them, well inside the platform call limit, and still clears old rows", { skip, timeout: 120_000 }, async () => {
  const rig = await open({ ...(await assembleTemplate(["welcome"])).files, "bot.ts": botTs(["core", "welcome"], false, "bot") });
  try {
    const late = Date.now() - 10 * 60_000;
    for (let at = 0; at < 400; at++) rig.exec("insert into welcome_state (guild_id, data) values (?, ?)", `9${String(at).padStart(17, "0")}`, JSON.stringify({ count: 10, batchDue: late, logDue: late }));
    rig.exec("insert into welcome_joins (guild_id, user_id, joined_at, name, avatar, state) values (?, ?, ?, 'Old', null, 'welcomed')", A, "300000000000000299", Date.now() - 30 * DAY);
    const run = await rig.schedule("core:sweep");
    ok(run);
    assert.deepEqual(rig.query("select what, detail from core_failures where module = 'welcome'"), []);
    const set = timers(rig, "flush").length;
    assert.ok(set > 20 && set <= 200, `${set} flush timers set`);
    assert.equal(rig.query("select * from welcome_joins where user_id = '300000000000000299'").length, 0, "old rows go");
  } finally { rig.close(); }
});

// ---- S7: menu roles are checked at every press ----

test("S7: a role in a menu that has since become the agreeing role, a staff role or a level reward is taken out at the next press, not given", { skip, timeout: 60_000 }, async () => {
  const rig = await open(["welcome", "leveling"]);
  try {
    const menu = await newMenu(rig, "empty");
    const row = () => JSON.parse(rig.query<{ data: string }>("select data from welcome_menus where menu_id = ?", Number(menu.id))[0]!.data);
    const roles = [IDS.roleA, IDS.roleB, IDS.roleC];
    rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...row(), roles: roles.map((id, at) => ({ id, name: `Pick ${at}` })) }), Number(menu.id));
    const posted = await post(rig, menu);
    // Presses are slowed to one in 2 s; the test lets each through.
    const press = (role: string, user = cy) => {
      rig.exec("delete from welcome_clicks");
      return rig.click(`welcome:r:${menu.id}:${role}`, { messageId: posted.id, user });
    };
    const ids = () => row().roles.map((found: { id: string }) => found.id);

    // As it was put in, a role is given.
    assert.match(textOf(lastMessage(await press(IDS.roleA, bo))), /Added/);
    assert.equal(roleHeld(rig, bo.id, IDS.roleA), true);

    // Now it is the role for agreeing to the rules: the next press gives nothing, takes it out, and the staff are told.
    setWelcome(rig, { agreeRole: IDS.roleA });
    const refused = await press(IDS.roleA);
    assert.match(textOf(lastMessage(refused)), /That role isn't in this menu any more\./);
    assert.equal(roleHeld(rig, cy.id, IDS.roleA), false);
    assert.deepEqual(ids(), [IDS.roleB, IDS.roleC]);
    const edit = called(refused, "edit").find(found => found.args[1] === posted.id);
    assert.ok(edit && !JSON.stringify(edit.args[2]).includes(`welcome:r:${menu.id}:${IDS.roleA}`), "the posted menu loses its button");
    const problems = () => rig.query<{ detail: string }>("select detail from core_problems where module = 'welcome' and purpose = 'role-menu'")[0]?.detail ?? "";
    assert.match(problems(), new RegExp(`<@&${IDS.roleA}> is the role for agreeing to the rules\\. Giving it here would let people skip them, so I left it out\\.`));

    // A staff role (core's General page).
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify({ staffRoles: [IDS.roleB] }));
    assert.match(textOf(lastMessage(await press(IDS.roleB))), /That role isn't in this menu any more\./);
    assert.equal(roleHeld(rig, cy.id, IDS.roleB), false);
    assert.deepEqual(ids(), [IDS.roleC]);
    assert.match(problems(), /is one of this server's staff roles/);

    // A level reward.
    rig.exec("insert into leveling_rewards (guild_id, level, role_id) values (?, 5, ?)", A, IDS.roleC);
    assert.match(textOf(lastMessage(await press(IDS.roleC))), /That role isn't in this menu any more\./);
    assert.equal(roleHeld(rig, cy.id, IDS.roleC), false);
    assert.deepEqual(ids(), []);
    assert.match(problems(), /is a level reward/);

    // Taking a role off is never refused: bo may still let go of the one they have.
    rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...row(), roles: [{ id: IDS.roleA, name: "Pick 0" }] }), Number(menu.id));
    assert.match(textOf(lastMessage(await press(IDS.roleA, bo))), /Took off/);
    assert.equal(roleHeld(rig, bo.id, IDS.roleA), false);
  } finally { rig.close(); }
});

// ---- S8: I agree during a raid ----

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

test("S8: I agree during a raid holds the agreeing role as join roles are held, and the raid's end queues both", { skip, timeout: 60_000 }, async () => {
  const { files, modules } = await assembleTemplate(["welcome"]);
  const rig = await open({ ...files, "bot.ts": botTs([...modules, "raider"]), "lib/raider/index.ts": RAIDER });
  try {
    setWelcome(rig, { when: "rules", agreeRole: IDS.roleA, autoRoles: [IDS.roleB] });
    patchState(rig, { rules: ["Be kind."] });
    ok(await rig.command("raider raid", { on: true }));
    const dee = who(61, "Dee"), eve = who(62, "Eve"), old = who(63, "Old Timer");
    await rig.member("join", { user: dee });
    await rig.member("join", { user: eve });
    assert.equal(joinRow(rig, dee.id)!.roles, "raid");
    world.joinedAt.set(dee.id, Date.now());
    world.joinedAt.set(eve.id, Date.now());
    world.joinedAt.set(old.id, Date.now() - 400 * DAY);
    const rules = lastReplyId(await rig.click("welcome:rules", { user: dee }))!.id;

    // The press holds the role: nothing is given or queued, and they are told it is on its way.
    const agreed = await rig.click("welcome:agree", { messageId: rules, user: dee });
    ok(agreed);
    assert.deepEqual(roleCalls(agreed), []);
    assert.match(textOf(lastMessage(agreed)), /Thanks for agreeing! 🎉 Your role is on its way\./);
    assert.equal(joinRow(rig, dee.id)!.agree_held, 1);
    assert.equal(rig.query("select * from core_queue where module = 'welcome'").length, 0);
    // Pressing again changes nothing; a regular with no row is held too (a row is made for them).
    assert.deepEqual(roleCalls(await rig.click("welcome:agree", { messageId: rules, user: dee })), []);
    assert.deepEqual(roleCalls(await rig.click("welcome:agree", { messageId: rules, user: old })), []);
    assert.equal(joinRow(rig, old.id)!.agree_held, 1);
    // Someone who agrees and leaves is owed nothing.
    await rig.click("welcome:agree", { messageId: rules, user: eve });
    assert.equal(joinRow(rig, eve.id)!.agree_held, 1);
    await rig.member("leave", { user: eve });
    assert.equal(joinRow(rig, eve.id)!.agree_held, 0);

    // A daily sweep a week into a long raid doesn't lose the hold.
    rig.exec("update welcome_joins set joined_at = ? where user_id = ?", Date.now() - 30 * DAY, old.id);
    ok(await rig.schedule("core:sweep"));
    assert.equal(joinRow(rig, old.id)!.agree_held, 1);

    // The raid ends: dee gets both roles, the regular the agreeing role, in the queue.
    ok(await rig.command("raider raid", { on: false }));
    const jobs = rig.query<{ data: string }>("select data from core_queue where module = 'welcome' and kind = 'role' order by id").map(row => JSON.parse(row.data));
    assert.deepEqual(jobs.map(job => `${job.user} ${job.role}`).sort(), [`${dee.id} ${IDS.roleA}`, `${dee.id} ${IDS.roleB}`, `${old.id} ${IDS.roleA}`].sort());
    assert.equal(joinRow(rig, dee.id)!.agree_held, 0);
    await settle(rig);
    assert.equal(roleHeld(rig, dee.id, IDS.roleA) && roleHeld(rig, dee.id, IDS.roleB) && roleHeld(rig, old.id, IDS.roleA), true);
    // Not in a raid, I agree gives it at once.
    const later = await rig.click("welcome:agree", { messageId: rules, user: bo });
    assert.deepEqual(roleCalls(later), [`addRole ${bo.id} ${IDS.roleA}`]);
  } finally { rig.close(); }
});

// ---- The nice-to-haves ----

test("N1: the join log reads 2,000 lines a post and drops only those, keeps lines when the post waits, and goes on until none is left", { skip, timeout: 120_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { logChannel: LOG });
    const base = Date.now() - 5_000;
    for (let at = 0; at < 2_100; at++) rig.exec("insert into welcome_log (guild_id, at, user_id, kind, line) values (?, ?, ?, 'joined', ?)", A, base + at, `3000000000000${String(at).padStart(5, "0")}`, `📥 <@3000000000000${String(at).padStart(5, "0")}> joined.`);
    patchState(rig, { logDue: base, lastLog: 0 });
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('welcome', ?, 'log', ?, ?, null, 0)", A, A, Date.now() - 1);
    const left = () => rig.query<{ n: number }>("select count(*) as n from welcome_log")[0]!.n;

    // Discord says wait: nothing is dropped (and nothing is put back one by one), and the post comes again a minute on.
    rig.refuse.set(LOG, SLOW);
    ok(await fire(rig, "log"));
    assert.equal(left(), 2_100);
    assert.ok(Math.abs(timers(rig, "log")[0]!.due - (Date.now() + 60_000)) < 5_000);
    rig.refuse.delete(LOG);

    // One post reads 2,000, drops those, and the rest are posted by the next.
    const first = await fire(rig, "log");
    assert.equal(sent(first, LOG).length, 1);
    assert.equal(left(), 100);
    assert.equal(timers(rig, "log").length, 1, "the rest come on a timer");
    const second = await fire(rig, "log");
    assert.equal(sent(second, LOG).length, 1);
    assert.equal(left(), 0);
    assert.deepEqual(timers(rig, "log"), []);
  } finally { rig.close(); }
});

test("N3: the Start here card has Rules first, then Pick your roles", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    patchState(rig, { rules: ["Be kind."] });
    await newMenu(rig, "colors");
    const setup = await rig.command("welcome setup", {}, { channel: START });
    const card = sent(await rig.click("welcome:su:start", { messageId: lastReplyId(setup)!.id, channel: START }), START)[0];
    assert.deepEqual(components(card).map(found => found.customId), ["welcome:rules", "welcome:tour:0"]);
    // The welcome card keeps Say hi first.
    assert.deepEqual(components(sent(await rig.member("join", { user: cy }), WELCOME)[0]).map(found => found.customId), ["welcome:hi", "welcome:tour:0", "welcome:rules"]);
  } finally { rig.close(); }
});

test("N4: a deleted menu's id isn't used again, so an old posted message never opens a new menu", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const first = await newMenu(rig, "empty");
    const second = await newMenu(rig, "empty");
    assert.equal(second.id, String(Number(first.id) + 1));
    await rig.click(`welcome:mb:${second.id}:delete`, { messageId: second.panel });
    ok(await rig.click(`welcome:mb:${second.id}:confirm`, { messageId: second.panel }));
    const third = await newMenu(rig, "empty");
    assert.equal(third.id, String(Number(second.id) + 1));
  } finally { rig.close(); }
});

test("N5: Welcome them by name also works for anyone with Manage Server", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { logChannel: LOG });
    names(rig, { is: 0.99 });
    const rude = who(71, "Rude Name");
    await rig.member("join", { user: rude });
    const log = await fire(rig, "log");
    const button = String(components(sent(log, LOG)[0]).find(found => String(found.customId).startsWith("welcome:log:name:"))!.customId);
    const logId = sentIds(log, LOG)[0]!;
    world.perms.set(bo.id, []);
    assert.match(textOf(lastMessage(await rig.click(button, { messageId: logId, channel: LOG, user: bo }))), /Only the staff can do that\./);
    world.perms.set(bo.id, ["manageServer"]);
    assert.match(textOf(lastMessage(await rig.click(button, { messageId: logId, channel: LOG, user: bo }))), /Done\. I welcomed them by name\./);
  } finally { rig.close(); }
});

test("N6: a posted menu too long for Discord is cut to fit when it is edited, not marked deleted", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const menu = await newMenu(rig, "empty");
    const row = () => JSON.parse(rig.query<{ data: string }>("select data from welcome_menus where menu_id = ?", Number(menu.id))[0]!.data);
    const roles = Array.from({ length: 25 }, (_, at) => ({ id: `4000000000000009${String(at).padStart(2, "0")}`, name: `${"R".repeat(70)}${at}`, note: "n".repeat(100) }));
    rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...row(), roles }), Number(menu.id));
    const posted = await post(rig, menu);
    const changed = await rig.click(`welcome:mb:${menu.id}:look`, { messageId: menu.panel, values: ["open"] });
    ok(changed);
    const edit = called(changed, "edit").find(found => found.args[1] === posted.id);
    assert.ok(edit, "the posted message is edited");
    assert.ok(textOf(edit.args[2]).length <= 4_050, String(textOf(edit.args[2]).length));
    assert.equal(row().stale, false);
  } finally { rig.close(); }
});

// ---- Probe 12: queries ----

test("queries: a quiet-spell join, a join while a batch waits, a leave, a menu press (the numbers the README states)", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { logChannel: LOG });
    const first = await rig.member("join", { user: cy });
    busyBatch(rig);
    const second = await rig.member("join", { user: who(12, "Dee") });
    const third = await rig.member("join", { user: who(13, "Eve") });
    const leave = await rig.member("leave", { user: who(13, "Eve") });
    const message = await rig.message("hello there");
    const menu = await newMenu(rig, "colors");
    const posted = await post(rig, menu);
    const red = components(sent(posted.run)[0]).find(found => String(found.customId).startsWith("welcome:r:"))!;
    const press = await rig.click(String(red.customId), { messageId: posted.id, user: bo });
    console.log(JSON.stringify({ queries: { quietSpellJoin: first.sql.length, joinWhileBatchWaits: [second.sql.length, third.sql.length], leave: leave.sql.length, messageEvent: message.sql.length, menuPress: press.sql.length } }));
    console.log(`quiet join SQL: ${first.sql.map(statement => String(statement).replace(/\s+/g, " ").slice(0, 70)).join(" | ")}`);
    assert.ok(first.sql.length <= 23, `a quiet-spell join with a join log: ${first.sql.length}`);
    assert.ok(second.sql.length <= 14 && third.sql.length <= 11, `a join while a batch waits: ${second.sql.length}, ${third.sql.length}`);
    assert.equal(message.sql.length, 0, "no message handler: nothing per message");
    assert.ok(press.sql.length <= 14, `a menu press: ${press.sql.length}`);
  } finally { rig.close(); }
});

// ---- A preset's roles made while Discord says wait ----

test("a preset whose role can't be made because Discord says wait saves no half menu, and works when asked again", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const list = await rig.command("welcome menu");
    const panel = lastReplyId(list)!.id;
    rig.refusals.set("createRole", SLOW);
    const waited = await rig.click("welcome:mn:new", { messageId: panel, values: ["colors"] });
    ok(waited);
    assert.match(textOf(lastMessage(waited)), /Discord asked me to wait, so I stopped before making the menu\. Try again in a minute\./);
    assert.doesNotMatch(textOf(lastMessage(waited)), /I couldn't make/);
    assert.equal(rig.query("select * from welcome_menus").length, 0);
    rig.refusals.delete("createRole");
    const made = await rig.click("welcome:mn:new", { messageId: panel, values: ["colors"] });
    assert.match(textOf(lastMessage(made)), /Role menu/);
    assert.equal(rig.query("select * from welcome_menus").length, 1);
  } finally { rig.close(); }
});

// ---- Nothing after a change that can't be undone throws a wait ----

test("B3: a join whose refused role is named for the join log while Discord says wait still welcomes the person", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { autoRoles: [IDS.roleA], logChannel: LOG });
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions (50013)");
    rig.refusals.set("listRoles", BACKLOG);
    const run = await rig.member("join", { user: cy });
    ok(run);
    assert.equal(joinRow(rig, cy.id)!.state, "welcomed");
    assert.equal(cards(rig).length, 1);
    assert.equal(stateOf(rig).roleProblem, IDS.roleA);
    rig.refusals.delete("listRoles");
    const log = sent(await fire(rig, "log"), LOG).map(textOf).join("\n");
    assert.match(log, new RegExp(`⚠️ I couldn't give @a role to <@${cy.id}>`));
  } finally { rig.close(); }
});

test("B3: an answer that waits for Discord (I agree, Say hi, Welcome them by name) doesn't undo the card or the role it follows", { skip, timeout: 60_000 }, async () => {
  // I agree: the edit that answers the press waits, after the role and the card.
  const rig = await open();
  try {
    setWelcome(rig, { when: "rules", agreeRole: IDS.roleA });
    patchState(rig, { rules: ["Be kind."] });
    await rig.member("join", { user: cy });
    world.joinedAt.set(cy.id, Date.now());
    const shown = await rig.click("welcome:rules", { user: cy });
    const rulesId = lastReplyId(shown)!.id;
    rig.refusals.set(`edit:${rulesId}`, SLOW);
    const agreed = await rig.click("welcome:agree", { messageId: rulesId, user: cy });
    ok(agreed);
    assert.equal(cards(rig).length, 1);
    assert.equal(roleHeld(rig, cy.id, IDS.roleA), true);
    assert.equal(joinRow(rig, cy.id)!.state, "welcomed");
    rig.refusals.delete(`edit:${rulesId}`);
    await settle(rig);
    assert.equal(cards(rig).length, 1, "still one card");
    const again = await rig.click("welcome:agree", { messageId: rulesId, user: cy });
    assert.match(textOf(lastMessage(again)), /You've already agreed\. Thanks!/);

    // Say hi: the private thank-you waits; the name is on the card and in the database.
    const card = cards(rig)[0]!;
    rig.refusals.set("reply", SLOW);
    const hi = await rig.click("welcome:hi", { messageId: card, channel: WELCOME, user: bo });
    ok(hi);
    assert.deepEqual(JSON.parse(rig.query<{ data: string }>("select data from welcome_cards where message_id = ?", card)[0]!.data).hi.map(([user]: [string]) => user), [bo.id]);
    rig.refusals.delete("reply");

    // Welcome them by name: the reply waits, and the card they were left off is posted once.
    setWelcome(rig, { logChannel: LOG, when: "auto" });
    names(rig, { is: 0.99 });
    quiet(rig);
    const rude = who(81, "Rude Name");
    await rig.member("join", { user: rude });
    const log = await fire(rig, "log");
    const button = String(components(sent(log, LOG)[0]).find(found => String(found.customId).startsWith("welcome:log:name:"))!.customId);
    const before = cards(rig).length;
    quiet(rig);
    rig.refusals.set("reply", SLOW);
    const named = await rig.click(button, { messageId: sentIds(log, LOG)[0]!, channel: LOG });
    ok(named);
    assert.equal(cards(rig).length, before + 1);
    assert.match(cardTexts(rig).at(-1)!, /## Welcome, Rude Name!/);
  } finally { rig.close(); }
});

test("B3: a staff action that posts (Post Start here card, Send a test, Post a menu) keeps what it did when Discord says wait as the panel is drawn again", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const setup = await rig.command("welcome setup", {}, { channel: START });
    const id = lastReplyId(setup)!.id;

    // The card is read once to draw it; the panel's own read of the server then waits.
    world.serverReads = 1;
    const posted = await rig.click("welcome:su:start", { messageId: id, channel: START });
    ok(posted);
    const startId = sentIds(posted, START)[0]!;
    assert.equal(stateOf(rig).start.message, startId, "the card is recorded");
    assert.match(textOf(lastMessage(posted)), /Posted\. Discord asked me to wait, so I couldn't draw this panel again\. Open it again in a minute\./);

    // Posted again: the recorded one is the one taken down.
    const again = await rig.click("welcome:su:start", { messageId: id, channel: LOBBY });
    ok(again);
    assert.deepEqual(deleted(again), [startId]);

    // A test card is deleted after a minute even though the panel waited.
    const tested = await rig.click("welcome:su:test", { messageId: id });
    ok(tested);
    assert.equal(sentIds(tested, WELCOME).length, 1);
    assert.equal(timers(rig, "delete")[0]?.key, sentIds(tested, WELCOME)[0]);
    world.serverReads = null;

    // A role menu posted while the server's roles can't be read for its panel.
    const menu = await newMenu(rig, "empty");
    rig.exec("update welcome_menus set data = ? where menu_id = ?", JSON.stringify({ ...JSON.parse(rig.query<{ data: string }>("select data from welcome_menus where menu_id = ?", Number(menu.id))[0]!.data), roles: [{ id: IDS.roleA, name: "Pick" }] }), Number(menu.id));
    rig.refusals.set("listRoles", BACKLOG);
    const menuPosted = await rig.click(`welcome:mb:${menu.id}:post`, { messageId: menu.panel });
    ok(menuPosted);
    const row = JSON.parse(rig.query<{ data: string }>("select data from welcome_menus where menu_id = ?", Number(menu.id))[0]!.data);
    assert.equal(row.message, sentIds(menuPosted, IDS.general)[0], "the posted menu is recorded");
  } finally { rig.close(); }
});

// ---- The README's recipes, made the way camel-builder would (the critic's changes probe) ----

test("README recipes: the Cafe's words, a games preset, a DM for new members, and 'delete the welcome after an hour' check clean and work", { skip, timeout: 120_000 }, async () => {
  const { files } = await assembleTemplate(["welcome"]);
  const edit = (path: string, from: string, to: string) => {
    const before = files[path]!;
    assert.ok(before.includes(from), `${path}: ${from}`);
    files[path] = before.replace(from, to);
  };
  edit("lib/welcome/config.ts", `export const WELCOME_TEXT = "Hi {user}, make yourself at home in **{server}**. We're glad you're here!";`, `export const WELCOME_TEXT = "Welcome to the Cafe, {name}! Grab a coffee.";`);
  edit("lib/welcome/config.ts", `  {\n    id: "region",`, `  {\n    id: "games", label: "🎮 Games", title: "🎮 What do you play?", text: "Find people to play with.", mode: "any",\n    roles: [{ name: "Minecraft", emoji: "⛏️" }, { name: "Valorant", emoji: "🔫" }],\n  },\n  {\n    id: "region",`);
  edit("lib/welcome/config.ts", "export const WELCOME_DM: boolean = false;", "export const WELCOME_DM: boolean = true;");
  edit("lib/welcome/settings.ts", `dm: { kind: "toggle", label: "Welcome DM", default: false,`, `dm: { kind: "toggle", label: "Welcome DM", default: true,`);
  // The README's recipe: one line after the card is recorded; index.ts's delete timer does the rest.
  edit("lib/welcome/batch.ts", "  await setCardOf(ctx, guild, now, posted.id);\n", "  await setCardOf(ctx, guild, now, posted.id);\n  await core.timers.set({ guild, kind: \"delete\", key: posted.id, when: 3_600_000, data: { channel } });\n");
  const checked = await checkBotClean(files, { pool });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings, []);

  const rig = await open(files);
  try {
    const join = await rig.member("join", { user: cy });
    const card = sentIds(join, WELCOME)[0]!;
    assert.match(textOf(sent(join, WELCOME)[0]), /Welcome to the Cafe, Cy! Grab a coffee\./);
    assert.equal(called(join, "dm").length, 1);
    assert.ok(Math.abs(timers(rig, "delete").find(timer => timer.key === card)!.due - (Date.now() + 3_600_000)) < 5_000);
    assert.deepEqual(deleted(await fire(rig, "delete")), [card]);
    const list = await rig.command("welcome menu");
    const preset = components(lastMessage(list)).find(found => found.customId === "welcome:mn:new");
    assert.ok(JSON.stringify(preset).includes("🎮 Games"));
  } finally { rig.close(); }
});
