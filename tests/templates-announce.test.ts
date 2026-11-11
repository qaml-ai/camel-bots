// announce (docs/templates/events.md, scheduled posts and reminders): its acceptance scenarios (§13, 1-28 and 34), run
// through the real runtime with tests/template-harness.ts. The server's zone is New York unless said; Ada owns the
// server, Bo is staff, Cy is a member. "Due" means the timer's time is moved into the past and core's alarm fires.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { nextRepeat, zonedParts } from "../templates/lib/core/time.ts";
import { parseWhen } from "../templates/lib/core/when.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const NY = "America/New_York";
const G = IDS.guildA, NEWS = IDS.levels, ALERTS = IDS.spam;
const ada: { id: string; name: string } = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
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
async function compose(rig: TemplateRig, fields: Record<string, string>, at: { user?: { id: string; name: string }; channel?: string } = {}) {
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

test("4-5. The check: a channel the bot isn't added to shows the line and Check again and saves nothing; a busy check waits and is retried", { skip, timeout: 60_000 }, async () => {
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
    assert.match(says(busy), /-# The bot couldn't check <#200000000000000002> just now\. Press Check again in a minute\./);
    ok(await press(rig, preview, "send"));
    assert.equal(post(rig), undefined);
    assert.ok(timer(rig, "check", NEWS));
    rig.refusals.delete(`fetchMessages:${NEWS}`);
    ok(await fire(rig, "check", NEWS));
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
    assert.ok(Math.abs(timer(rig, "post", "1")!.due - (Date.now() + 600_000)) < 5_000, "a retry 10 minutes on");
    const second = await fire(rig, "post", "1");
    assert.match(textOf(edits(second)[0]!.message), /It tries once more <t:\d+:R>\./);
    assert.ok(Math.abs(timer(rig, "post", "1")!.due - (Date.now() + 3_600_000)) < 5_000, "then an hour on");
    const third = await fire(rig, "post", "1");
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
    const retry = await fire(rig, "post", "1");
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
  await fire(rig, "post", "1");
  await fire(rig, "post", "1");
  assert.equal(post(rig)!.state, "paused");
}

test("9. Resume on the alert: the author may (checked, the next one set, post()'s problem cleared, the next post sent); a member may not", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    await pausedPost(rig);
    const alert = rig.runs.flatMap(run => sends(run, ALERTS))[0]!.id;
    const refused = await rig.click("announce:a:1:resume", { messageId: alert, channel: ALERTS, user: cy });
    assert.equal(says(refused), "Only <@300000000000000001> or the server's staff can change this post. The server's owner picks staff roles in /settings.");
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
    assert.ok(Math.abs(timer(rig, "post", "1")!.due - (Date.now() + 60_000)) < 5_000);
    rig.refuse.delete(NEWS);
    const retry = await fire(rig, "post", "1");
    assert.equal(sends(retry, NEWS).length, 1);
    assert.equal(post(rig)!.fails, 0);
    assert.equal(rig.runs.flatMap(run => sends(run, ALERTS)).length, 0);
  } finally { rig.close(); }
});

const clockOf = (at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: NY, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
/** Make a post's occurrence (and its timer) `ago` ms in the past. A repeating one's rule says that time, so its next is a day on at any hour the test runs. */
function late(rig: TemplateRig, ago: number, id = 1) {
  const at = Date.now() - ago;
  rig.exec("update announce_posts set next_at = ?, rule = iif(rule is null, null, json_set(rule, '$.time', ?)) where guild_id = ? and id = ?", at, clockOf(at), G, id);
  rig.exec("update core_timers set due = ?, data = ? where module = 'announce' and key = ?", at, JSON.stringify({ at }), String(id));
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
    assert.equal(post(rig)!.next_at, nextRepeat(JSON.parse(String(post(rig)!.rule)), Date.now(), NY));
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
    late(once, 3 * 3_600_000, 2);
    const missed = await once.schedule("core:timer");
    assert.equal(sends(missed, NEWS).length, 0);
    assert.equal(post(once, 2)!.state, "missed");
    assert.match(textOf(sends(missed, ALERTS)[0]!.message), /⚠️ <@300000000000000001> Post #2 \(“Second poster”\) was due <t:\d+:R>, but the bot couldn't run then\. It wasn't posted late\./);
    assert.ok(components(sends(missed, ALERTS)[0]!.message).some(component => component.customId === "announce:a:2:now"));
  } finally { once.close(); }
});

/** Insert a scheduled daily post straight into the table, with its timer due now. */
function insertPost(rig: TemplateRig, guild: string, id: number, channel: string, body: string) {
  const at = Date.now() - 1_000, rule = JSON.stringify({ kind: "daily", time: "09:00" });
  rig.execIn(guild,
    "insert into announce_posts (guild_id, id, channel_id, home_channel_id, author_id, body, rule, zone, next_at, state, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)",
    guild, id, channel, channel, IDS.ada, body, rule, NY, at, at, at,
  );
  rig.execIn(guild, "insert into core_timers (module, guild, kind, key, due, data, tries) values ('announce', ?, 'post', ?, ?, ?, 0)", guild, String(id), at, JSON.stringify({ at }));
}

test("14. Many at once: 20 posts due together in two servers are each sent exactly once, over a few alarm runs", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await rig.command("help", {}, { guild: IDS.guildB });
    for (let id = 1; id <= 20; id++) insertPost(rig, id % 2 ? IDS.guildA : IDS.guildB, id, id % 2 ? NEWS : IDS.otherGeneral, `Post ${id}`);
    const sent: string[] = [];
    for (const guild of [IDS.guildA, IDS.guildB]) {
      for (let run = 0; run < 5 && rig.queryIn(guild, "select key from core_timers where module = 'announce' and due <= ?", Date.now()).length; run++) {
        sent.push(...sends(await rig.schedule("core:timer", guild)).map(found => textOf(found.message)));
      }
    }
    assert.equal(sent.length, 20);
    assert.equal(new Set(sent).size, 20, "each once");
  } finally { rig.close(); }
});

test("15. The sweep repairs: a scheduled post 20 minutes late with no timer gets one, and the next alarm posts it once", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    insertPost(rig, G, 1, NEWS, "Lost");
    late(rig, 20 * 60_000);
    rig.exec("delete from core_timers where module = 'announce'");
    ok(await rig.schedule("core:sweep"));
    assert.ok(timer(rig, "post", "1"));
    assert.equal(sends(await fire(rig, "post", "1"), NEWS).length, 1);
    assert.equal(sends(await rig.schedule("core:timer"), NEWS).length, 0);
  } finally { rig.close(); }
});

