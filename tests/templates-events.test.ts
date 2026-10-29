// events (docs/templates/events.md §5.4, events with sign-ups): its acceptance scenarios (§13, 29-33), run through the
// real runtime with tests/template-harness.ts. The server's zone is New York. Ada owns the server and hosts; Bo and Cy
// are members. "Due" means the event's timer is moved into the past and core's alarm fires.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { nextRepeat } from "../templates/lib/core/time.ts";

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

async function start(): Promise<TemplateRig> {
  const rig = await TemplateRig.start(["events"], pool);
  ok(await rig.command("help"));
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?)", G, JSON.stringify({ timezone: NY }));
  return rig;
}

/** plan's form, its preview, then Post it: the card's message id (or the preview run, when it didn't post). */
async function plan(rig: TemplateRig, fields: Record<string, string>) {
  const preview = await rig.click("plan", { modal: "events-event", fields: { title: "", when: "", where: "", details: "", spots: "", ...fields } });
  ok(preview);
  const draft = components(lastMessage(preview)).map(component => /^events:e:(\d+):/.exec(String(component.customId))?.[1]).find(Boolean)!;
  const posted = await rig.click(`events:e:${draft}:post`, { messageId: rig.lastMessageId(preview) });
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
    assert.match(textOf(sends(left)[0]!.message), /^🎟️ <@300000000000000003> A spot opened up\. You're going to \*\*Game night\*\* <t:\d+:R>\.$/);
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
    assert.equal(sends(reminded).length, 1);
    const text = textOf(sends(reminded)[0]!.message);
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
    await step(rig); // the reminder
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
    await step(rig); // the reminder
    const started = await step(rig);
    assert.equal(event(rig)!.card_gone, 1);
    assert.equal(event(rig)!.state, "live");
    const [alert] = sends(started);
    assert.match(textOf(alert!.message), /⚠️ <@300000000000000001> The card for \*\*Game night\*\* in <#200000000000000001> was deleted, so nobody can sign up\. Press Post the card again to put it back\./);
    assert.ok(components(alert!.message).some(component => component.customId === "events:h:1:repost"));
    const ended = await step(rig);
    assert.equal(edits(ended).length, 0);
    assert.equal(sends(ended).length, 0, "told once");
    const again = await rig.click("events:h:1:repost", { messageId: alert!.id, user: ada });
    const [reposted] = sends(again);
    assert.match(textOf(reposted!.message), /✅ \*\*Going\*\* \(1\) · Bo/);
    assert.deepEqual(mentions(textOf(reposted!.message)), []);
    assert.equal(event(rig)!.card_gone, 0);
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
    assert.equal(says(await rig.click("events:h:1:cancel1", { messageId: card!, user: cy })), "Only the host or the server's staff can do that.");
    const moved = await rig.click("events:h:1:change", { messageId: card!, user: ada, modal: "events-event", fields: { when: "in 3 hours", spots: "2" } });
    assert.equal(says(moved), "Changed.");
    const texts = sends(moved).map(found => textOf(found.message));
    assert.ok(texts.some(text => /^🎟️ <@300000000000000003> A spot opened up/.test(text)), "a spot more: Cy moves up");
    assert.ok(texts.some(text => /^🕒 \*\*Game night\*\* moved to <t:\d+:F>\./.test(text)));
  } finally { rig.close(); }
});

void bo;
