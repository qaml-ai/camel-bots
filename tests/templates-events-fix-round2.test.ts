// Fix round 2 for the events page: signup's order and cost, one wait per event, the repost guard through core, @everyone in
// Where, edited text keeping its markup and line breaks, the empty words, "Not set" on the empty overview, picker values.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { PAGE } from "../templates/lib/events/config.ts";
import { IDS } from "./template-harness.ts";
import { BO, CY, HERE, HOUR, answered, call, channelId, data, event, future, insertEvent, iso, refused, saveArgs, skip, start, state } from "./templates-events-rig.ts";

const options = { skip, timeout: 240_000 };
const HOST = ["manageServer", "manageMessages", "view", "send", "history"] as const;
// Every permission read, the channel's and the server-wide one (who.can in a method asks Discord): each takes an action.
const permissionReads = (reply: Awaited<ReturnType<typeof call>>) => reply.run.calls.filter(c => c.method === "memberPermissions");
const ROLE = "400000000000000009";

for (const storage of ["bot", "server"] as const) describe(`events fix round 2: ${storage} storage`, () => {
  test("signup checks the database first, then the channel for everyone, then the wait and the timeout; a missing and a hidden id read alike", options, async () => {
    const rig = await start(storage), original = RecordingDiscordHost.prototype.fetchMember;
    try {
      insertEvent(rig, 1);
      insertEvent(rig, 2, { channel_id: channelId(2) });
      insertEvent(rig, 3, { state: "paused", message_id: null });
      insertEvent(rig, 4, { state: "ended", next_step: null, next_at: null });
      rig.refusals.set(`memberPermissions:${channelId(2)}`, new Error("no view"));
      // Answer event 1: this starts its wait.
      answered(await call(rig, "signup", { event: 1, status: "maybe" }, "member"));
      const before = state(rig);
      const cost = new Map<number, number>();
      for (const id of [2, 3, 4, 999]) {
        const reply = await call(rig, "signup", { event: id, status: "going" }, "member");
        refused(reply, PAGE.gone);
        cost.set(id, permissionReads(reply).length);
        assert.equal(state(rig), before);
      }
      // A missing, paused or ended event costs no Discord read; a hidden one costs two (its channel, then whether they manage the server).
      assert.deepEqual([...cost], [[2, 2], [3, 0], [4, 0], [999, 0]]);
      // The same while timed out: the words don't split missing from hidden.
      RecordingDiscordHost.prototype.fetchMember = async function (guild, user) {
        const member = await original.call(this, guild, user);
        return user === CY.id ? { ...member, timedOutUntil: Date.now() + HOUR } : member;
      };
      for (const id of [2, 999]) refused(await call(rig, "signup", { event: id, status: "going" }, "member"), PAGE.gone);
      insertEvent(rig, 5);
      // (Their answer to event 1 is older than the 1 second wait across events by now.)
      rig.exec("update events_rsvps set at = ?", Date.now() - 5_000);
      refused(await call(rig, "signup", { event: 5, status: "going" }, "member"), PAGE.timedOut);
    } finally { RecordingDiscordHost.prototype.fetchMember = original; rig.close(); }
  });

  test("a manager who cannot see the event's channel cannot answer there: nothing is edited or saved", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1);
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, ["manageServer", "send", "history"]);
      const before = state(rig), reply = await call(rig, "signup", { event: 1, status: "going" }, "manager");
      refused(reply, PAGE.needView);
      assert.equal(state(rig), before);
      assert.ok(!reply.run.calls.some(c => ["edit", "send", "dm"].includes(c.method)));
      assert.deepEqual(rig.query("select * from events_rsvps"), []);
    } finally { rig.close(); }
  });

  test("the repost guard is per event, through core's cooldown: one card's queued repost refuses that card only", options, async () => {
    const source = readFileSync(new URL("../templates/lib/events/dashboard.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /core_queue/);
    assert.doesNotMatch(source, /core\.queue\.pending/);
    assert.match(source, /core\.cooldown\(guild, String\(found\.id\), "repost"/);
    const rig = await start(storage);
    try {
      insertEvent(rig, 1, { card_gone: 1 }); insertEvent(rig, 2, { card_gone: 1 });
      rig.refuse.set(HERE, "busy, try it again later");
      assert.deepEqual(answered(await call(rig, "host", { event: 1, action: "repost" })), { done: PAGE.retrying });
      // Another card's repost is its own: it queues too. Only the same event's second press is refused.
      refused(await call(rig, "host", { event: 1, action: "repost" }), PAGE.repostQueued);
      assert.deepEqual(answered(await call(rig, "host", { event: 2, action: "repost" })), { done: PAGE.retrying });
      refused(await call(rig, "host", { event: 2, action: "repost" }), PAGE.repostQueued);
      assert.equal(rig.query("select * from core_queue where kind = 'repost'").length, 2);
      assert.deepEqual(rig.query<{ user_id: string }>("select user_id from core_cooldowns where name = 'repost' order by user_id").map(r => r.user_id), ["1", "2"]);
    } finally { rig.close(); }
  });

  test("@everyone and @here in Where need Mention Everyone, on a new event and an edit; saved words still save", options, async () => {
    const rig = await start(storage), at = future();
    try {
      insertEvent(rig, 1, { place: "Lobby @here" });
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      for (const args of [saveArgs(at, { place: "@everyone" }), saveArgs(at, { event: 1, events_start: iso(at + 5 * HOUR), place: "Lobby @here @everyone" })]) {
        const before = state(rig);
        refused(await call(rig, "save", args, "manager"), PAGE.everyone);
        assert.equal(state(rig), before);
      }
      // The saved place (with @here in it) stays when another field changes.
      answered(await call(rig, "save", saveArgs(at, { event: 1, title: "Renamed", events_start: iso(event(rig).starts_at), place: "Lobby @here" }), "manager"));
      assert.equal(event(rig).place, "Lobby @here");
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, [...HOST, "mentionEveryone"]);
      answered(await call(rig, "save", saveArgs(at, { place: "@everyone" }), "manager"));
    } finally { rig.close(); }
  });

  test("fixing a typo keeps the channel, role and time in the text, and details keep their line breaks", options, async () => {
    const rig = await start(storage), at = future();
    try {
      // (A title never holds a role mention: the card writes it as "@role".)
      const title = `Raid in <#${HERE}>`, place = `Meet in <#${HERE}>`;
      const details = `Meet in <#${HERE}>, ping <@&${ROLE}> at <t:1790000000:F>\nBring snaks\nDoors at 7`;
      insertEvent(rig, 1, { title, place, details });
      const row = (await data(rig, "list", { view: "upcoming" })).rows[0];
      assert.equal(row.details.split("\n").length, 3, "the page keeps the line breaks");
      const moved = iso(at + 3 * HOUR);
      // One typo fixed in each field.
      answered(await call(rig, "save", saveArgs(at, { event: 1, title: row.title.replace("Raid", "Raids"), place: row.place.replace("Meet", "Meat"),
        details: row.details.replace("snaks", "snacks"), events_start: moved })));
      assert.deepEqual([event(rig).title, event(rig).place, event(rig).details],
        [`Raids in <#${HERE}>`, `Meat in <#${HERE}>`, details.replace("snaks", "snacks")]);
      // Saving as shown writes the same text again.
      const again = (await data(rig, "list", { view: "upcoming" })).rows[0];
      answered(await call(rig, "save", saveArgs(at, { event: 1, title: again.title, place: again.place, details: again.details, events_start: moved })));
      assert.equal(event(rig).details, details.replace("snaks", "snacks"));
      // Words that went away leave their markup behind; new words are saved as typed.
      answered(await call(rig, "save", saveArgs(at, { event: 1, title: "Plain", place: "Here", details: "One\nTwo", events_start: moved })));
      assert.deepEqual([event(rig).title, event(rig).place, event(rig).details], ["Plain", "Here", "One\nTwo"]);
    } finally { rig.close(); }
  });

  test("the empty Coming up words suit members; the plan hint is a separate line from manager-only data", options, async () => {
    const page = readFileSync(new URL("../templates/lib/events/page.tsx", import.meta.url), "utf8");
    assert.match(page, /empty="Nothing planned yet\."/);
    assert.doesNotMatch(page, /empty="[^"]*Plan an event/);
    assert.match(page, /<Text [^>]*when=\{bot\.data\("events_overview"\)\.plan_hint\}/);
    const rig = await start(storage);
    try {
      // Managers read the hint while nothing is planned; members' list has only the neutral words and no tab to point at.
      assert.equal((await data(rig, "overview")).plan_hint, PAGE.planHint);
      insertEvent(rig, 1);
      assert.equal((await data(rig, "overview")).plan_hint, undefined);
      assert.deepEqual((await data(rig, "list", { view: "upcoming" }, "member")).rows.map((r: any) => r.id), [1]);
    } finally { rig.close(); }
  });

  test("the settings method checks a picker's channel against the server's listing (core.checkSettingIn): a listed one saves, an unlisted one is refused", options, async () => {
    const rig = await start(storage);
    try {
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      const before = (await data(rig, "overview")).event_channel;
      // channelId(99) is not in the rig's channel listing (channelId(1..60) are): refused with core's words, nothing saved.
      for (const key of ["events_event_channel", "events_alert_channel"]) {
        const reply = await call(rig, "settings", { events_event_channel: HERE, events_alert_channel: HERE, [key]: channelId(99) }, "manager");
        assert.deepEqual([reply.run.outcome.ok, reply.run.outcome.reason], [false, "refused"], `${key} not listed`);
        assert.match(String(reply.refusal), /takes a channel of this server/);
      }
      assert.equal((await data(rig, "overview")).event_channel, before, "nothing was saved");
      answered(await call(rig, "settings", { events_event_channel: channelId(5), events_alert_channel: HERE }, "manager"));
      assert.equal((await data(rig, "overview")).event_channel, channelId(5));
    } finally { rig.close(); }
  });
});