test("16. Variants: a daily post of A --- B --- C goes A, B, C, A", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    await schedule(rig, { text: "A\n---\nB\n---\nC", when: "every day 9am" }, NEWS);
    const seen: string[] = [];
    for (let day = 0; day < 4; day++) seen.push(...sends(await fire(rig, "post", "1"), NEWS).map(found => textOf(found.message).trim()));
    assert.deepEqual(seen, ["A", "B", "C", "A"]);
  } finally { rig.close(); }
});

test("17. The 🔔 ping list: 85 on it, a post is followed by mentions of 80 and 5; pressing 🔔 turns it on, then off", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    for (let n = 0; n < 85; n++) rig.exec("insert into announce_people (guild_id, user_id, pings, updated_at) values (?, ?, 1, ?)", G, String(500000000000000000n + BigInt(n)), n);
    const preview = await compose(rig, { text: "Big news" });
    assert.match(says(preview.run), /🔔 Pings the 85 people on the ping list\./);
    const posted = await press(rig, preview, "send");
    const [card, ...pings] = sends(posted, IDS.general);
    assert.ok(components(card!.message).some(component => component.customId === "announce:bell"));
    assert.deepEqual(pings.map(found => (textOf(found.message).match(/<@\d+>/g) ?? []).length), [80, 5]);
    const on = await rig.click("announce:bell", { messageId: card!.id, user: cy });
    assert.equal(says(on), "🔔 You're on the ping list. Posts that ping it will mention you.");
    assert.equal(says(await rig.click("announce:bell", { messageId: card!.id, user: cy })), "🔕 You're off the ping list.");
  } finally { rig.close(); }
});

test("18. Two drafts: Schedule it on the older preview says a newer post replaced it, and saves nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const first = await compose(rig, { text: "One", when: "tomorrow 9am" }, { user: bo });
    await compose(rig, { text: "Two", when: "tomorrow 9am" }, { user: bo });
    const stale = await press(rig, first, "send", { user: bo });
    assert.equal(says(stale), "You started a newer post, so this one was dropped. Use the newest one.");
    assert.equal(post(rig), undefined);
  } finally { rig.close(); }
});

test("19. Alerts fall back to where the post was made; with that refusing too nothing throws, and /settings shows the problem", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Daily fact", when: "every day 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    rig.refuse.set(ALERTS, "Missing Permissions (50013)");
    const run = await fire(rig, "post", "1");
    assert.equal(sends(run, IDS.general).length, 1, "the alert went to #general, where the post was made");
    rig.refuse.set(IDS.general, "Missing Permissions (50013)");
    rig.exec("update announce_posts set alert_id = null");
    ok(await fire(rig, "post", "1"));
    assert.ok(rig.query<{ purpose: string }>("select purpose from core_problems where module = 'announce'").some(row => row.purpose === "post-1"));
  } finally { rig.close(); }
});

test("20. The alert cap: 5 posts failing in an hour send 3 alerts and one More posts line", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    for (let id = 1; id <= 5; id++) insertPost(rig, G, id, NEWS, `Post ${id}`);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    const alerts = sends(await rig.schedule("core:timer"), ALERTS).map(found => textOf(found.message));
    assert.equal(alerts.length, 4);
    assert.equal(alerts[3], "⚠️ More posts couldn't go out. Open `/posts` to see them.");
  } finally { rig.close(); }
});

test("21. Posts in code: the sweep makes one row and one timer however often it runs; one staff deleted isn't made again; one to a channel the bot isn't in is saved paused, and staff told", { skip, timeout: 90_000 }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  const LOST = "200000000000000099";
  files["lib/announce/config.ts"] = files["lib/announce/config.ts"]!.replace(/(export const CODE_POSTS[^\n]*= )\[\];/,
    `$1[{ key: "morning", guild: "${G}", channel: "${NEWS}", when: "every day 8am", text: "Good morning" }, { key: "lost", guild: "${G}", channel: "${LOST}", when: "every day 9am", text: "Hello?" }];`);
  const rig = await start(files);
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    rig.refusals.set(`fetchMessages:${LOST}`, NOT_ADDED(LOST));
    const first = await rig.schedule("core:sweep");
    ok(first);
    ok(await rig.schedule("core:sweep"));
    const rows = rig.query<{ id: number; code_key: string; state: string; reason: string }>("select id, code_key, state, reason from announce_posts order by id");
    assert.deepEqual(rows.map(row => [row.code_key, row.state, row.reason]), [["morning", "scheduled", ""], ["lost", "paused", "not_added"]]);
    assert.deepEqual(rig.query("select key from core_timers where module = 'announce'"), [{ key: "1" }]);
    assert.match(textOf(sends(first, ALERTS)[0]!.message), /Post #2 \(“lost”\) didn't go out in <#200000000000000099>\. The bot isn't added there\. It's paused now/);
    const list = await rig.command("announce posts");
    const card = await rig.click("announce:pick", { messageId: rig.lastMessageId(list), values: ["1"] });
    assert.match(says(card), /-# This post is set in the bot's code\./);
    // Staff delete it (the card's Delete, then Delete it): the sweep leaves it deleted.
    ok(await rig.click("announce:p:1:delete-yes", { messageId: rig.lastMessageId(list) }));
    ok(await rig.schedule("core:sweep"));
    assert.equal(rig.query<{ state: string }>("select state from announce_posts where code_key = 'morning'")[0]!.state, "deleted");
    assert.equal(rig.query("select id from announce_posts").length, 2);
  } finally { rig.close(); }
});

/** Set a reminder (Ada in #general unless said): the run and its reminder row. */
async function remind(rig: TemplateRig, when: string, what: string, at: { user?: typeof ada; channel?: string } = {}) {
  rig.exec("delete from core_cooldowns");
  const run = await rig.command("announce remind", { when, what }, at);

  ok(run);
  return { run, row: rig.query<Record<string, unknown>>("select * from announce_reminders order by id desc limit 1")[0] };
}

test("22-23. A reminder in 2 hours: here, where everyone can see it; when due it pings its owner with four buttons, only theirs to press; Snooze 1 hour sets it again", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const { run, row } = await remind(rig, "in 2 hours", "oven");
    assert.ok(Math.abs(Number(row!.due_at) - (Date.now() + 7_200_000)) < 2_000);
    assert.match(says(run), /^⏰ Got it\. I'll remind you <t:\d+:F> \(<t:\d+:R>\)\. I'll post it here, where everyone in this channel can see it\./);
    const due = await fire(rig, "remind", "1");
    const [message] = sends(due, IDS.general);
    assert.match(textOf(message!.message), /^⏰ <@300000000000000001> You asked me to remind you about this\.\n> oven\n-# Set <t:\d+:R>\./);
    assert.deepEqual(components(message!.message).map(component => component.customId), ["announce:r:1:s10", "announce:r:1:s60", "announce:r:1:tomorrow", "announce:r:1:done"]);
    assert.equal(says(await rig.click("announce:r:1:done", { messageId: message!.id, user: bo })), "This reminder is someone else's.");
    const snoozed = await rig.click("announce:r:1:s60", { messageId: message!.id });
    assert.match(textOf(edits(snoozed)[0]!.message), /-# Snoozed until <t:\d+:t>\./);
    const after = rig.query<{ state: string; due_at: number }>("select state, due_at from announce_reminders where id = 1")[0]!;
    assert.equal(after.state, "pending");
    assert.ok(Math.abs(after.due_at - (Date.now() + 3_600_000)) < 2_000);
  } finally { rig.close(); }
});

