// events (docs/templates/events.md §5.4, events with sign-ups): its acceptance scenarios (§13, 29-33), run through the
// real runtime with tests/template-harness.ts. The server's zone is New York. Ada owns the server and hosts; Bo and Cy
// are members. "Due" means the event's timer is moved into the past and core's alarm fires.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { nextRepeat, zonedParts } from "../templates/lib/core/time.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const NY = "America/New_York";
const G = IDS.guildA, HERE = IDS.general;
const ada: { id: string; name: string } = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
const sends = (run: Run) => run.actions.filter((action): action is Extract<typeof action, { type: "send" }> => action.type === "send");
const edits = (run: Run) => run.actions.filter((action): action is Extract<typeof action, { type: "edit" }> => action.type === "edit");
const says = (run: Run) => textOf(lastMessage(run));
const event = (rig: TemplateRig, id = 1) => rig.query<Record<string, unknown>>("select * from events_events where guild_id = ? and id = ?", G, id)[0];
const mentions = (text: string) => (text.match(/<@\d+>/g) ?? []).sort();

async function start(from: string[] | Record<string, string> = ["events"]): Promise<TemplateRig> {
  const rig = await TemplateRig.start(from, pool);
  ok(await rig.command("help"));
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?)", G, JSON.stringify({ timezone: NY }));
  return rig;
}

/** plan's form, its preview, then Post it: the card's message id (or the preview run, when it didn't post). */
async function plan(rig: TemplateRig, fields: Record<string, string>, user = ada) {
  const preview = await rig.click("plan", { user, modal: "events-event", fields: { title: "", when: "", where: "", details: "", spots: "", ...fields } });
  ok(preview);
  const draft = components(lastMessage(preview)).map(component => /^events:e:(\d+):/.exec(String(component.customId))?.[1]).find(Boolean)!;
  const posted = await rig.click(`events:e:${draft}:post`, { messageId: rig.lastMessageId(preview), user });
  ok(posted);
  return { preview, posted, card: sends(posted)[0]?.id };
}
/** An event's next step comes due now. */
async function step(rig: TemplateRig, id = 1): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'events' and key = ?", Date.now() - 1, String(id));
  const run = await rig.schedule("core:timer");
  ok(run);
  return run;
}
const press = (rig: TemplateRig, card: string, status: string, user: typeof ada, id = 1) => rig.click(`events:g:${id}:${status}`, { messageId: card, user });

test("29. Sign-ups and the waiting list: 2 spots, a third is waiting number 1; when one going can't, the first waiting is in and pinged", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: "Game night", when: "in 2 hours", spots: "2" });
    assert.match(says(await press(rig, card!, "going", ada)), /^You're going\. I'll ping you 30 minutes before it starts\.$/);
    ok(await press(rig, card!, "going", bo));
    const full = await press(rig, card!, "going", cy);
    assert.equal(says(full), "It's full, so you're on the waiting list, number 1. If a spot opens up, you're in and I'll ping you.");
    assert.match(textOf(edits(full)[0]!.message), /✅ \*\*Going\*\* \(2 of 2\) · <@300000000000000001>, <@300000000000000002>[\s\S]*⏳ \*\*Waiting list\*\* \(1\) · <@300000000000000003>/);
    assert.equal(says(await press(rig, card!, "going", ada)), "You're already going. Press Can't go if you can't make it.");
    const left = await press(rig, card!, "no", ada);
    assert.equal(says(left), "Got it. You're not going.");
    const promoted = await drain(rig);
    assert.match(textOf(sends(promoted[0]!)[0]!.message), /^🎟️ <@300000000000000003> A spot opened up\. You're going to \*\*Game night\*\* <t:\d+:R>\.$/);
    assert.deepEqual(rig.query("select user_id, status from events_rsvps order by user_id"), [
      { user_id: IDS.ada, status: "no" }, { user_id: IDS.bo, status: "going" }, { user_id: IDS.cy, status: "going" },
    ]);
  } finally { rig.close(); }
});

test("30. The reminder pings exactly those going; one that comes 20 minutes after the start is skipped", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: "Game night", when: "in 2 hours" });
    for (const person of [ada, bo, cy]) ok(await press(rig, card!, "going", person));
    ok(await press(rig, card!, "maybe", bo));
    ok(await press(rig, card!, "going", bo));
    const reminded = await step(rig);
    assert.equal(sends(reminded).length, 0);
    const sent = (await drain(rig)).flatMap(sends);
    assert.equal(sent.length, 2);
    const text = sent.map(s => textOf(s.message)).join("\n");
    assert.match(text, /^⏰ \*\*Game night\*\* starts <t:\d+:R>\./);
    assert.deepEqual(mentions(text), [`<@${IDS.ada}>`, `<@${IDS.bo}>`, `<@${IDS.cy}>`]);
    const { card: second } = await plan(rig, { title: "Late night", when: "in 2 hours" });
    ok(await press(rig, second!, "going", ada, 2));
    rig.exec("update events_events set starts_at = ? where id = 2", Date.now() - 20 * 60_000);
    assert.equal(sends(await step(rig, 2)).length, 0);
  } finally { rig.close(); }
});

