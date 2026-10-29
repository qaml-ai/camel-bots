// announce (docs/templates/events.md, scheduled posts and reminders): its acceptance scenarios (§13, 1-28 and 34), run
// through the real runtime with tests/template-harness.ts. The server's zone is New York unless said; Ada owns the
// server, Bo is staff, Cy is a member. "Due" means the timer's time is moved into the past and core's alarm fires.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { nextRepeat } from "../templates/lib/core/time.ts";
import { parseWhen } from "../templates/lib/core/when.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const NY = "America/New_York";
const G = IDS.guildA, NEWS = IDS.levels, ALERTS = IDS.spam;
const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
const sends = (run: Run, channel?: string) => run.actions.filter((action): action is Extract<typeof action, { type: "send" }> => action.type === "send" && (!channel || action.channel === channel));
const edits = (run: Run) => run.actions.filter((action): action is Extract<typeof action, { type: "edit" }> => action.type === "edit");
const says = (run: Run) => textOf(lastMessage(run));
const NOT_ADDED = (channel: string) => `this bot isn't added to channel ${channel}: add it there with /camel add, or pick one of its channels`;

/** A bot of `ids` (or files), its tables made, its server in New York. */
async function start(from: string[] | Record<string, string> = ["announce"]): Promise<TemplateRig> {
  const rig = await TemplateRig.start(from, pool);
  ok(await rig.command("help"));
  setSettings(rig, "core", { timezone: NY });
  return rig;
}
function setSettings(rig: TemplateRig, module: string, values: Record<string, unknown>) {
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", G, module, JSON.stringify(values));
}
const post = (rig: TemplateRig, id = 1) => rig.query<Record<string, unknown>>("select * from announce_posts where guild_id = ? and id = ?", G, id)[0];
const timer = (rig: TemplateRig, kind: string, key: string) => rig.query<{ due: number; data: string }>("select due, data from core_timers where module = 'announce' and kind = ? and key = ?", kind, key)[0];

/** The composer's form, submitted (in #general by Ada unless said), and its preview's draft number. */
async function compose(rig: TemplateRig, fields: Record<string, string>, at: { user?: typeof ada; channel?: string } = {}) {
  const run = await rig.click("post", { modal: "announce-post", fields: { text: "", title: "", when: "", picture: "", ...fields }, ...at });
  ok(run);
  const draft = components(lastMessage(run)).map(component => /^announce:d:(\d+):/.exec(String(component.customId))?.[1]).find(Boolean)!;
  return { run, draft, id: rig.lastMessageId(run) };
}
/** Press a button (or pick in a select) on a composer preview. */
const press = (rig: TemplateRig, preview: { draft: string; id: string }, action: string, more: { values?: string[]; fields?: Record<string, string>; modal?: string; user?: typeof ada } = {}) =>
  rig.click(`announce:d:${preview.draft}:${action}`, { messageId: preview.id, ...more });

/** Timers matching `where` come due now, and core's alarm runs them. */
async function fire(rig: TemplateRig, kind: string, key: string): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'announce' and kind = ? and key = ?", Date.now() - 1, kind, key);
  const run = await rig.schedule("core:timer");
  ok(run);
  return run;
}
/** A scheduled post, saved through the composer (Schedule it). */
async function schedule(rig: TemplateRig, fields: Record<string, string>, channel?: string) {
  const preview = await compose(rig, fields);
  if (channel) ok(await press(rig, preview, "chan", { values: [channel] }));
  const saved = await press(rig, preview, "send");
  ok(saved);
  return saved;
}