test("24. AM or PM: `at 7` asks ctx.decide once; with it failing, the sooner, and Make it … offers the other", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    let asked = 0;
    rig.decide = async () => { asked++; throw new Error("the bot's AI budget for today is used up"); };
    const { run, row } = await remind(rig, "at 7", "take my meds");
    assert.equal(asked, 1);
    const sooner = parseWhen("at 7", Date.now(), NY, { time: "09:00" });
    assert.ok(!("error" in sooner));
    assert.equal(row!.due_at, sooner.at);
    const other = zonedParts(sooner.at, NY).hour === 19 ? "AM" : "PM";
    assert.ok(components(lastMessage(run)).some(component => component.label === `Make it 7:00 ${other}`));
    assert.ok(components(lastMessage(run)).some(component => component.customId === "announce:r:1:flip"));
  } finally { rig.close(); }
});

test("25. A time code can't read, with ctx.ai failing: the couldn't-tell answer, nothing saved", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.ai = async () => { throw new Error("the bot's AI budget for today is used up"); };
    const run = await rig.command("announce remind", { when: "when the moon is full", what: "howl" });

    assert.equal(says(run), "I couldn't tell when that is. Try something like “in 2 hours”, “tomorrow 9am” or “every friday 6pm”.");
    assert.deepEqual(rig.query("select id from announce_reminders"), []);
  } finally { rig.close(); }
});

test("26. Where the bot can't post later: refused with no reminders channel; with one set, saved to post there", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const ELSEWHERE = "200000000000000077";
    rig.refusals.set(`fetchMessages:${ELSEWHERE}`, NOT_ADDED(ELSEWHERE));
    const refused = await rig.command("announce remind", { when: "in 2 hours", what: "oven" }, { channel: ELSEWHERE });
    assert.equal(says(refused), "I can't post in this channel later, so I can't remind you here. Try again in a channel where the bot talks.");
    setSettings(rig, "announce", { reminderChannel: NEWS });
    const { run, row } = await remind(rig, "in 2 hours", "oven", { channel: ELSEWHERE });
    assert.equal(row!.channel_id, NEWS);
    assert.match(says(run), /I'll remind you <t:\d+:F> in <#200000000000000002>, because the bot can't post here later\./);
  } finally { rig.close(); }
});

test("27-28. Mentions of others are defused; a daily reminder that can't be delivered anywhere stops, and its owner is told once", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    await remind(rig, "in 2 hours", `<@${IDS.bo}> look`);
    const delivered = await fire(rig, "remind", "1");
    assert.doesNotMatch(textOf(sends(delivered)[0]!.message), new RegExp(`<@${IDS.bo}>`));
    assert.match(textOf(sends(delivered)[0]!.message), /> @member look/);
    await remind(rig, "every day 8pm", "drink water");
    rig.refuse.set(IDS.general, NOT_ADDED(IDS.general));
    ok(await fire(rig, "remind", "2"));
    const lost = rig.query<{ state: string }>("select state from announce_reminders where id = 2")[0]!;
    assert.equal(lost.state, "undelivered");
    assert.equal(timer(rig, "remind", "2"), undefined, "no later time");
    const list = await rig.command("announce reminders");
    assert.match(says(list), /^⚠️ 1 reminder couldn't reach you\. “drink water” was due <t:\d+:R>, but the bot can't post in <#200000000000000001> any more\./);
    assert.doesNotMatch(says(await rig.command("announce reminders")), /couldn't reach you/, "once");
  } finally { rig.close(); }
});

test("Ping a role: a post pings the server's role at its top (the manifest asks for mentionRoles), with its own On and Off; the settings page says when it may not ping", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  files["lib/announce/config.ts"] = files["lib/announce/config.ts"]!.replace("ROLE_PINGS = false", "ROLE_PINGS = true");
  const rig = await start(files);
  try {
    assert.equal(rig.version.manifest.mentionRoles, true);
    setSettings(rig, "announce", { pingRole: IDS.roleA });
    const preview = await compose(rig, { text: "Patch notes" });
    assert.match(says(preview.run), /📣 Pings the role set in \/settings\./);
    assert.ok(components(lastMessage(preview.run)).some(component => component.label === "📣 Role ping: On"));
    const posted = await press(rig, preview, "send");
    assert.match(textOf(sends(posted, IDS.general)[0]!.message), /^<@&400000000000000001>\n/);
    const quiet = await compose(rig, { text: "Quiet notes" });
    const toggled = await press(rig, quiet, "role");
    assert.ok(components(lastMessage(toggled)).some(component => component.label === "📣 Role ping: Off"));
    assert.doesNotMatch(textOf(sends(await press(rig, quiet, "send"), IDS.general)[0]!.message), /<@&/);
    // This bot can't read roles (no `roles` or `moderation`), so the page says when the role is pinged.
    const settings = await rig.command("settings");
    const page = await rig.click("core:s:go", { messageId: rig.lastMessageId(settings), values: ["announce"] });
    assert.match(says(page), /The selected role is pinged only if the server lets everyone mention it/);
  } finally { rig.close(); }
});

/** Run just the queued retries, leaving scheduled posts in the future. */
async function queued(rig: TemplateRig): Promise<Run> {
  rig.exec("update core_queue set not_before = 0");
  rig.exec("update core_timers set due = 0 where module = 'core' and kind = 'queue'");
  const run = await rig.schedule("core:timer"); ok(run); return run;
}

test("1, 16. A completed failure sends a fresh alert next time; Resume clears the alert; Post now removes its button", { skip }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Daily", when: "every day 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    const first = sends(await fire(rig, "post", "1"), ALERTS)[0]!;
    rig.refuse.delete(NEWS);
    const worked = await fire(rig, "post", "1");
    assert.equal(post(rig)!.alert_id, null); assert.equal(post(rig)!.alert_channel_id, null);
    assert.ok(edits(worked).some(edit => edit.messageId === first.id));
    assert.deepEqual(components(edits(worked)[0]!.message), []);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    assert.equal(sends(await fire(rig, "post", "1"), ALERTS).length, 1);
    await fire(rig, "post", "1"); await fire(rig, "post", "1");
    rig.refuse.delete(NEWS);
    ok(await rig.click("announce:p:1:resume"));
    assert.equal(post(rig)!.alert_id, null); assert.equal(post(rig)!.alert_channel_id, null);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    assert.equal(sends(await fire(rig, "post", "1"), ALERTS).length, 1);
    rig.refuse.delete(NEWS);
    const now = await rig.click("announce:a:1:now"); ok(now);
    const alertEdit = edits(now)[0]!;
    assert.match(textOf(alertEdit.message), /went out/);
    assert.deepEqual(components(alertEdit.message), []);
  } finally { rig.close(); }
});