test("31. Weekly: at the end, next Friday's card posts in the same channel with nobody going, and the old card links it; Cancel this one still posts the next; Stop repeating ends it", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: "Raid", when: "every friday 8pm" });
    ok(await press(rig, card!, "going", bo));
    const friday = Number(event(rig)!.starts_at);
    assert.equal(friday, nextRepeat({ kind: "weekly", time: "20:00", days: [5] }, Date.now(), NY));
    await step(rig); await drain(rig); // the reminder
    await step(rig); // the start
    const ended = await step(rig); // the end
    const [next] = sends(ended);
    assert.equal(next!.channel, HERE);
    assert.match(textOf(next!.message), /Nobody's going yet\. Be the first\./);
    assert.equal(event(rig, 2)!.starts_at, nextRepeat({ kind: "weekly", time: "20:00", days: [5] }, friday, NY));
    assert.ok(rig.query("select key from core_timers where module = 'events' and key = '2'").length);
    assert.match(textOf(edits(ended).find(found => found.messageId === card)!.message), /Ended <t:\d+:R>\. Next one <t:\d+:F>\. \[Sign up\]\(https:\/\/discord\.com\/channels\//);
    // Cancel this one: the card says so, and next week's still posts at its end.
    ok(await rig.click("events:h:2:cancel1", { messageId: next!.id, user: ada }));
    assert.equal(event(rig, 2)!.state, "cancelled");
    const after = await step(rig, 2);
    assert.equal(sends(after).length, 1);
    assert.ok(event(rig, 3));
    // Stop repeating: this one is the last.
    const stopped = await rig.click("events:h:3:stop", { messageId: sends(after)[0]!.id, user: ada });
    assert.match(says(stopped), /^Raid won't repeat after <t:\d+:F>\.$/);
    for (let n = 0; n < 3; n++) await step(rig, 3);
    assert.equal(event(rig, 3)!.state, "ended");
    assert.equal(event(rig, 4), undefined);
  } finally { rig.close(); }
});

test("32. A deleted card: the start stops editing it and tells the host once, the event goes on, the end makes no edit; Post the card again posts it with names, not mentions", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: "Game night", when: "in 2 hours" });
    ok(await press(rig, card!, "going", bo));
    rig.refusals.set(`edit:${card}`, "Unknown Message (10008)");
    await step(rig); await drain(rig); // the reminder
    const started = await step(rig);
    assert.equal(event(rig)!.card_gone, 1);
    assert.equal(event(rig)!.state, "live");
    const [alert] = sends(started);
    assert.match(textOf(alert!.message), /⚠️ <@300000000000000001> The card for \*\*Game night\*\* in <#200000000000000001> was deleted, so nobody can sign up\. Press Post the card again to put it back\./);
    assert.ok(components(alert!.message).some(component => component.customId === "events:h:1:repost"));
    const again = await rig.click("events:h:1:repost", { messageId: alert!.id, user: ada });
    const [reposted] = sends(again);
    assert.match(textOf(reposted!.message), /✅ \*\*Going\*\* \(1\) · Bo/);
    assert.deepEqual(mentions(textOf(reposted!.message)), []);
    assert.equal(event(rig)!.card_gone, 0);
    const ended = await step(rig);
    assert.equal(sends(ended).length, 0, "told once");
    const stale = await rig.click("events:h:1:repost", { messageId: alert!.id, user: ada }); ok(stale);
    assert.equal(says(stale), "This event is over."); assert.equal(sends(stale).length, 0);
  } finally { rig.close(); }
});

test("33. No same-channel pass: planning in a channel the bot isn't added to shows Check again, and nothing is saved", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.refusals.set(`fetchMessages:${HERE}`, `this bot isn't added to channel ${HERE}: add it there with /camel add, or pick one of its channels`);
    const { preview, posted } = await plan(rig, { title: "Game night", when: "fri 8pm" });
    assert.match(says(preview), /⚠️ The bot isn't added to <#200000000000000001>\./);
    assert.ok(components(lastMessage(preview)).some(component => /:check$/.test(String(component.customId))));
    assert.equal(sends(posted).length, 0);
    assert.equal(event(rig), undefined);
  } finally { rig.close(); }
});

test("A host's buttons are for the host or staff; Who's going lists everyone; the reminder is in the server's own words", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: "Game night", when: "in 2 hours", spots: "1" });
    ok(await press(rig, card!, "going", bo));
    ok(await press(rig, card!, "going", cy));
    const who = await press(rig, card!, "who", cy);
    assert.match(says(who), /## Who's going to Game night\n✅ \*\*Going\*\* \(1 of 1\)\n<@300000000000000002>\n⏳ \*\*Waiting list\*\*\n1\. <@300000000000000003>/);
    assert.ok(!components(lastMessage(who)).some(component => String(component.customId).startsWith("events:h:")), "no host buttons for a member");
    assert.equal(says(await rig.click("events:h:1:cancel1", { messageId: card!, user: cy })), "Only the host or the server's staff can do that. The server's owner picks staff roles in /settings.");
    const moved = await rig.click("events:h:1:change", { messageId: card!, user: ada, modal: "events-event", fields: { when: "in 3 hours", spots: "2" } });
    assert.equal(says(moved), "Changed.");
    const texts = (await drain(rig)).flatMap(sends).map(found => textOf(found.message));
    assert.ok(texts.some(text => /^🎟️ <@300000000000000003> A spot opened up/.test(text)), "a spot more: Cy moves up");
    assert.ok(texts.some(text => /^🕒 \*\*Game night\*\* moved to <t:\d+:F>\./.test(text)));
  } finally { rig.close(); }
});

void bo;

async function drain(rig: TemplateRig, max = 250): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < max && rig.query("select id from core_queue").length; i++) {
    rig.exec("delete from core_lanes");
    rig.exec("update core_queue set not_before = 0");
    rig.exec("update core_timers set due = 0 where module = 'core' and kind = 'queue'");
    const run = await rig.schedule("core:timer"); ok(run); assert.ok(!run.logs.some(log => /^error:/.test(log)), run.logs.join("\n")); runs.push(run);
  }
  return runs;
}

