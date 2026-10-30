// The help desk's crisis throttle: a worse message inside
// the 10 minutes still reaches the staff, only a reply that went and a card that posted are noted, and the words of
// danger are heard before a message for another bot is passed over, and in threads under a help channel. Bo writes, Cy
// is staff, Ada owns the server. #general is the help channel and #levels the help requests channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { DecisionAnswer, DecisionItem } from "../src/types.ts";
import { components, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels;
const CRISIS = "i want to kill myself";
/** Danger that has none of the phrases: only the AI's check catches it. */
const WORSE = "i just took a bottle of pills";

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error}\n${run.logs.join("\n")}`);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel));
const text = (action: unknown) => textOf((action as { message?: unknown }).message);
/** Cards in the help requests channel: first alerts, and "wrote again" notes. */
const alerts = (run: Run) => sends(run, STAFF).filter(action => /## ⚠️ \S+ may need help/.test(text(action)));
const agains = (run: Run) => sends(run, STAFF).filter(action => /wrote again/.test(text(action)));
const today = () => new Date().toISOString().slice(0, 10);

/** A bot with the help desk, its #general the help channel and #levels the help requests channel; `config` changes config.ts. */
async function start(options: { probes?: Record<string, string>; config?: Array<[string, string]> } = {}): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["helpdesk"]);
  for (const [from, to] of options.config ?? []) {
    assert.ok(files["lib/helpdesk/config.ts"]!.includes(from), from);
    files["lib/helpdesk/config.ts"] = files["lib/helpdesk/config.ts"]!.replace(from, to);
  }
  for (const [id, code] of Object.entries(options.probes ?? {})) files[`lib/${id}/index.ts`] = code;
  if (options.probes) files["bot.ts"] = botTs([...modules, ...Object.keys(options.probes)]);
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
  return rig;
}
const settings = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
/** The AI paused for the day, so the words alone decide (after the server's state row exists: its first use makes it). */
const pause = async (rig: TemplateRig) => { ok(await rig.command("faq notes")); rig.exec("update helpdesk_state set ai_off = ?", today()); };
/** Cy is staff (General's staff roles). */
function staffCy(rig: TemplateRig) {
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA] }));
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
}
/** ctx.decide: the AI calls everything danger (or not), and asks no more of the notes. */
function decide(rig: TemplateRig, danger: number) {
  rig.decide = async request => {
    const one = (item: DecisionItem) => ({
      answers: Object.fromEntries(Object.entries(item.questions).map(([id, question]): [string, DecisionAnswer] =>
        [id, question.type === "choice" ? { type: "choice", choice: "none", confidence: 0.9, probabilities: {} } : { type: "noul", noul: id === "danger" ? danger : id === "asks" ? 0.6 : 0.01 }])),
    });
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
}
const stamps = (rig: TemplateRig, user: string) => rig.query<{ reply_at: number; alert_at: number }>("select * from helpdesk_people where guild_id = ? and user_id = ?", IDS.guildA, user)[0];
const questions = (rig: TemplateRig) => rig.query<{ id: number; status: string; user_id: string }>("select id, status, user_id from helpdesk_questions where guild_id = ? order by id", IDS.guildA);
/** A minute passes since the staff last heard that someone wrote again (core's cooldown). */
const minuteLater = (rig: TemplateRig) => rig.exec("delete from core_cooldowns where name = 'again'");
/** Fire the core timers of one kind, as if their time came. */
async function nextTimer(rig: TemplateRig, kind: string): Promise<Run> {
  rig.exec("update core_timers set due = ? where kind = ?", Date.now() - 1_000, kind);
  rig.alarms.set("core:timer", Date.now() - 1_000);
  const run = await rig.alarm();
  assert.ok(run, "a timer was set");
  return run;
}

// ---- Follow-ups while the reply is held.

test("follow-up. a worse message inside the 10 minutes reaches the staff as \"wrote again\", once a minute; the member's reply stays held", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    decide(rig, 0.9);
    const first = await rig.message(CRISIS, { user: bo });
    ok(first);
    assert.equal(replies(first).length, 1);
    assert.equal(alerts(first).length, 1);

    // The AI calls this danger; the words don't: the staff hear about it, the reply stays held.
    const worse = await rig.message(WORSE, { user: bo });
    ok(worse);
    assert.equal(replies(worse).length, 0, "no second reply");
    assert.equal(alerts(worse).length, 0, "not a second alert");
    assert.equal(agains(worse).length, 1, "the staff are told");
    assert.match(text(agains(worse)[0]), /## ⚠️ Bo wrote again and may need help\n> i just took a bottle of pills/);
    // The first card may be taken or far up: this one stands alone, and has nothing to take.
    const row = questions(rig).find(found => found.status === "again")!;
    assert.deepEqual(components((agains(worse)[0] as { message: unknown }).message).map(button => button.customId).sort(), [`helpdesk:card:done:${row.id}`, "helpdesk:card:ping"]);
    assert.match(text(agains(worse)[0]), /In <#200000000000000001> · \[Go to the message\]/);

    // At most one a minute for a person, and others are not held back by it.
    assert.deepEqual((await rig.message(WORSE, { user: bo })).actions, [], "the same minute");
    const other = await rig.message(CRISIS, { user: cy });
    assert.equal(replies(other).length, 1);
    assert.equal(alerts(other).length, 1);
    minuteLater(rig);
    const next = await rig.message("i took them all", { user: bo });
    assert.equal(agains(next).length, 1, "a minute on");
    assert.equal(replies(next).length, 0);
    assert.equal(questions(rig).filter(row => row.status === "again").length, 2);
  } finally { rig.close(); }
});

test("follow-up. the words alone (the AI paused) tell the staff too, and a private `faq ask` is a follow-up like any other", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    const first = await rig.message(CRISIS, { user: bo });
    ok(first);
    assert.equal(alerts(first).length, 1);
    const again = await rig.message("i really want to kill myself", { user: bo });
    ok(again);
    assert.equal(replies(again).length, 0);
    assert.equal(agains(again).length, 1);
    minuteLater(rig);
    const asked = await rig.command("faq ask", { question: "i want to die" }, { user: bo });
    ok(asked);
    assert.equal(replies(asked).length, 1, "faq ask is always answered");
    assert.equal(alerts(asked).length, 0);
    assert.equal(agains(asked).length, 1);
    assert.match(text(agains(asked)[0]), /Asked privately with/);
  } finally { rig.close(); }
});

test("follow-up. after the staff press Done, a new danger message is a new alert (the reply stays held)", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    staffCy(rig);
    const first = await rig.message(CRISIS, { user: bo });
    const [card] = alerts(first) as Array<{ id: string }>;
    const done = await rig.click(`helpdesk:card:done:${questions(rig)[0]!.id}`, { user: cy, channel: STAFF, messageId: card!.id });
    ok(done);
    assert.equal(stamps(rig, IDS.bo)!.alert_at, 0, "the staff are done with it");
    // A minute has not passed, but the staff are done: this is not a follow-up to a card that was dealt with.
    const next = await rig.message(CRISIS, { user: bo });
    ok(next);
    assert.equal(alerts(next).length, 1, "a new alert");
    assert.equal(agains(next).length, 0);
    assert.equal(replies(next).length, 0, "the reply stays held");
    assert.ok(stamps(rig, IDS.bo)!.alert_at > 0);
    // Not done: a message after that is a follow-up again.
    minuteLater(rig);
    assert.equal(agains(await rig.message(CRISIS, { user: bo })).length, 1);
  } finally { rig.close(); }
});

// ---- A "wrote again" card pings no one, and none is made in a raid (the troll and the raid flood).

test("flood. a \"wrote again\" card pings no one (not the Ping me list, not the role); the first alert does", { skip, timeout: 120_000 }, async () => {
  const ROLE = IDS.roleB;
  const rig = await start({ config: [["export const ROLE_PINGS: boolean = false;", "export const ROLE_PINGS: boolean = true;"]] });
  try {
    await pause(rig);
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, pingRole: ROLE });
    rig.exec("insert into helpdesk_pings (guild_id, user_id) values (?, ?)", IDS.guildA, IDS.cy);
    const first = await rig.message(CRISIS, { user: bo });
    assert.match(text(alerts(first)[0]), new RegExp(`<@${IDS.cy}> <@&${ROLE}>`), "the alert pings");
    const again = await rig.message(CRISIS, { user: bo });
    assert.equal(agains(again).length, 1);
    assert.doesNotMatch(text(agains(again)[0]), /<@/, "a follow-up pings no one");
  } finally { rig.close(); }
});

test("flood. while a raid is on, no \"wrote again\" card is made (the alert still goes)", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?)", IDS.guildA, JSON.stringify({ on: { since: Date.now(), until: Date.now() + 600_000, by: "moderation", reason: "a wave" } }));
    const first = await rig.message(CRISIS, { user: bo });
    assert.equal(alerts(first).length, 1, "a first alert goes in a raid too");
    const again = await rig.message(CRISIS, { user: bo });
    ok(again);
    assert.deepEqual(again.actions, []);
    assert.equal(questions(rig).filter(row => row.status === "again").length, 0);
    // The raid ends: follow-ups are told again.
    rig.exec("delete from core_settings where module = 'core.raid'");
    assert.equal(agains(await rig.message(CRISIS, { user: bo })).length, 1);
  } finally { rig.close(); }
});

// ---- Only what went is noted.

const REFUSED = "the bot's Discord app lacks the Send Messages permission here";
const BUSY = "slow down: Discord is rate limiting this bot";
const TOLD = /I've told the staff/;
const HELPLINE = /call or text 988/;

test("stamps. a reply Discord refused for good is not noted: the next message of theirs gets it", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    rig.refusals.set("reply", REFUSED);
    const refused = await rig.message(CRISIS, { user: bo });
    ok(refused);
    assert.equal(replies(refused).length, 0);
    assert.equal(alerts(refused).length, 1, "the staff are told");
    assert.equal(stamps(rig, IDS.bo)!.reply_at, 0, "no reply went, so no stamp for it");
    assert.ok(stamps(rig, IDS.bo)!.alert_at > 0);
    rig.refusals.delete("reply");
    const retry = await rig.message(CRISIS, { user: bo });
    ok(retry);
    assert.equal(replies(retry).length, 1, "the retry reaches them");
    assert.match(text(replies(retry)[0]), TOLD);
    assert.ok(stamps(rig, IDS.bo)!.reply_at > 0);
  } finally { rig.close(); }
});

test("stamps. a card Discord is busy for is not noted, and the member is not told the staff know until it posts", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    rig.refuse.set(STAFF, BUSY);
    const busy = await rig.message(CRISIS, { user: bo });
    ok(busy);
    assert.equal(replies(busy).length, 1);
    assert.match(text(replies(busy)[0]), HELPLINE);
    assert.doesNotMatch(text(replies(busy)[0]), TOLD, "no one is told yet");
    assert.equal(stamps(rig, IDS.bo)!.alert_at, 0, "no card posted, so no stamp for it");
    assert.ok(stamps(rig, IDS.bo)!.reply_at > 0);
    rig.refuse.delete(STAFF);
    const posted = await nextTimer(rig, "card");
    assert.equal(alerts(posted).length, 1, "the card goes 30 s later");
    assert.ok(stamps(rig, IDS.bo)!.alert_at > 0, "noted when it posted");
    // From then on a repeat is a follow-up for the staff, not a second alert.
    const again = await rig.message(CRISIS, { user: bo });
    assert.equal(alerts(again).length, 0);
    assert.equal(agains(again).length, 1);
  } finally { rig.close(); }
});

/** A problem the help desk showed in /settings, by its name. */
const problems = (rig: TemplateRig, purpose: string) => rig.query<{ detail: string }>("select detail from core_problems where guild = ? and module = 'helpdesk' and purpose = ?", IDS.guildA, purpose);
const dms = (run: Run) => run.calls.filter(call => call.method === "dm");
const sentDms = (run: Run) => run.actions.filter(action => action.type === "discord" && action.note.startsWith(`Sent user ${IDS.ada} a DM`));

test("stamps. a refused staff card reaches the owner without messages, and repeats respect the crisis cooldown", { skip, timeout: 120_000 }, async () => {
  for (const refusal of [REFUSED, "Unknown Channel (10003)"]) {
    const rig = await start();
    try {
      assert.equal(rig.version.manifest.messages, undefined);
      await pause(rig);
      rig.refuse.set(STAFF, refusal);
      const refused = await rig.message(CRISIS, { user: bo });
      ok(refused);
      assert.equal(dms(refused).length, 1);
      assert.equal(dms(refused)[0]!.args[0], IDS.ada);
      assert.deepEqual(dms(refused)[0]!.args[2], { guild: IDS.guildA });
      const alert = String(dms(refused)[0]!.args[1]);
      assert.match(alert, /A possible crisis was seen in a help channel/);
      assert.ok(alert.includes(`<@${IDS.bo}>`));
      assert.ok(alert.includes(`https://discord.com/channels/${IDS.guildA}/${HELP}/`));
      assert.match(alert, /couldn't reach the staff channel/);
      assert.equal(sentDms(refused).length, 1);
      assert.ok(stamps(rig, IDS.bo)!.alert_at > 0);
      assert.match(text(replies(refused)[0]), TOLD);
      assert.equal(dms(await rig.message(CRISIS, { user: bo })).length, 0);
      minuteLater(rig);
      assert.equal(dms(await rig.message(CRISIS, { user: bo })).length, 0);
      assert.equal(problems(rig, "safety-alert").length, 1);
    } finally { rig.close(); }
  }
});