test("2. Code post sweeps preserve the anchor, next time and timer; changing when or the server zone moves them", { skip }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  files["lib/announce/config.ts"] = files["lib/announce/config.ts"]!.replace(/(export const CODE_POSTS[^\n]*= )\[\];/,
    `$1[{ key: "water", guild: "${G}", channel: "${NEWS}", when: "every 2 hours", text: "Water" }];`);
  const rig = await start(files);
  try {
    ok(await rig.schedule("core:sweep"));
    const before = post(rig), clock = timer(rig, "post", "1");
    // Force a different parser anchor without waiting on the wall clock.
    files["lib/announce/sweep.ts"] = files["lib/announce/sweep.ts"]!.replace("parseWhen(code.when, Date.now()", "parseWhen(code.when, Date.now() + 12345");
    await rig.update(files);
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(post(rig), before); assert.deepEqual(timer(rig, "post", "1"), clock);
    files["lib/announce/config.ts"] = files["lib/announce/config.ts"]!.replace('when: "every 2 hours"', 'when: "every day 8am"');
    await rig.update(files); ok(await rig.schedule("core:sweep"));
    assert.notEqual(post(rig)!.rule, before!.rule); assert.notEqual(post(rig)!.next_at, before!.next_at);
    assert.equal(timer(rig, "post", "1")!.due, post(rig)!.next_at);
    const ny = post(rig)!.next_at;
    setSettings(rig, "core", { timezone: "America/Los_Angeles" });
    ok(await rig.schedule("core:sweep"));
    assert.equal(post(rig)!.zone, "America/Los_Angeles"); assert.notEqual(post(rig)!.next_at, ny);
  } finally { rig.close(); }
});

test("3. Every post panel and alert action rejects strangers, including selects and form submissions", { skip }, async () => {
  const rig = await start();
  try {
    await schedule(rig, { text: "Private", when: "every day 9am" }, NEWS);
    const before = post(rig), clock = timer(rig, "post", "1");
    for (const kind of ["p", "a"]) for (const action of ["copy", "delete", "delete-yes", "keep", "remove", "again", "pause", "resume", "now", "chan", "change", "edit", "unpost"]) {
      const run = await rig.click(`announce:${kind}:1:${action}`, { user: cy, values: [ALERTS], fields: { text: "Changed", when: "in 4 hours" } });
      ok(run); assert.match(says(run), /Only <@300000000000000001> or the server's staff/);
      assert.equal(sends(run).length, 0); assert.equal(edits(run).length, 0);
      assert.deepEqual(post(rig), before); assert.deepEqual(timer(rig, "post", "1"), clock);
    }
    const pick = await rig.click("announce:pick", { user: cy, values: ["1"] });
    assert.match(says(pick), /Only <@300000000000000001>/);
    setSettings(rig, "core", { timezone: NY, staffRoles: [IDS.roleA] });
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    ok(await rig.click("announce:p:1:pause", { user: bo }));
    assert.equal(post(rig)!.state, "paused");
  } finally { rig.close(); }
});

test("4, 5. A lost retry is repaired by the list or sweep; future retries stay put; a changed time replaces the retry", { skip }, async () => {
  const rig = await start();
  try {
    await schedule(rig, { text: "Poster", when: "tomorrow 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)"); await fire(rig, "post", "1");
    const pending = timer(rig, "post", "1");
    const occurrence = JSON.parse(pending!.data).at;
    rig.exec("update announce_posts set next_at = ?", Date.now() - 20 * 60_000);
    ok(await rig.schedule("core:sweep")); assert.deepEqual(timer(rig, "post", "1"), pending);
    rig.exec("update announce_posts set retry_at = ?", Date.now() - 20 * 60_000);
    rig.exec("delete from core_timers where module = 'announce'");
    ok(await rig.command("announce posts"));
    assert.equal(JSON.parse(timer(rig, "post", "1")!.data).retry, post(rig)!.retry_at);
    rig.exec("delete from core_timers where module = 'announce'");
    ok(await rig.schedule("core:sweep"));
    assert.equal(JSON.parse(timer(rig, "post", "1")!.data).retry, post(rig)!.retry_at);
    assert.equal(JSON.parse(timer(rig, "post", "1")!.data).at, occurrence, "repair keeps the failed occurrence, not the next one");
    rig.refuse.delete(NEWS);
    const changed = await rig.click("announce:p:1:change", { fields: { when: "in 4 hours" }, modal: "announce-edit" }); ok(changed);
    assert.equal(post(rig)!.retry_at, null);
    assert.equal(rig.query("select key from core_timers where module = 'announce' and kind = 'post'").length, 1);
    assert.equal(timer(rig, "post", "1")!.due, post(rig)!.next_at);
    assert.deepEqual(JSON.parse(timer(rig, "post", "1")!.data), { at: post(rig)!.next_at });
  } finally { rig.close(); }
});

test("10. Role pings default off: hidden setting and toggle, quiet copy, no role ping from a saved setting", { skip }, async () => {
  const rig = await start();
  try {
    assert.notEqual(rig.version.manifest.mentionRoles, true);
    setSettings(rig, "announce", { pingRole: IDS.roleA });
    const preview = await compose(rig, { text: `Hello <@&${IDS.roleA}>` });
    assert.match(says(preview.run), /Role mentions show as @role and don't notify anyone/);
    assert.doesNotMatch(says(preview.run), /Role mentions in the text ping|📣 Pings/);
    assert.ok(!components(lastMessage(preview.run)).some(c => /:role$/.test(String(c.customId))));
    const posted = await press(rig, preview, "send"); ok(posted); assert.equal(post(rig)!.ping_role, 0);
    const page = await rig.click("core:s:go", { values: ["announce"] }); ok(page);
    assert.doesNotMatch(says(page), /Ping a role|is pinged only/);
  } finally { rig.close(); }
});

test("11. Staff stop someone else's reminder; disabling reminders stops repeats and refuses snoozes", { skip }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "core", { timezone: NY, staffRoles: [IDS.roleA] }); rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    await remind(rig, "every day 8pm", "Water", { user: cy });
    ok(await rig.click("announce:r:1:stop", { user: bo }));
    assert.equal(rig.query("select state from announce_reminders where id = 1")[0]!.state, "done");
    await remind(rig, "every day 8pm", "Walk", { user: cy });
    await remind(rig, "in 2 hours", "Oven", { user: cy });
    const settings = await rig.click("core:s:go", { values: ["announce"] }); ok(settings);
    const off = components(lastMessage(settings)).find(c => String(c.customId).includes(":reminders"))!;
    assert.ok(off); ok(await rig.click(String(off.customId)));
    assert.equal(rig.query("select state from announce_reminders where id = 2")[0]!.state, "done");
    assert.equal(sends(await fire(rig, "remind", "2")).length, 0);
    assert.equal(sends(await fire(rig, "remind", "3")).length, 1, "an existing one-off still arrives");
    assert.equal(says(await rig.click("announce:r:3:s60", { user: cy })), "Reminders are turned off in this server.");
  } finally { rig.close(); }
});