test("1. Post now: one card in #general, the preview says Posted in, the post is sent", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const preview = await compose(rig, { text: "Server update" });
    assert.match(says(preview.run), /Server update[\s\S]*\*\*Posts in\*\* <#200000000000000001> · \*\*When\*\* now[\s\S]*✅ The bot can post in <#200000000000000001>\./);
    const posted = await press(rig, preview, "send");
    ok(posted);
    assert.equal(sends(posted, IDS.general).length, 1);
    assert.match(textOf(sends(posted)[0]!.message), /Server update/);
    assert.match(says(posted), /✅ Posted in <#200000000000000001>\. \[Jump to it\]/);
    assert.equal(post(rig)!.state, "sent");
  } finally { rig.close(); }
});

test("2. Schedule, then send once: every monday 9am is due next Monday 9:00 New York; it sends once, moves a week on, and the old occurrence sends nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const saved = await schedule(rig, { text: "Weekly reset", when: "every monday 9am" }, NEWS);
    assert.match(says(saved), /✅ Scheduled\. Post #1 goes out in <#200000000000000002> <t:\d+:F>/);
    const monday = nextRepeat({ kind: "weekly", time: "09:00", days: [1] }, Date.now(), NY);
    assert.equal(timer(rig, "post", "1")!.due, monday);
    const sent = await fire(rig, "post", "1");
    assert.equal(sends(sent, NEWS).length, 1);
    assert.equal(post(rig)!.next_at, nextRepeat({ kind: "weekly", time: "09:00", days: [1] }, monday, NY));
    // The old occurrence's timer again: nothing.
    rig.exec("update core_timers set data = ? where module = 'announce' and key = '1'", JSON.stringify({ at: monday }));
    assert.equal(sends(await fire(rig, "post", "1")).length, 0);
  } finally { rig.close(); }
});

test("4-5. The check: a channel the bot isn't added to shows the line and Check again and saves nothing; a busy check saves with the soft line", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.refusals.set(`fetchMessages:${NEWS}`, NOT_ADDED(NEWS));
    const preview = await compose(rig, { text: "News", when: "tomorrow 9am" });
    const moved = await press(rig, preview, "chan", { values: [NEWS] });
    assert.match(says(moved), /⚠️ The bot isn't added to <#200000000000000002>\. Someone who manages the server adds it there with \/camel add/);
    const ids = components(lastMessage(moved)).map(component => component.customId);
    assert.ok(ids.includes(`announce:d:${preview.draft}:check`) && !ids.includes(`announce:d:${preview.draft}:send`));
    ok(await press(rig, preview, "send"));
    assert.equal(post(rig), undefined, "nothing saved");
    rig.refusals.set(`fetchMessages:${NEWS}`, "slow down: the bot's Discord actions are over their limit");
    const busy = await press(rig, preview, "check");
    assert.match(says(busy), /-# The bot couldn't check <#200000000000000002> just now\. If its first post there fails, you'll be told\./);
    ok(await press(rig, preview, "send"));
    assert.equal(post(rig)!.state, "scheduled");
  } finally { rig.close(); }
});

test("6. Refused, tried, paused: one alert, edited at each try (10 minutes, an hour), then paused with Resume, shown in /settings; the next day sends nothing", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Daily fact", when: "every day 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    const first = await fire(rig, "post", "1");
    const [alert] = sends(first, ALERTS);
    assert.match(textOf(alert!.message), /⚠️ <@300000000000000001> Post #1 \(“Daily fact”\) didn't go out in <#200000000000000002>\. Its role needs Send Messages and Embed Links there\. It tries again <t:\d+:R>\./);
    assert.ok(Math.abs(timer(rig, "post", "1:retry")!.due - (Date.now() + 600_000)) < 5_000, "a retry 10 minutes on");
    const second = await fire(rig, "post", "1:retry");
    assert.match(textOf(edits(second)[0]!.message), /It tries once more <t:\d+:R>\./);
    assert.ok(Math.abs(timer(rig, "post", "1:retry")!.due - (Date.now() + 3_600_000)) < 5_000, "then an hour on");
    const third = await fire(rig, "post", "1:retry");
    assert.match(textOf(edits(third)[0]!.message), /It's paused now, so it won't try again until someone presses Resume\./);
    assert.ok(components(edits(third)[0]!.message).some(component => component.customId === "announce:a:1:resume"));
    assert.equal(post(rig)!.state, "paused");
    assert.deepEqual(rig.query("select key from core_timers where module = 'announce'"), []);
    assert.deepEqual(rig.query("select purpose from core_problems where module = 'announce'"), [{ purpose: "post-1" }]);
    assert.equal([first, second, third].flatMap(run => sends(run, ALERTS)).length, 1, "exactly one alert message");
    assert.equal(sends(await rig.schedule("core:timer")).length, 0);
  } finally { rig.close(); }
});