async function end(rig: TemplateRig, id: number): Promise<Run> {
  rig.exec("update events_events set next_step = 'end', next_at = 1 where id = ?", id);
  rig.exec("update core_timers set due = 0, data = ? where module = 'events' and kind = 'event' and key = ?", JSON.stringify({ step: "end", at: 1 }), String(id));
  const run = await rig.schedule("core:timer"); ok(run); return run;
}

test("3. Every host action checks permission, including manage suffixes, picks, pages and pending moves", { skip }, async () => {
  const rig = await start();
  try {
    await plan(rig, { title: "Raid", when: "every sat 8pm" });
    const before = event(rig);
    for (const suffix of ["", ":s"]) for (const action of ["ping", "change", "cancel", "cancel1", "cancelall", "stop", "repost", "resume", "keep"]) {
      const run = await rig.click(`events:h:1:${action}${suffix}`, { user: cy, fields: { title: "Stolen", when: "sun 6pm", message: "Spam" } });
      ok(run); assert.equal(says(run), "Only the host or the server's staff can do that. The server's owner picks staff roles in /settings.");
      assert.deepEqual(event(rig), before); assert.equal(sends(run).length, 0); assert.equal(edits(run).length, 0);
    }
    for (const [customId, values] of [["events:pick", ["1"]], ["events:w:1:0:s", []]] as const) {
      const run = await rig.click(customId, { user: cy, values: [...values] }); ok(run); assert.equal(says(run), "Only the host or the server's staff can do that. The server's owner picks staff roles in /settings.");
    }
    // A staff member loses their role while a move confirmation is open.
    rig.exec("update core_settings set value = ? where module = 'core'", JSON.stringify({ timezone: NY, staffRoles: [IDS.roleA] }));
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    const move = await rig.click("events:h:1:change:s", { user: bo, fields: { when: "sun 6pm" } }); ok(move);
    const choice = String(components(lastMessage(move))[0]!.customId);
    rig.roles.delete(IDS.bo);
    const denied = await rig.click(choice, { user: bo }); ok(denied); assert.equal(says(denied), "Only the host or the server's staff can do that. The server's owner picks staff roles in /settings.");
    assert.deepEqual(event(rig), before);
  } finally { rig.close(); }
});

test("3. The README's HOSTS=[] recipe lets members run their own events and no one else's", { skip }, async () => {
  const { files } = await assembleTemplate(["events"]);
  files["lib/events/config.ts"] = files["lib/events/config.ts"]!.replace('HOSTS = ["manageMessages"] as const', 'HOSTS = [] as const');
  const rig = await start(files);
  try {
    ok(await rig.command("events plan", {}, { user: bo }));
    const mine = await plan(rig, { title: "Bo's game", when: "in 3 hours" }, bo); assert.ok(mine.card);
    await plan(rig, { title: "Ada's game", when: "in 3 hours" });
    ok(await rig.command("events manage", {}, { user: bo }));
    const own = await rig.click("events:pick", { values: ["1"], user: bo }); ok(own);
    assert.ok(components(lastMessage(own)).some(c => /events:h:1:change/.test(String(c.customId))));
    ok(await rig.click("events:h:1:change:s", { user: bo, fields: { title: "Bo's new game" } }));
    assert.equal(event(rig)!.title, "Bo's new game");
    assert.equal(says(await rig.click("events:pick", { values: ["2"], user: bo })), "Only the host or the server's staff can do that. The server's owner picks staff roles in /settings.");
    assert.equal(says(await rig.click("events:h:2:cancel1:s", { user: bo })), "Only the host or the server's staff can do that. The server's owner picks staff roles in /settings.");
    assert.equal(event(rig, 2)!.state, "scheduled");
    ok(await rig.click("events:h:1:cancel1:s", { user: bo })); assert.equal(event(rig)!.state, "cancelled");
  } finally { rig.close(); }
});

test("6, 7. Only this one keeps the original weekly slot; Every week moves the series to the newly typed day and hour", { skip }, async () => {
  const rig = await start();
  try {
    await plan(rig, { title: "Raid", when: "every sat 8pm" });
    const oldRule = String(event(rig)!.rule);
    // A future Saturday, with its Friday also ahead regardless of when the test runs.
    const slot = nextRepeat(JSON.parse(oldRule), Date.now() + 7 * 86_400_000, NY);
    rig.exec("update events_events set starts_at = ?, ends_at = ? where id = 1", slot, slot + 7_200_000);
    const date = zonedParts(slot - 86_400_000, NY);
    const change = await rig.click("events:h:1:change", { fields: { when: `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")} 6pm` } }); ok(change);
    ok(await rig.click(String(components(lastMessage(change)).find(c => /:one$/.test(String(c.customId)))!.customId)));
    assert.equal(event(rig)!.rule, oldRule); assert.equal(event(rig)!.series_at, slot);
    await drain(rig); await end(rig, 1);
    assert.equal(event(rig, 2)!.starts_at, nextRepeat(JSON.parse(oldRule), slot, NY), "not the Saturday this moved event replaced");
    const move = await rig.click("events:h:2:change", { fields: { when: "sun 6pm" } }); ok(move);
    ok(await rig.click(String(components(lastMessage(move)).find(c => /:all$/.test(String(c.customId)))!.customId)));
    const newRule = JSON.parse(String(event(rig, 2)!.rule)); assert.deepEqual(newRule.days, [0]); assert.equal(newRule.time, "18:00");
    const moved = Number(event(rig, 2)!.starts_at); await drain(rig); await end(rig, 2);
    assert.equal(event(rig, 3)!.starts_at, nextRepeat(newRule, moved, NY));
  } finally { rig.close(); }
});