test("13. Pictures must be web URLs before a draft, scheduled edit or sent-message edit is saved", { skip }, async () => {
  const rig = await start();
  try {
    for (const picture of ["javascript:alert(1)", "https://", "https://bad host/a.png", "https://host:99999/x", "http://999.999.999.999/x", "http://09.1.1.1/x", "https://example.1/x"]) {
      const run = await rig.click("post", { modal: "announce-post", fields: { text: "Picture", picture } }); ok(run);
      assert.match(says(run), /picture link must be a web address/); assert.equal(post(rig), undefined);
      assert.equal(rig.query("select * from announce_drafts").length, 1);
    }
    await schedule(rig, { text: "Picture", when: "tomorrow 9am", picture: "https://example.com/a.png" });
    for (const action of ["change", "edit"]) {
      ok(await rig.click(`announce:p:1:${action}`, { fields: { picture: "file:///tmp/x" } }));
      assert.equal(post(rig)!.picture, "https://example.com/a.png");
    }
    const preview = await compose(rig, { text: "HTTP", picture: "http://example.com/a.png" });
    ok(await press(rig, preview, "send")); assert.equal(post(rig, 2)!.picture, "http://example.com/a.png");
  } finally { rig.close(); }
});

test("14, 15. Retention follows the send time, not creation or later edits; deleted post ids are never reused", { skip }, async () => {
  const rig = await start();
  try {
    await schedule(rig, { text: "A" }); await schedule(rig, { text: "B" });
    const old = Date.now() - 31 * 86_400_000;
    rig.exec("update announce_posts set created_at = ?, updated_at = ? where id = 1", old, old);
    rig.exec("update announce_posts set last_at = ? where id = 2", old);
    ok(await rig.schedule("core:sweep"));
    assert.ok(post(rig, 1), "recently sent, even if created long ago"); assert.equal(post(rig, 2), undefined, "editing doesn't extend retention");
    ok(await rig.click("announce:p:1:remove"));
    await schedule(rig, { text: "C" }); assert.ok(post(rig, 3)); assert.equal(post(rig, 1), undefined);
    ok(await rig.click("announce:p:1:now")); assert.equal(post(rig, 3)!.posts, 1, "an old button cannot act on the new post");
  } finally { rig.close(); }
});

test("Busy alert edits and sent-message edits/deletes retry without resending the announcement", { skip }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Once", when: "tomorrow 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)"); const alert = sends(await fire(rig, "post", "1"), ALERTS)[0]!;
    rig.refuse.delete(NEWS); rig.refusals.set(`edit:${alert.id}`, "slow down: edit limit");
    const sent = await fire(rig, "post", "1"); assert.equal(sends(sent, NEWS).length, 1); assert.equal(post(rig)!.state, "sent");
    assert.ok(rig.query("select * from core_queue where kind = 'edit-alert'").length);
    rig.refusals.clear(); const recovered = await queued(rig); assert.equal(sends(recovered, NEWS).length, 0); assert.equal(components(edits(recovered)[0]!.message).length, 0);
    const message = String(post(rig)!.last_message_id);
    rig.refusals.set(`edit:${message}`, "slow down: edit limit");
    ok(await rig.click("announce:p:1:edit", { fields: { text: "New words" } })); assert.equal(post(rig)!.body, "Once");
    rig.refusals.clear(); await queued(rig); assert.equal(post(rig)!.body, "New words");
    rig.refusals.set("delete", "slow down: delete limit");
    ok(await rig.click("announce:p:1:unpost")); assert.equal(post(rig)!.last_message_id, message);
    rig.refusals.clear(); await queued(rig); assert.equal(post(rig)!.last_message_id, null);
  } finally { rig.close(); }
});

test("Busy DM reminders wait, keep their occurrence, then record success without falling back publicly", { skip }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  files["lib/announce/config.ts"] = files["lib/announce/config.ts"]!.replace("DMS = false", "DMS = true");
  const rig = await start(files);
  try {
    ok(await rig.command("announce remind", { when: "in 2 hours", what: "Private", privately: true }));
    const before = rig.query("select due_at from announce_reminders")[0]!.due_at;
    rig.refusals.set("dm", "slow down: DMs are busy");
    const busy = await fire(rig, "remind", "1"); assert.equal(sends(busy).length, 0);
    assert.equal(rig.query("select due_at from announce_reminders")[0]!.due_at, before);
    assert.equal(rig.query("select * from core_timers where module = 'announce' and kind = 'remind'").length, 1);
    rig.refusals.clear(); await fire(rig, "remind", "1");
    assert.equal(rig.query("select state from announce_reminders")[0]!.state, "fired");
    assert.equal(timer(rig, "remind", "1"), undefined);
  } finally { rig.close(); }
});

test("Repair continues across many rows under a run's platform-call limit", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    const at = Date.now() - 20 * 60_000;
    rig.exec("with recursive n(i) as (values(1) union all select i+1 from n where i<600) insert into announce_posts (guild_id, channel_id, home_channel_id, author_id, body, zone, next_at, state, created_at, updated_at) select ?, ?, ?, ?, 'Late', 'UTC', ?, 'scheduled', ?, ? from n", G, NEWS, NEWS, IDS.ada, at, at, at);
    const first = await rig.schedule("core:sweep"); ok(first); assert.ok(timer(rig, "sweep", "next"));
    for (let n = 0; n < 20 && timer(rig, "sweep", "next"); n++) {
      rig.exec("update core_timers set due = ? where module = 'announce' and kind = 'post'", Date.now() + 86_400_000);
      const run = await fire(rig, "sweep", "next"); assert.ok(run.sql.length + run.calls.length < 900); assert.deepEqual(run.logs, []);
    }
    assert.equal(timer(rig, "sweep", "next"), undefined);
    assert.equal(rig.query("select * from core_timers where module = 'announce' and kind = 'post'").length, 600);
  } finally { rig.close(); }
});

