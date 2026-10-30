// The help desk's crisis throttle (docs/templates/work/findings.md, "helpdesk: focused check"): a worse message inside
// the 10 minutes still reaches the staff, only a reply that went and a card that posted are noted, and the words of
// danger are heard before a message for another bot is passed over, and in threads under a help channel. Bo writes, Cy
// is staff, Ada owns the server. #general is the help channel and #levels the help requests channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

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
const alerts = (run: Run) => sends(run, STAFF).filter(action => /may need help/.test(text(action)));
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
  rig.decide = async (request: any) => {
    const one = (item: any) => ({
      answers: Object.fromEntries(Object.entries(item.questions as Record<string, { type: string }>).map(([id, question]) =>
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
    assert.match(text(agains(worse)[0]), /## ⚠️ Bo wrote again\n> i just took a bottle of pills/);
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