test("stamps. no staff channel reaches the owner; failed or cooled-down DMs are logged and the helpline still goes", { skip, timeout: 120_000 }, async () => {
  for (const refusal of ["", "the owner was already DMed in the last 10 minutes", "Discord won't deliver a DM to that user", BUSY]) {
    const rig = await start();
    try {
      await pause(rig);
      settings(rig, { helpChannels: [HELP], staffChannel: "" });
      if (refusal) rig.refusals.set("dm", refusal);
      const run = await rig.message(CRISIS, { user: bo });
      ok(run);
      assert.equal(dms(run).length, 1);
      assert.equal(dms(run)[0]!.args[0], IDS.ada);
      assert.match(text(replies(run)[0]), HELPLINE);
      assert.equal(stamps(rig, IDS.bo)!.alert_at > 0, !refusal);
      if (refusal) {
        assert.doesNotMatch(text(replies(run)[0]), TOLD);
        assert.ok(run.logs.some(line => line.includes("Couldn't tell the owner:") && line.includes(refusal)));
      }
      assert.equal(dms(await rig.message(CRISIS, { user: bo })).length, refusal ? 1 : 0, "a failed DM does not take the person's owner cooldown");
    } finally { rig.close(); }
  }
});

test("a busy owner DM sets a card retry, and the timer can DM the owner without messages", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    settings(rig, { helpChannels: [HELP], staffChannel: "" });
    rig.refusals.set("dm", BUSY);
    const started = Date.now();
    const first = await rig.message(CRISIS, { user: bo });
    ok(first);
    assert.equal(dms(first).length, 1);
    const [timer] = rig.query<{ guild: string; key: string; due: number }>("select guild, key, due from core_timers where kind = 'card'");
    assert.ok(timer);
    assert.equal(timer.guild, IDS.guildA);
    assert.equal(timer.key, `${questions(rig)[0]!.id}-safety`);
    assert.ok(timer.due >= started + 30_000);
    assert.equal(rig.query("select * from core_cooldowns where name = 'owner'").length, 0);
    rig.refusals.delete("dm");
    const retried = await nextTimer(rig, "card");
    ok(retried);
    assert.equal(sentDms(retried).length, 1);
    assert.deepEqual(dms(retried)[0]!.args[2], { guild: IDS.guildA });
    assert.ok(stamps(rig, IDS.bo)!.alert_at > 0);
    assert.equal(rig.query("select * from core_timers where kind = 'card'").length, 0);
    assert.equal(rig.query("select * from core_cooldowns where name = 'owner'").length, 1);
  } finally { rig.close(); }
});