test("Transient AI and send errors ask for retry or wait on a timer, without guesses or refusal counts", { skip }, async () => {
  const rig = await start();
  try {
    rig.decide = async () => { throw new Error("The AI service is busy; try again in a moment"); };
    const ambiguous = await rig.command("announce remind", { when: "at 7", what: "Oven" }); ok(ambiguous);
    assert.equal(says(ambiguous), "One moment. Try again in a few seconds."); assert.equal(rig.query("select * from announce_reminders").length, 0);
    rig.exec("delete from core_cooldowns"); rig.ai = async () => { throw new Error("The AI service is busy; try again in a moment"); };
    const unknown = await rig.command("announce remind", { when: "when the moon is full", what: "Oven" }); ok(unknown); assert.equal(says(unknown), "One moment. Try again in a few seconds.");
    await schedule(rig, { text: "Daily", when: "every day 9am" }, NEWS);
    rig.refuse.set(NEWS, "busy, try it again later");
    await fire(rig, "post", "1"); assert.equal(post(rig)!.fails, 0); assert.equal(post(rig)!.state, "scheduled"); assert.ok(timer(rig, "post", "1"));
    rig.refuse.clear(); await fire(rig, "post", "1"); assert.equal(post(rig)!.posts, 1);
  } finally { rig.close(); }
});

test("16. A postponed failure-alert edit cannot restore Post now after that occurrence succeeds", { skip }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Once", when: "tomorrow 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    const alert = sends(await fire(rig, "post", "1"), ALERTS)[0]!;
    rig.refusals.set(`edit:${alert.id}`, "slow down: edit limit");
    await fire(rig, "post", "1"); assert.equal(rig.query("select * from core_queue").length, 1);
    rig.refusals.clear(); rig.refuse.clear();
    const success = await fire(rig, "post", "1"); assert.deepEqual(components(edits(success)[0]!.message), []);
    assert.equal(edits(await queued(rig)).length, 0, "the stale failure edit is discarded");
    assert.equal(sends(await rig.click("announce:a:1:now", { messageId: alert.id })).length, 0, "an old alert cannot send the completed occurrence again");
  } finally { rig.close(); }
});

test("Post now in a busy composer keeps one scheduled retry and sends once when the channel clears", { skip }, async () => {
  const rig = await start();
  try {
    const draft = await compose(rig, { text: "Now" });
    rig.refuse.set(IDS.general, "slow down: channel busy");
    const saved = await press(rig, draft, "send"); ok(saved); assert.match(says(saved), /Scheduled\. Post #1/);
    assert.equal(post(rig)!.state, "scheduled"); assert.ok(post(rig)!.retry_at);
    assert.equal(rig.query("select * from announce_drafts").length, 0);
    rig.refuse.clear(); assert.equal(sends(await fire(rig, "post", "1")).length, 1);
    assert.equal(post(rig)!.state, "sent"); assert.equal(timer(rig, "post", "1"), undefined);
  } finally { rig.close(); }
});

test("A busy channel check on a sent post's panel never says the bot is not added", { skip }, async () => {
  const rig = await start();
  try {
    const draft = await compose(rig, { text: "Now" }); ok(await press(rig, draft, "send"));
    rig.exec("delete from announce_checks");
    rig.refusals.set("fetchMessages", "slow down: channel check");
    const panel = await rig.click("announce:pick", { values: ["1"] }); ok(panel);
    assert.match(says(panel), /Try again in a minute/);
    assert.doesNotMatch(says(panel), /isn't added/);
    assert.ok(timer(rig, "check", IDS.general));
  } finally { rig.close(); }
});

test("Review B2. Removing code entries removes live and deleted rows, timers and problems", { skip }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  const config = files["lib/announce/config.ts"]!;
  files["lib/announce/config.ts"] = config.replace(/(export const CODE_POSTS[^\n]*= )\[\];/,
    `$1[{ key: "morning", guild: "${G}", channel: "${NEWS}", when: "every day 8am", text: "Morning" }, { key: "deleted", guild: "${G}", channel: "${NEWS}", when: "every day 9am", text: "Later" }];`);
  const rig = await start(files);
  try {
    ok(await rig.schedule("core:sweep")); assert.equal(rig.query("select * from announce_posts").length, 2);
    ok(await rig.click("announce:p:2:delete-yes")); assert.equal(post(rig, 2)!.state, "deleted");
    rig.refuse.set(NEWS, "Missing Permissions (50013)"); ok(await rig.click("announce:p:1:now"));
    assert.equal(rig.query("select * from core_problems where purpose = 'post-1'").length, 1);
    files["lib/announce/config.ts"] = config; await rig.update(files); ok(await rig.schedule("core:sweep"));
    assert.deepEqual(rig.query("select * from announce_posts"), []);
    assert.deepEqual(rig.query("select * from core_timers where module = 'announce' and kind = 'post'"), []);
    assert.deepEqual(rig.query("select * from core_problems where module = 'announce' and purpose like 'post-%'"), []);
  } finally { rig.close(); }
});

test("Review S6. A pause by hand has its own card and list copy without failure warnings or a next time", { skip }, async () => {
  const rig = await start();
  try {
    await schedule(rig, { text: "Daily", when: "every day 9am" });
    const paused = await rig.click("announce:p:1:pause"); ok(paused);
    assert.match(says(paused), /⏸️ Paused <t:\d+:R>\. It won't post until someone presses Resume\./);
    assert.doesNotMatch(says(paused), /Discord said| · next |⚠️ 1 post/);
    const list = await rig.command("posts"); ok(list);
    assert.match(says(list), /Daily\*\*.* · Paused\./); assert.doesNotMatch(says(list), /Discord said|⚠️ 1 post/);
    assert.doesNotMatch(says((await compose(rig, { text: "Another" })).run), /⚠️ 1 post/);
  } finally { rig.close(); }
});

test("Review S7, S17. Missed cards explain downtime and Recheck directs missed or failed posts to Post now", { skip }, async () => {
  const rig = await start();
  try {
    setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: "Late", when: "tomorrow 9am" }, NEWS);
    const past = Date.now() - 3 * 3_600_000;
    rig.exec("update announce_posts set next_at = ? where id = 1", past);
    rig.exec("update core_timers set data = ? where module = 'announce' and kind = 'post'", JSON.stringify({ at: past }));
    await fire(rig, "post", "1"); assert.equal(post(rig)!.state, "missed");
    const card = await rig.click("announce:pick", { values: ["1"] }); ok(card);
    assert.match(says(card), /⚠️ Missed <t:\d+:R>\. The bot couldn't run then, so it wasn't posted late\./);
    assert.doesNotMatch(says(card), /Discord said/);
    for (const state of ["missed", "failed"]) {
      rig.exec("update announce_posts set state = ? where id = 1", state);
      const check = await rig.click("core:s:recheck:announce:post-1"); ok(check);
      assert.match(says(check), /This post has stopped trying\. Use Post now in \/posts to send it\./);
      assert.equal(timer(rig, "post", "1"), undefined);
    }
  } finally { rig.close(); }
});