test("8. Host pings keep the 1,500-character message apart, mention all 1,041 people in pages of 80, and share a cooldown", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await plan(rig, { title: "Big game", when: "in 5 hours" });
    rig.exec("with recursive n(i) as (values(1) union all select i+1 from n where i<1041) insert into events_rsvps (guild_id, event_id, user_id, name, status, at) select ?, 1, cast(500000000000000000+i as text), 'Member', 'going', i from n", G);
    const words = "x".repeat(1500);
    const ping = await rig.click("events:h:1:ping", { fields: { message: words } }); ok(ping);
    assert.equal(sends(ping).length, 0); assert.ok(rig.query("select * from core_queue").length);
    const again = await rig.click("events:h:1:ping:s", { fields: { message: "More" } }); ok(again); assert.match(says(again), /You can ping everyone going again/);
    const runs = await drain(rig), sent = runs.flatMap(sends);
    assert.equal(sent.length, 15); assert.ok(textOf(sent[0]!.message).includes(words)); assert.equal(mentions(textOf(sent[0]!.message)).length, 0);
    const sizes = sent.slice(1).map(s => mentions(textOf(s.message)).length); assert.deepEqual(sizes, [...Array(13).fill(80), 1]);
    assert.equal(new Set(sent.flatMap(s => mentions(textOf(s.message)))).size, 1041);
    assert.ok(runs.every(run => run.sql.length + run.calls.length < 900));
    assert.equal(rig.query("select * from core_queue").length, 0);
  } finally { rig.close(); }
});

test("8. A busy page of mentions retries without repeating the header or earlier mentions", { skip }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: "Game", when: "in 5 hours" });
    await press(rig, card!, "going", bo);
    ok(await rig.click("events:h:1:ping", { fields: { message: "Bring snacks" } }));
    const header = await drain(rig, 1); assert.match(textOf(sends(header[0]!)[0]!.message), /Bring snacks/);
    rig.refuse.set(HERE, "slow down: channel busy");
    const busy = await drain(rig, 1); assert.equal(sends(busy[0]!).length, 0); assert.equal(rig.query("select tries from core_queue")[0]!.tries, 0);
    rig.refuse.clear(); const sent = (await drain(rig)).flatMap(sends); assert.equal(sent.length, 1); assert.deepEqual(mentions(textOf(sent[0]!.message)), [`<@${IDS.bo}>`]);
  } finally { rig.close(); }
});

test("10. Role pings default off and are hidden; enabling them only mentions the role on the posted card", { skip }, async () => {
  const { files } = await assembleTemplate(["events"]);
  const rig = await start(files);
  try {
    rig.exec("insert into core_settings (guild, module, value) values (?, 'events', ?)", G, JSON.stringify({ pingRole: IDS.roleA }));
    const quiet = await plan(rig, { title: "Quiet", when: "in 5 hours" });
    assert.notEqual(rig.version.manifest.mentionRoles, true);
    assert.doesNotMatch(says(quiet.preview), /<@&|Role ping|📣 Pings/); assert.doesNotMatch(textOf(sends(quiet.posted)[0]!.message), /<@&/);
    const page = await rig.click("core:s:go", { values: ["events"] }); ok(page); assert.doesNotMatch(says(page), /Ping a role/);
    files["lib/events/config.ts"] = files["lib/events/config.ts"]!.replace("ROLE_PINGS = false", "ROLE_PINGS = true");
    await rig.update(files); const loud = await plan(rig, { title: "Loud", when: "in 5 hours" });
    assert.equal(rig.version.manifest.mentionRoles, true); assert.match(says(loud.preview), /📣 Pings the role set in \/settings/); assert.doesNotMatch(says(loud.preview), /<@&/);
    assert.match(textOf(sends(loud.posted)[0]!.message), /<@&400000000000000001>/);
  } finally { rig.close(); }
});

test("12. events:going is durable once per person and event, including a waiting-list promotion", { skip }, async () => {
  const { files, modules } = await assembleTemplate(["events"]);
  files["lib/probe/index.ts"] = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", on: { "events:going": async (data, ctx) => { await ctx.sql.exec("insert into probe_hits (event_id, user_id) values (?, ?)", data.event, data.user); } }, migrations: ["create table probe_hits (id integer primary key, event_id integer, user_id text)"] });`;
  files["bot.ts"] = botTs([...modules, "probe"]);
  const rig = await start(files);
  try {
    const { card } = await plan(rig, { title: "Game", when: "in 3 hours", spots: "1" });
    await press(rig, card!, "going", bo); await press(rig, card!, "going", bo);
    await press(rig, card!, "maybe", bo); await rig.update(files); await press(rig, card!, "going", bo);
    await press(rig, card!, "going", cy); await press(rig, card!, "no", bo);
    await press(rig, card!, "maybe", cy); await press(rig, card!, "going", cy);
    assert.deepEqual(rig.query("select event_id, user_id from probe_hits"), [{ event_id: 1, user_id: IDS.bo }]);
    assert.deepEqual(rig.query("select went from events_rsvps order by user_id"), [{ went: 1 }, { went: 1 }]);
    const other = await plan(rig, { title: "Other", when: "in 3 hours" }); await press(rig, other.card!, "going", bo, 2);
    assert.equal(rig.query("select * from probe_hits").length, 2);
    // A person's durable flag still counts beyond the card's 5,000-row display limit.
    rig.exec("with recursive n(i) as (values(1) union all select i+1 from n where i<5001) insert into events_rsvps (guild_id, event_id, user_id, name, status, at, went) select ?, 2, cast(500000000000000000+i as text), 'Member', 'going', i, 1 from n", G);
    assert.match(says(await press(rig, other.card!, "going", bo, 2)), /already going/);
    ok(await press(rig, other.card!, "maybe", bo, 2)); ok(await press(rig, other.card!, "going", bo, 2));
    assert.equal(rig.query("select * from probe_hits").length, 2);
    rig.exec("update events_events set spots = 5001 where id = 2");
    const full = await press(rig, other.card!, "going", cy, 2); ok(full); assert.match(says(full), /waiting list, number 1/);
    const again = await press(rig, other.card!, "going", cy, 2); ok(again); assert.match(says(again), /waiting list, number 1/);
  } finally { rig.close(); }
});