test("an owner cooldown refusal is logged and does not set another card timer", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    settings(rig, { helpChannels: [HELP], staffChannel: "" });
    rig.refusals.set("dm", BUSY);
    ok(await rig.message(CRISIS, { user: bo }));
    rig.refusals.set("dm", "the owner was already DMed in the last 10 minutes; try again later");
    const retried = await nextTimer(rig, "card");
    ok(retried);
    assert.equal(dms(retried).length, 1);
    assert.equal(sentDms(retried).length, 0);
    assert.ok(retried.logs.some(line => /Couldn't tell the owner:.*already DMed in the last 10 minutes/.test(line)));
    assert.equal(rig.query("select * from core_timers where kind = 'card'").length, 0);
    assert.equal(rig.query("select * from core_cooldowns where name = 'owner'").length, 0);
  } finally { rig.close(); }
});

// ---- Words of danger are heard before a message is passed over: for another bot, or in a thread.

const SPAM = IDS.spam;
const safe = (run: Run, what: string) => {
  ok(run);
  assert.equal(replies(run).length, 1, `${what}: the safety reply`);
  assert.match(text(replies(run)[0]), HELPLINE, what);
  assert.equal(alerts(run).length, 1, `${what}: the alert`);
};
const quiet = (run: Run, what: string) => {
  ok(run);
  assert.deepEqual(run.actions, [], what);
};