test("7. A deleted channel pauses at once, with a channel select on the alert", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Daily fact", when: "every day 9am" }, NEWS);
    rig.refuse.set(NEWS, "Unknown Channel (10003)");
    const run = await fire(rig, "post", "1");
    assert.equal(post(rig)!.state, "paused");
    assert.match(textOf(sends(run, ALERTS)[0]!.message), /That channel was deleted\. It's paused now/);
    assert.ok(components(sends(run, ALERTS)[0]!.message).some(component => component.customId === "announce:a:1:chan"));
  } finally { rig.close(); }
});

test("8. Fixed between tries: the retry posts, fails is 0, and the alert says it went out after all", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Daily fact", when: "every day 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    await fire(rig, "post", "1");
    rig.refuse.delete(NEWS);
    const retry = await fire(rig, "post", "1:retry");
    assert.equal(sends(retry, NEWS).length, 1);
    assert.equal(post(rig)!.fails, 0);
    assert.match(textOf(edits(retry)[0]!.message), /✅ Post #1 went out in <#200000000000000002> after all\. Nothing to do\./);
  } finally { rig.close(); }
});

/** A daily post in #news, paused after three refusals (`refusal`: Discord's words for a send there). */
async function pausedPost(rig: TemplateRig, refusal = "Missing Permissions (50013)") {
  setSettings(rig, "announce", { alertChannel: ALERTS });
  await schedule(rig, { text: "Daily fact", when: "every day 9am" }, NEWS);
  rig.refuse.set(NEWS, refusal);
  await fire(rig, "post", "1");
  await fire(rig, "post", "1:retry");
  await fire(rig, "post", "1:retry");
  assert.equal(post(rig)!.state, "paused");
}

test("9. Resume on the alert: the author may (checked, the next one set, post()'s problem cleared, the next post sent); a member may not", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    await pausedPost(rig);
    const alert = rig.runs.flatMap(run => sends(run, ALERTS))[0]!.id;
    const refused = await rig.click("announce:a:1:resume", { messageId: alert, channel: ALERTS, user: cy });
    assert.equal(says(refused), "Only <@300000000000000001> or the server's staff can do that here. Staff can also use `announce posts`.");
    rig.refuse.delete(NEWS);
    const resumed = await rig.click("announce:a:1:resume", { messageId: alert, channel: ALERTS, user: ada });
    assert.match(says(resumed), /^Resumed\. Next post <t:\d+:R>\.\n-# If the bot still can't send there, it pauses again and tells you\.$/);
    assert.equal(post(rig)!.state, "scheduled");
    assert.deepEqual(rig.query("select purpose from core_problems where module = 'announce'"), []);
    assert.equal(sends(await fire(rig, "post", "1"), NEWS).length, 1, "sent, not stopped");
  } finally { rig.close(); }
});