test("Busy channel checks are retried and cannot save an unchecked event", { skip }, async () => {
  const rig = await start();
  try {
    rig.refusals.set("fetchMessages", "slow down: channel check");
    const { preview, posted } = await plan(rig, { title: "Game", when: "in 2 hours" });
    assert.match(says(preview), /Press Check again in a minute/); assert.equal(event(rig), undefined); assert.equal(sends(posted).length, 0);
    assert.equal(rig.query("select * from core_timers where module = 'events' and kind = 'check'").length, 1);
    rig.refusals.clear(); rig.exec("update core_timers set due = 0 where kind = 'check'"); ok(await rig.schedule("core:timer"));
    assert.equal(rig.query("select result from events_checks")[0]!.result, "ok");
  } finally { rig.close(); }
});

test("Large waiting-list promotions continue in timers and queue their notifications under the call limit", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await plan(rig, { title: "Game", when: "in 5 hours", spots: "1" });
    rig.exec("with recursive n(i) as (values(1) union all select i+1 from n where i<1001) insert into events_rsvps (guild_id, event_id, user_id, name, status, at) select ?, 1, cast(500000000000000000+i as text), 'Member', 'waiting', i from n", G);
    const changed = await rig.click("events:h:1:change", { fields: { spots: "none" } }); ok(changed);
    assert.equal(rig.query("select * from events_rsvps where status = 'going'").length, 20);
    for (let i = 0; i < 60 && rig.query("select * from core_timers where kind = 'promote'").length; i++) {
      rig.exec("update core_timers set due = 0 where module = 'events' and kind = 'promote'");
      const run = await rig.schedule("core:timer"); ok(run); assert.deepEqual(run.logs, []); assert.ok(run.sql.length + run.calls.length < 900);
    }
    assert.equal(rig.query("select * from events_rsvps where status = 'going'").length, 1001);
    await drain(rig); assert.equal(rig.query("select * from core_queue").length, 0);
  } finally { rig.close(); }
});

test("Event repairs continue across pages without exhausting platform calls", { skip }, async () => {
  const rig = await start();
  try {
    const at = Date.now() - 20 * 60_000;
    rig.exec("with recursive n(i) as (values(1) union all select i+1 from n where i<600) insert into events_events (guild_id, channel_id, home_channel_id, host_id, title, starts_at, ends_at, zone, remind, series_id, next_step, next_at, state, created_at, updated_at) select ?, ?, ?, ?, 'Game', ?, ?, 'UTC', 'none', i, 'start', ?, 'scheduled', ?, ? from n", G, HERE, HERE, IDS.ada, at, at + 3_600_000, at, at, at);
    ok(await rig.schedule("core:sweep"));
    for (let i = 0; i < 20 && rig.query("select * from core_timers where module = 'events' and kind = 'sweep'").length; i++) {
      rig.exec("update core_timers set due = ? where module = 'events' and kind = 'event'", Date.now() + 86_400_000);
      rig.exec("update core_timers set due = 0 where module = 'events' and kind = 'sweep'");
      const run = await rig.schedule("core:timer"); ok(run); assert.deepEqual(run.logs, []); assert.ok(run.sql.length + run.calls.length < 900);
    }
    assert.equal(rig.query("select * from core_timers where module = 'events' and kind = 'event'").length, 600);
    assert.equal(rig.query("select * from core_timers where kind = 'sweep'").length, 0);
  } finally { rig.close(); }
});

test("Busy card edits and reposts retry; a busy weekly card resumes later without treating busy as a refusal", { skip }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: "Raid", when: "every sat 8pm" });
    rig.refusals.set(`edit:${card}`, "The service is busy; try again in a moment");
    ok(await press(rig, card!, "going", bo)); assert.equal(event(rig)!.card_gone, 0);
    assert.ok(rig.query("select * from core_timers where key = '1:card'").length);
    rig.refusals.clear(); rig.exec("update core_timers set due = 0 where key = '1:card'");
    ok(await rig.schedule("core:timer"));
    rig.exec("update events_events set card_gone = 1 where id = 1");
    rig.refuse.set(HERE, "busy, try it again later");
    ok(await rig.click("events:h:1:repost")); assert.equal(event(rig)!.card_gone, 1);
    rig.refuse.clear(); await drain(rig); assert.equal(event(rig)!.card_gone, 0);
    rig.refuse.set(HERE, "Missing Permissions (50013)"); await end(rig, 1);
    assert.equal(event(rig, 2)!.state, "paused");
    rig.refuse.set(HERE, "busy, try it again later");
    ok(await rig.click("events:h:2:resume")); assert.equal(event(rig, 2)!.state, "paused");
    assert.equal(rig.query("select * from core_timers where kind = 'resume'").length, 1);
    rig.refuse.clear(); rig.exec("update core_timers set due = 0 where kind = 'resume'"); ok(await rig.schedule("core:timer"));
    assert.equal(event(rig, 2)!.state, "scheduled");
  } finally { rig.close(); }
});