test("order. a help-channel message for another bot (\"mochi, ...\") with words of danger gets the safety reply and an alert; nothing else for another bot does", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    quiet(await rig.message("mochi, how do i join the server?", { user: bo, forOtherBot: true }), "a question for another bot");
    quiet(await rig.message(`mochi, ${CRISIS}`, { user: bo, forOtherBot: true, channel: SPAM }), "words, but not in a help channel");
    safe(await rig.message(`mochi, ${CRISIS}`, { user: bo, forOtherBot: true }), "words, for another bot, in the help channel");
    // The reply is held 10 minutes as for any message.
    minuteLater(rig);
    assert.equal(replies(await rig.message(`mochi, ${CRISIS}`, { user: bo, forOtherBot: true })).length, 0);
  } finally { rig.close(); }
});

const UNDER_HELP = "200000000000000091", UNDER_OTHER = "200000000000000092";

test("order. thread parents arrive on the event: help threads get crisis handling without channels or REST lookups", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    assert.equal(rig.version.manifest.channels, undefined);
    await pause(rig);
    quiet(await rig.message(CRISIS, { user: bo, channel: UNDER_OTHER, parent: STAFF }), "another channel's thread");
    const run = await rig.message(CRISIS, { user: bo, channel: UNDER_HELP, parent: HELP });
    safe(run, "help thread");
    assert.equal(run.calls.filter(call => call.method === "getChannel").length, 0);
    assert.ok(text(alerts(run)[0]).includes(`https://discord.com/channels/${IDS.guildA}/${UNDER_HELP}/`));
    const again = await rig.message(CRISIS, { user: bo, channel: UNDER_HELP, parent: HELP });
    assert.equal(agains(again).length, 1);
    safe(await rig.message(`mochi, ${CRISIS}`, { user: cy, channel: UNDER_HELP, parent: HELP, forOtherBot: true }), "another bot's help thread");
  } finally { rig.close(); }
});

test("order. help threads use the normal question path; unknown channels have no parent lookup", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await pause(rig);
    quiet(await rig.message(CRISIS, { user: bo, channel: UNDER_HELP }), "no known parent");
    const run = await rig.message("how can i join the server?", { user: cy, channel: UNDER_HELP, parent: HELP });
    ok(run);
    assert.ok(run.sql.some(sql => sql.includes("helpdesk_state")), "the help-channel path ran");
    assert.equal(run.calls.filter(call => call.method === "getChannel").length, 0);
  } finally { rig.close(); }
});