for (const action of ["change", "pause", "resume", "delete-yes"]) {
  test(`Review S8. ${action} closes the old alert without buttons and clears both ids`, { skip }, async () => {
    const rig = await start();
    try {
      setSettings(rig, "announce", { alertChannel: ALERTS });
      await schedule(rig, { text: "Daily", when: "every day 9am" }, NEWS);
      rig.refuse.set(NEWS, "Missing Permissions (50013)");
      const alert = sends(await fire(rig, "post", "1"), ALERTS)[0]!;
      if (action === "resume") rig.exec("update announce_posts set state = 'paused' where id = 1");
      const changed = await rig.click(`announce:p:1:${action}`, { fields: { when: "every day 10am" } }); ok(changed);
      const closed = edits(changed).find(e => e.messageId === alert.id)!;
      assert.ok(closed); assert.equal(textOf(closed.message), "Post #1 was changed, so this alert is closed."); assert.deepEqual(components(closed.message), []);
      if (action !== "delete-yes") {
        assert.equal(post(rig)!.alert_id, null); assert.equal(post(rig)!.alert_channel_id, null);
        const stale = await rig.click("announce:a:1:now", { messageId: alert.id }); ok(stale);
        assert.equal(says(stale), "Post #1 was changed, so this alert is closed."); assert.equal(sends(stale).length, 0);
        if (action !== "pause") {
          const next = await fire(rig, "post", "1");
          assert.equal(sends(next, ALERTS).length, 1, "the next refusal notifies with a new alert");
          assert.equal(edits(next).filter(e => e.messageId === alert.id).length, 0);
        }
      } else assert.equal(post(rig), undefined);
    } finally { rig.close(); }
  });
}

test("Review S9. Copy the text keeps all 3,000 characters and the closing fence in drafts and saved posts", { skip }, async () => {
  const rig = await start();
  try {
    const text = "abcde ".repeat(500).trim();
    const draft = await compose(rig, { text, when: "tomorrow 9am" });
    const copied = await press(rig, draft, "copy"); ok(copied);
    assert.ok(says(copied).endsWith(`\n\`\`\`\n${text}\n\`\`\``)); assert.equal((lastMessage(copied) as { ephemeral: boolean }).ephemeral, true);
    ok(await press(rig, draft, "send"));
    const saved = await rig.click("announce:p:1:copy"); ok(saved); assert.ok(says(saved).endsWith(`\n\`\`\`\n${text}\n\`\`\``));
  } finally { rig.close(); }
});

test("Review S10, N9. A bad picture keeps the other fields through every edit; underscores and non-Latin hosts work", { skip }, async () => {
  const rig = await start();
  try {
    const draft = await compose(rig, { text: "Keep the whole announcement", title: "Title", when: "tomorrow 9am", picture: "imgur.com/typo" });
    assert.match(says(draft.run), /Keep the whole announcement/); assert.match(says(draft.run), /picture link must be a web address that starts with https\./);
    assert.equal(JSON.parse(String(rig.query("select data from announce_drafts")[0]!.data)).picture, "");
    ok(await press(rig, draft, "change", { fields: { picture: "https://my_bucket.s3.amazonaws.com/x.png" } }));
    const changed = await press(rig, draft, "change", { fields: { text: "New text", title: "New title", picture: "bad" } }); ok(changed);
    assert.match(says(changed), /New text/); assert.match(says(changed), /picture link must/);
    ok(await press(rig, draft, "send")); assert.equal(post(rig)!.picture, "https://my_bucket.s3.amazonaws.com/x.png");
    const saved = await rig.click("announce:p:1:change", { fields: { text: "Saved text", picture: "bad" } }); ok(saved);
    assert.equal(post(rig)!.body, "Saved text"); assert.match(says(saved), /picture link must/);
    assert.equal(post(rig)!.picture, "https://my_bucket.s3.amazonaws.com/x.png");
    ok(await rig.click("announce:p:1:now"));
    const edited = await rig.click("announce:p:1:edit", { fields: { text: "Edited sent text", picture: "bad" } }); ok(edited);
    assert.equal(post(rig)!.body, "Edited sent text"); assert.match(says(edited), /picture link must/);
    assert.match(textOf(edits(edited)[0]!.message), /Edited sent text/);
    for (const picture of ["https://my_bucket.s3.amazonaws.com/x.png", "https://пример.рф/a.png"]) {
      const good = await compose(rig, { text: "Picture", picture }); assert.doesNotMatch(says(good.run), /picture link must/);
    }
  } finally { rig.close(); }
});

test("Review S11. Draft numbers cannot return after a newer draft is saved and deleted", { skip }, async () => {
  const rig = await start();
  try {
    const first = await compose(rig, { text: "FIRST", when: "tomorrow 9am" });
    const second = await compose(rig, { text: "SECOND", when: "tomorrow 9am" }); ok(await press(rig, second, "send"));
    const third = await compose(rig, { text: "THIRD", when: "tomorrow 9am" });
    assert.ok(Number(third.draft) > Number(second.draft));
    const stale = await press(rig, first, "send"); ok(stale);
    assert.equal(says(stale), "You started a newer post, so this one was dropped. Use the newest one.");
    assert.deepEqual(rig.query("select body from announce_posts"), [{ body: "SECOND" }]);
  } finally { rig.close(); }
});

test("Review S12, N13. Queued actions explain busy retries and unknown edit/delete failures use plain reasons", { skip }, async () => {
  const rig = await start();
  try {
    await schedule(rig, { text: "Later", when: "tomorrow 9am" });
    rig.refuse.set(IDS.general, "slow down: too fast");
    const now = await rig.click("announce:p:1:now"); ok(now);
    assert.match(says(now), /Discord is busy\. The bot tries again in a minute\./); assert.doesNotMatch(says(now), /slow down/);
    assert.equal(rig.query("select * from core_queue where kind = 'post-now'").length, 1);
    rig.refuse.clear(); await queued(rig);
    const message = String(post(rig)!.last_message_id);
    rig.refusals.set(`edit:${message}`, "slow down: edit");
    assert.match(says(await rig.click("announce:p:1:edit", { fields: { text: "Changed" } })), /Discord is busy\. The bot tries again in a minute\./);
    rig.refusals.clear(); await queued(rig);
    rig.refusals.set("delete", "slow down: delete");
    assert.match(says(await rig.click("announce:p:1:unpost")), /Discord is busy\. The bot tries again in a minute\./);
    rig.refusals.set(`edit:${message}`, "raw edit failure");
    const failedEdit = await rig.click("announce:p:1:edit", { fields: { text: "Words" } }); ok(failedEdit);
    assert.match(says(failedEdit), /Discord said no without saying why\./); assert.doesNotMatch(says(failedEdit), /raw edit/);
    rig.refusals.set("delete", "raw delete failure");
    const failedDelete = await rig.click("announce:p:1:unpost"); ok(failedDelete);
    assert.match(says(failedDelete), /Discord said no without saying why\./); assert.doesNotMatch(says(failedDelete), /raw delete/);
  } finally { rig.close(); }
});