test("Review B1. Cancelled one-offs and stopped series cannot return through repair or a stale start", { skip }, async () => {
  const { files, modules } = await assembleTemplate(["events"]);
  files["lib/probe/index.ts"] = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", migrations: ["create table starts (id integer primary key)"], on: { "events:started": async (data, ctx) => { await ctx.sql.exec("insert into starts values (?)", data.event); } } });`;
  files["bot.ts"] = botTs([...modules, "probe"]);
  const rig = await start(files);
  try {
    for (const [id, when, action] of [[1, "in 3 hours", "cancel1"], [2, "every friday 8pm", "cancelall"]] as const) {
      await plan(rig, { title: "Game", when });
      await step(rig, id); assert.equal(event(rig, id)!.next_step, "start");
      ok(await rig.click(`events:h:${id}:${action}`));
      assert.equal(event(rig, id)!.next_step, null); assert.equal(event(rig, id)!.next_at, null);
      await drain(rig);
      const past = Date.now() - 20 * 60_000;
      rig.exec("update events_events set next_at = ? where id = ?", past, id);
      ok(await rig.schedule("core:sweep"));
      const repaired = await step(rig, id);
      assert.equal(event(rig, id)!.state, "cancelled"); assert.equal(edits(repaired).length, 0);
      // Even an old row still carrying its start cannot revive a cancelled event.
      rig.exec("update events_events set next_step = 'start', next_at = ? where id = ?", past, id);
      rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('events', ?, 'event', ?, 0, ?, 0) on conflict (module, guild, kind, key) do update set due = 0, data = excluded.data", G, String(id), JSON.stringify({ step: "start", at: past }));
      const stale = await step(rig, id);
      assert.equal(event(rig, id)!.state, "cancelled"); assert.equal(edits(stale).length, 0);
      assert.deepEqual(rig.query("select * from starts"), []);
    }
  } finally { rig.close(); }
});

test("Review S1, N5. Moving a live event restores reminders; changing only its length re-arms its timer without a move ping", { skip }, async () => {
  const rig = await start();
  try {
    await plan(rig, { title: "Game", when: "in 3 hours" });
    await step(rig); await step(rig); assert.equal(event(rig)!.state, "live");
    const changed = await rig.click("events:h:1:change", { fields: { when: "tomorrow 8pm" } }); ok(changed);
    assert.equal(event(rig)!.state, "scheduled"); assert.equal(event(rig)!.next_step, "r1");
    assert.doesNotMatch(textOf(edits(changed)[0]!.message), /Happening now/);
    await drain(rig); await step(rig); await step(rig); await drain(rig);
    const starts = Number(event(rig)!.starts_at), p = zonedParts(starts, NY);
    const when = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")} 8pm for 4h`;
    const longer = await rig.click("events:h:1:change", { fields: { when } }); ok(longer);
    assert.equal(event(rig)!.starts_at, starts); assert.equal(event(rig)!.state, "scheduled");
    assert.equal(event(rig)!.ends_at, starts + 4 * 3_600_000);
    assert.equal(event(rig)!.next_step, "r1");
    assert.equal(event(rig)!.next_at, starts - 30 * 60_000);
    assert.equal(rig.query("select * from core_queue").length, 0);
  } finally { rig.close(); }
});

test("Review S2. Double Cancel queues one ping and stale host actions cannot change an ended event", { skip }, async () => {
  const rig = await start();
  try {
    await plan(rig, { title: "Game", when: "in 3 hours" });
    ok(await rig.click("events:h:1:cancel1"));
    const twice = await rig.click("events:h:1:cancel1"); ok(twice);
    assert.equal(says(twice), "This event was cancelled.");
    assert.equal(rig.query("select * from core_queue where kind = 'ping'").length, 1);
    await drain(rig); await plan(rig, { title: "Over", when: "in 3 hours" }); await end(rig, 2);
    const before = event(rig, 2);
    for (const action of ["cancel1", "cancelall", "change", "ping", "stop", "resume", "repost"]) {
      const stale = await rig.click(`events:h:2:${action}`, { fields: { when: "tomorrow 8pm", message: "Hello" } }); ok(stale);
      assert.equal(says(stale), "This event is over."); assert.deepEqual(event(rig, 2), before);
    }
    assert.equal(rig.query("select * from core_queue").length, 0);
  } finally { rig.close(); }
});