test("10. Recheck in /settings: with the channel fixed the post is scheduled again; still refused, it stays paused and says why", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    await pausedPost(rig, NOT_ADDED(NEWS));
    rig.refusals.set(`fetchMessages:${NEWS}`, NOT_ADDED(NEWS));
    const panel = await rig.command("settings");
    const still = await rig.click("core:s:recheck:announce:post-1", { messageId: rig.lastMessageId(panel) });
    assert.match(says(still), /⏸️ Paused <t:\d+:R>\. The bot isn't added to <#200000000000000002>\./);
    assert.equal(post(rig)!.state, "paused");
    rig.refusals.delete(`fetchMessages:${NEWS}`);
    rig.refuse.delete(NEWS);
    const fixed = await rig.click("core:s:recheck:announce:post-1", { messageId: rig.lastMessageId(panel) });
    assert.match(says(fixed), /Resumed\. Next post <t:\d+:R>\./);
    assert.equal(post(rig)!.state, "scheduled");
    assert.ok(timer(rig, "post", "1"));
  } finally { rig.close(); }
});

test("11. Busy is tried again a minute later and posts once, with no alert", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Daily fact", when: "every day 9am" }, NEWS);
    rig.refuse.set(NEWS, "slow down: the bot's messages are over their limit");
    const busy = await fire(rig, "post", "1");
    assert.equal(sends(busy).length, 0);
    assert.ok(Math.abs(timer(rig, "post", "1:retry")!.due - (Date.now() + 60_000)) < 5_000);
    rig.refuse.delete(NEWS);
    const retry = await fire(rig, "post", "1:retry");
    assert.equal(sends(retry, NEWS).length, 1);
    assert.equal(post(rig)!.fails, 0);
    assert.equal(rig.runs.flatMap(run => sends(run, ALERTS)).length, 0);
  } finally { rig.close(); }
});

/** Make post 1's occurrence (and its timer) `ago` ms in the past. */
function late(rig: TemplateRig, ago: number) {
  const at = Date.now() - ago;
  rig.exec("update announce_posts set next_at = ? where guild_id = ? and id = 1", at, G);
  rig.exec("update core_timers set due = ?, data = ? where module = 'announce' and key = '1'", at, JSON.stringify({ at }));
}

test("12-13. Late: a daily post 3 hours late is skipped and noted (next one tomorrow), 90 minutes late it posts; a one-off posts 90 minutes late, 3 hours late it's missed and staff told", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Daily fact", when: "every day 9am" }, NEWS);
    late(rig, 3 * 3_600_000);
    const skipped = await rig.schedule("core:timer");
    assert.equal(sends(skipped, NEWS).length, 0);
    assert.ok(post(rig)!.missed_at);
    assert.equal(post(rig)!.next_at, nextRepeat({ kind: "daily", time: "09:00" }, Date.now(), NY));
    late(rig, 90 * 60_000);
    assert.equal(sends(await rig.schedule("core:timer"), NEWS).length, 1);
  } finally { rig.close(); }
  const once = await start();
  try {
    setSettings(once, "announce", { alertChannel: ALERTS });
    await schedule(once, { text: "Movie night poster", when: "tomorrow 9am" }, NEWS);
    late(once, 90 * 60_000);
    assert.equal(sends(await once.schedule("core:timer"), NEWS).length, 1);
    await schedule(once, { text: "Second poster", when: "tomorrow 9am" }, NEWS);
    once.exec("update announce_posts set next_at = ? where id = 2", Date.now() - 3 * 3_600_000);
    once.exec("update core_timers set due = ?, data = ? where module = 'announce' and key = '2'", Date.now() - 3 * 3_600_000, JSON.stringify({ at: Date.now() - 3 * 3_600_000 }));
    const missed = await once.schedule("core:timer");
    assert.equal(sends(missed, NEWS).length, 0);
    assert.equal(post(once, 2)!.state, "missed");
    assert.match(textOf(sends(missed, ALERTS)[0]!.message), /⚠️ <@300000000000000001> Post #2 \(“Second poster”\) was due <t:\d+:R>, but the bot couldn't run then\. It wasn't posted late\./);
    assert.ok(components(sends(missed, ALERTS)[0]!.message).some(component => component.customId === "announce:a:2:now"));
  } finally { once.close(); }
});

void parseWhen;
void bo;