test("Review S13-S15. Unknown check refusals stop; refused Post now clears its problem; names cannot mention roles", { skip }, async () => {
  const rig = await start();
  try {
    const draft = await compose(rig, { text: "Now" }); rig.refuse.set(IDS.general, "Missing Permissions (50013)");
    ok(await press(rig, draft, "send")); assert.equal(post(rig), undefined);
    assert.equal(rig.query("select * from core_problems where module = 'announce'").length, 0);
    rig.refuse.clear(); setSettings(rig, "announce", { alertChannel: ALERTS });
    await schedule(rig, { text: `<@&${IDS.roleA}> News`, when: "tomorrow 9am" }, NEWS);
    rig.refuse.set(NEWS, "Missing Permissions (50013)");
    const refused = await fire(rig, "post", "2");
    const alert = textOf(sends(refused, ALERTS)[0]!.message); assert.match(alert, /@role News/); assert.doesNotMatch(alert, /<@&/);
    rig.refusals.set("fetchMessages", "slow down: check");
    const checkDraft = await compose(rig, { text: "Check" }); ok(await press(rig, checkDraft, "chan", { values: [ALERTS] }));
    assert.ok(timer(rig, "check", ALERTS));
    rig.refusals.set("fetchMessages", "Missing Permissions (50013)"); await fire(rig, "check", ALERTS);
    assert.equal(timer(rig, "check", ALERTS), undefined);
  } finally { rig.close(); }
});

test("Review S16. A member's post preview hides and rejects the server zone select", { skip }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  files["lib/announce/config.ts"] = files["lib/announce/config.ts"]!.replace('HOSTS = ["manageMessages"] as const', 'HOSTS = [] as const');
  const rig = await start(files);
  try {
    setSettings(rig, "core", {});
    const draft = await compose(rig, { text: "Member post", when: "tomorrow 9am" }, { user: cy });
    assert.match(says(draft.run), /The server's owner sets it in \/settings\./);
    assert.ok(!components(lastMessage(draft.run)).some(c => /:zone$/.test(String(c.customId))));
    ok(await press(rig, draft, "zone", { user: cy, values: ["Asia/Tokyo"] }));
    assert.deepEqual(rig.query("select value from core_settings where module = 'core'"), [{ value: "{}" }]);
    const owner = await compose(rig, { text: "Owner", when: "tomorrow 9am" });
    assert.ok(components(lastMessage(owner.run)).some(c => /:zone$/.test(String(c.customId))));
    ok(await press(rig, owner, "zone", { values: ["Asia/Tokyo"] }));
    assert.match(String(rig.query("select value from core_settings where module = 'core'")[0]!.value), /Asia\/Tokyo/);
  } finally { rig.close(); }
});

test("Review S17, N10. Preview ping copy follows the actual list and outgoing everyone mentions stay quiet in composed bots", { skip }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  files["lib/probe/index.ts"] = 'import { defineModule } from "../core/index.ts"; export default defineModule({ id: "probe", title: "Probe", manifest: { mentionEveryone: true } });';
  files["bot.ts"] = botTs(["announce", "probe"]);
  const rig = await start(files);
  try {
    const text = `Hello @everyone @here <@&${IDS.roleA}>`;
    const empty = await compose(rig, { text });
    assert.match(says(empty.run), /Nobody is on the ping list yet/);
    assert.match(says(empty.run), /Role mentions show as @role and don't notify anyone\./);
    assert.match(says(empty.run), /@everyone and @here show, but don't notify anyone\./);
    assert.doesNotMatch(says(empty.run), /People on the 🔔 ping list are pinged/);
    ok(await rig.click("announce:bell", { user: bo }));
    const full = await compose(rig, { text });
    assert.equal((says(full.run).match(/People on the 🔔 ping list are pinged\./g) ?? []).length, 1);
    const off = await press(rig, full, "ping"); ok(off); assert.doesNotMatch(says(off), /People on the 🔔 ping list are pinged/);
    const sent = await press(rig, full, "send"); ok(sent);
    assert.equal(rig.version.manifest.mentionEveryone, true);
    const posted = textOf(sends(sent)[0]!.message); assert.match(posted, /@\u200beveryone @\u200bhere/); assert.doesNotMatch(posted, /@(everyone|here)\b/);
    const denied = await rig.click("announce:p:1:pause", { user: cy }); ok(denied);
    assert.equal(says(denied), `Only <@${IDS.ada}> or the server's staff can change this post. The server's owner picks staff roles in /settings.`);
    const settings = await rig.click("core:s:go", { values: ["announce"] }); ok(settings);
    assert.match(says(settings), /Off stops new reminders and repeating ones\. Reminders set to go off once still do\./);
  } finally { rig.close(); }
});

test("Review S17, N14. Busy check copy matches its controls and reminders give actionable past suggestions", { skip }, async () => {
  const rig = await start();
  try {
    await schedule(rig, { text: "Daily", when: "every day 9am" }); ok(await rig.click("announce:p:1:pause"));
    rig.refusals.set("fetchMessages", "slow down: check");
    assert.match(says(await rig.click("announce:p:1:resume")), /It tries again in a minute\./);
    const reminder = await rig.command("remind", { when: "in 2 hours", what: "Oven" }); ok(reminder);
    assert.match(says(reminder), /Try again in a minute\./); assert.doesNotMatch(says(reminder), /Press Check again/);
    rig.refusals.clear(); rig.exec("delete from core_cooldowns");
    const past = await rig.command("remind", { when: "today 12:01am", what: "Oven" }); ok(past);
    assert.match(says(past), /Did you mean <t:\d+:F>\? Type it that way to use it\./);
  } finally { rig.close(); }
});

test("Review N11-N12. Successful posts clear missed notes and list repair cannot replace a daily continuation", { skip }, async () => {
  const { files } = await assembleTemplate(["announce"]);
  files["lib/announce/posts.ts"] = files["lib/announce/posts.ts"]!.replace('core.callsLeft() < 80', 'core.callsLeft() < 10000');
  const rig = await start(files);
  try {
    await schedule(rig, { text: "Daily", when: "every day 9am" });
    rig.exec("update announce_posts set missed_at = ? where id = 1", Date.now() - 86_400_000);
    await fire(rig, "post", "1"); assert.equal(post(rig)!.missed_at, null);
    const past = Date.now() - 20 * 60_000;
    rig.exec("update announce_posts set next_at = ? where id = 1", past);
    const data = JSON.stringify({ at: Date.now(), daily: true, stage: 1 });
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('announce', '', 'sweep', 'next', ?, ?, 0)", Date.now() + 86_400_000, data);
    ok(await rig.command("posts"));
    assert.ok(timer(rig, "sweep", "list")); assert.equal(timer(rig, "sweep", "next")!.data, data);
  } finally { rig.close(); }
});