test("Review S3, S12, S17. Resume clears post's stop, gives its reason and describes automatic busy retries", { skip }, async () => {
  const rig = await start();
  try {
    await plan(rig, { title: "Raid", when: "every sat 8pm" });
    rig.refuse.set(HERE, "Missing Permissions (50013)"); await end(rig, 1);
    for (let i = 0; i < 3; i++) {
      const refused = await rig.click("events:h:2:resume"); ok(refused);
      assert.equal(says(refused), "Its role needs Send Messages and Embed Links there.");
    }
    rig.refusals.set("fetchMessages", "slow down: checking");
    assert.match(says(await rig.click("events:h:2:resume")), /It tries again in a minute\./);
    rig.refusals.clear(); rig.refuse.set(HERE, "slow down: sending");
    assert.equal(says(await rig.click("events:h:2:resume")), "Discord is busy. The bot tries again in a minute.");
    rig.refuse.clear();
    const resumed = await rig.click("events:h:2:resume"); ok(resumed);
    assert.equal(event(rig, 2)!.state, "scheduled"); assert.equal(sends(resumed).length, 1);
    assert.equal(rig.query("select * from core_problems where purpose = 'event-2'").length, 0);
    rig.exec("update events_events set card_gone = 1 where id = 2"); rig.refuse.set(HERE, "slow down: repost");
    assert.equal(says(await rig.click("events:h:2:repost")), "Discord is busy. The bot tries again in a minute.");
  } finally { rig.close(); }
});

test("Review S4-S5. Going promises no past reminder and lowering spots prevents overfilling on departure", { skip }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: "Soon", when: "in 5 minutes", spots: "2" });
    assert.equal(says(await press(rig, card!, "going", ada)), "You're going.");
    await step(rig); assert.equal(event(rig)!.state, "live");
    assert.equal(says(await press(rig, card!, "going", bo)), "You're going.");
    ok(await press(rig, card!, "going", cy));
    ok(await rig.click("events:h:1:change", { fields: { spots: "1" } }));
    ok(await press(rig, card!, "no", ada));
    assert.deepEqual(rig.query("select user_id, status from events_rsvps order by user_id"), [
      { user_id: IDS.ada, status: "no" }, { user_id: IDS.bo, status: "going" }, { user_id: IDS.cy, status: "waiting" },
    ]);
    assert.equal(rig.query("select * from core_queue").length, 0);
  } finally { rig.close(); }
});

test("Review N3-N4. Only this one preserves series length; multi-day rules offer only that choice", { skip }, async () => {
  const rig = await start();
  try {
    await plan(rig, { title: "Raid", when: "every sat 8pm for 3h" });
    const move = await rig.click("events:h:1:change", { fields: { when: "fri 8pm for 1h" } }); ok(move);
    ok(await rig.click(String(components(lastMessage(move)).find(c => /:one$/.test(String(c.customId)))!.customId)));
    assert.equal(Number(event(rig)!.ends_at) - Number(event(rig)!.starts_at), 3_600_000);
    assert.equal(event(rig)!.series_len, 3 * 3_600_000);
    await drain(rig); await end(rig, 1);
    assert.equal(Number(event(rig, 2)!.ends_at) - Number(event(rig, 2)!.starts_at), 3 * 3_600_000);
    assert.equal(event(rig, 2)!.series_len, null);
    await plan(rig, { title: "Twice", when: "every mon and thu 7pm" });
    const rule = event(rig, 3)!.rule;
    const multiple = await rig.click("events:h:3:change", { fields: { when: "tue 7pm" } }); ok(multiple);
    const choices = components(lastMessage(multiple));
    assert.match(says(multiple), /Twice is weekly\. Move only this one\?/); assert.doesNotMatch(says(multiple), /Every week|every week from/);
    assert.ok(choices.some(c => /:one$/.test(String(c.customId)))); assert.ok(!choices.some(c => /:all$/.test(String(c.customId))));
    ok(await rig.click(String(choices[0]!.customId).replace(/:one$/, ":all")));
    assert.equal(event(rig, 3)!.rule, rule, "a stale Every week press cannot drop a day");
  } finally { rig.close(); }
});

test("Review N6-N8. Nearest upcoming events lead manage; previews show spots without #0 and cards name the host", { skip }, async () => {
  const rig = await start();
  try {
    const { preview, posted } = await plan(rig, { title: "Raid", when: "every sat 8pm", spots: "20" });
    assert.match(says(preview), /Spots 20/); assert.doesNotMatch(says(preview), /Event #0/);
    assert.match(textOf(sends(posted)[0]!.message), /Hosted by Ada.*Event #1/);
    assert.match(textOf(sends(posted)[0]!.message), /Spots 20/); assert.deepEqual(mentions(textOf(sends(posted)[0]!.message)), []);
    rig.exec("update events_events set host_name = '' where id = 1");
    const next = await end(rig, 1); assert.match(textOf(sends(next)[0]!.message), new RegExp(`Hosted by user ${IDS.ada}`));
    assert.deepEqual(mentions(textOf(sends(next)[0]!.message)), []); assert.equal(event(rig)!.host_name, `user ${IDS.ada}`);
    const at = Date.now() + 3_600_000;
    rig.exec("with recursive n(i) as (values(1) union all select i+1 from n where i<30) insert into events_events (guild_id, channel_id, home_channel_id, host_id, host_name, title, starts_at, ends_at, zone, remind, series_id, state, created_at, updated_at) select ?, ?, ?, ?, 'Ada', 'Upcoming '||i, ?+i*3600000, ?+i*3600000+3600000, 'UTC', 'none', i, 'scheduled', ?, ? from n", G, HERE, HERE, IDS.ada, at, at, at, at);
    const manage = await rig.command("manage"); ok(manage);
    const options = components(lastMessage(manage)).find(c => c.customId === "events:pick")!.options as Array<{ value: string }>;
    assert.equal(options[0]!.value, "3"); assert.equal(options.length, 25); assert.ok(!options.some(o => o.value === "1"));
  } finally { rig.close(); }
});

test("Review S11-S14. Draft ids do not return; permanent check failures stop; refused Post it clears its problem", { skip }, async () => {
  const rig = await start();
  try {
    const fields = { title: "FIRST", when: "tomorrow 8pm" };
    const first = await rig.click("plan", { fields }); ok(first);
    const old = String(components(lastMessage(first)).find(c => /:post$/.test(String(c.customId)))!.customId);
    await plan(rig, { ...fields, title: "SECOND" });
    const third = await rig.click("plan", { fields: { ...fields, title: "THIRD" } }); ok(third);
    const stale = await rig.click(old); ok(stale);
    assert.equal(says(stale), "You started a newer event, so this one was dropped. Use the newest one.");
    assert.equal(rig.query("select * from events_events").length, 1);
    const button = String(components(lastMessage(third)).find(c => /:post$/.test(String(c.customId)))!.customId);
    rig.refuse.set(HERE, "slow down: send");
    const busy = await rig.click(button); ok(busy); assert.match(says(busy), /^Discord is busy\. Press Check again in a minute\./);
    assert.equal(rig.query("select * from events_events").length, 1);
    rig.refuse.set(HERE, "Missing Permissions (50013)"); ok(await rig.click(button));
    assert.equal(rig.query("select * from core_problems where module = 'events'").length, 0);
    rig.refusals.set("fetchMessages", "slow down: check"); rig.exec("delete from events_checks");
    const draft = await rig.click("plan", { fields }); ok(draft);
    const check = String(components(lastMessage(draft)).find(c => /:check$/.test(String(c.customId)))!.customId);
    ok(await rig.click(check)); assert.equal(rig.query("select * from core_timers where module = 'events' and kind = 'check'").length, 1);
    rig.refusals.set("fetchMessages", "Missing Permissions (50013)"); rig.exec("update core_timers set due = 0 where kind = 'check'");
    ok(await rig.schedule("core:timer")); assert.equal(rig.query("select * from core_timers where module = 'events' and kind = 'check'").length, 0);
  } finally { rig.close(); }
});

test("Review S15-S17, N14. Event names and host text are quiet; cooldown keeps typed text; nobody going is honest", { skip }, async () => {
  const rig = await start();
  try {
    const { card } = await plan(rig, { title: `<@&${IDS.roleA}> Raid`, when: "in 3 hours" });
    assert.equal(event(rig)!.title, "@role Raid");
    const empty = await rig.click("events:h:1:ping", { fields: { message: "Hello" } }); ok(empty);
    assert.equal(says(empty), "Nobody is going yet, so nobody was pinged."); assert.equal(rig.query("select * from core_queue").length, 0);
    rig.exec("delete from core_cooldowns"); ok(await press(rig, card!, "going", bo));
    ok(await rig.click("events:h:1:ping", { fields: { message: `Bring <@&${IDS.roleA}> snacks` } }));
    const again = await rig.click("events:h:1:ping", { fields: { message: "Keep this message" } }); ok(again);
    assert.match(says(again), /^You can ping everyone going again <t:\d+:R>\. Your message wasn't sent\. Here it is to copy\.\n```\nKeep this message\n```$/);
    const sent = (await drain(rig)).flatMap(sends).map(s => textOf(s.message)).join("\n");
    assert.match(sent, /Bring @role snacks/); assert.doesNotMatch(sent, /<@&/);
    await step(rig); assert.doesNotMatch((await drain(rig)).flatMap(sends).map(s => textOf(s.message)).join("\n"), /<@&/);
    ok(await rig.click("events:h:1:change", { fields: { title: `<@&${IDS.roleA}> Changed` } })); assert.equal(event(rig)!.title, "@role Changed");
    ok(await rig.click("events:h:1:cancel1")); assert.doesNotMatch((await drain(rig)).flatMap(sends).map(s => textOf(s.message)).join("\n"), /<@&/);
    const past = await rig.click("plan", { fields: { title: "Past", when: "today 12:01am" } }); ok(past);
    assert.match(says(past), /Did you mean <t:\d+:F>\? Type it that way to use it\./);
  } finally { rig.close(); }
});

test("Review S16. Members hosting cannot pick the server zone, including a forged zone action", { skip }, async () => {
  const { files } = await assembleTemplate(["events"]);
  files["lib/events/config.ts"] = files["lib/events/config.ts"]!.replace('HOSTS = ["manageMessages"] as const', 'HOSTS = [] as const');
  const rig = await start(files);
  try {
    rig.exec("update core_settings set value = '{}' where module = 'core'");
    const member = await rig.click("plan", { user: cy, fields: { title: "Game", when: "tomorrow 8pm" } }); ok(member);
    assert.match(says(member), /The server's owner sets it in \/settings\./);
    assert.ok(!components(lastMessage(member)).some(c => /:zone$/.test(String(c.customId))));
    const id = String(components(lastMessage(member)).find(c => /:post$/.test(String(c.customId)))!.customId).replace(/:post$/, ":zone");
    ok(await rig.click(id, { user: cy, values: ["Asia/Tokyo"] }));
    assert.deepEqual(rig.query("select value from core_settings where module = 'core'"), [{ value: "{}" }]);
    const owner = await rig.click("plan", { fields: { title: "Game", when: "tomorrow 8pm" } }); ok(owner);
    const zone = components(lastMessage(owner)).find(c => /:zone$/.test(String(c.customId))); assert.ok(zone);
    assert.equal((zone.options as unknown[]).length, 25);
    ok(await rig.click(String(zone.customId), { values: ["Asia/Tokyo"] }));
    assert.match(String(rig.query("select value from core_settings where module = 'core'")[0]!.value), /Asia\/Tokyo/);
  } finally { rig.close(); }
});
