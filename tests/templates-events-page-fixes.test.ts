// Fix round 1 for the events page: stored words kept on an unchanged edit, the caller's channel rights on every write,
// cheap member presses, @everyone, the zone left unset, cancelled events in Past, and a repost already queued.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { PAGE } from "../templates/lib/events/config.ts";
import { IDS } from "./template-harness.ts";
import { BO, CY, G, HERE, HOUR, MINUTE, answered, call, channelId, data, event, future, insertEvent, iso, patch, read, refused, saveArgs, signup, skip, start, state } from "./templates-events-rig.ts";

const options = { skip, timeout: 240_000 };
const HOST = ["manageServer", "manageMessages", "view", "send", "history"] as const;
const memberReads = (reply: Awaited<ReturnType<typeof read>>) => reply.run.calls.filter(c => c.method === "memberPermissions");
const discordCalls = (reply: Awaited<ReturnType<typeof call>>) => reply.run.calls.filter(c => ["memberPermissions", "fetchMember"].includes(c.method));

for (const storage of ["bot", "server"] as const) describe(`events fixes: ${storage} storage`, () => {
  test("saving an edit as the form showed it keeps the written title, place and details; a real change saves what was typed", options, async () => {
    const rig = await start(storage), at = future();
    try {
      const place = `https://discord.com/events/${G}/900000000000000001`;
      const details = `Meet in <#${IDS.general}>, ping <@&400000000000000009> at <t:1790000000:F>, id 900000000000000001`;
      insertEvent(rig, 1, { title: "Raid <@&400000000000000009>", place, details });
      const row = (await data(rig, "list", { view: "upcoming" })).rows[0];
      // A link stays as it is (its ids too); the rest of the words are cleaned.
      assert.equal(row.place, place);
      assert.notEqual(row.details, details, "the page shows cleaned text");
      const moved = iso(at + 3 * HOUR);
      answered(await call(rig, "save", saveArgs(at, { event: 1, title: row.title, place: row.place, details: row.details, events_start: moved })));
      const kept = event(rig);
      assert.deepEqual([kept.title, kept.place, kept.details], ["Raid <@&400000000000000009>".replace(/<@&\d+>/, "@role"), place, details]);
      // The same with the size guard's cut: a cut text with "…" is still the cleaned form.
      const cut = row.details.slice(0, 20) + "…";
      answered(await call(rig, "save", saveArgs(at, { event: 1, title: row.title, place: row.place, details: cut, events_start: moved })));
      assert.equal(event(rig).details, details);
      // A real change saves what was typed.
      answered(await call(rig, "save", saveArgs(at, { event: 1, title: "New name", place: "The lounge", details: "Bring <snacks>", events_start: moved })));
      assert.deepEqual([event(rig).title, event(rig).place, event(rig).details], ["New name", "The lounge", "Bring <snacks>"]);
    } finally { rig.close(); }
  });

  test("a manager who cannot post in the event's channel cannot save, cancel or add someone there", options, async () => {
    const rig = await start(storage), at = future();
    try {
      insertEvent(rig, 1);
      rig.inServer.set(`${G}:${BO.id}`, ["manageServer", "manageMessages", "send"]);
      const before = state(rig);
      for (const [short, args] of [["save", saveArgs(at, { event: 1 })], ["cancel", { event: 1, what: "this" }], ["host", { event: 1, action: "answer", events_member: CY.id }]] as const) {
        const reply = await call(rig, short, args, "manager");
        refused(reply, PAGE.cantPost);
        assert.equal(state(rig), before);
        assert.ok(!reply.run.calls.some(c => ["send", "edit", "dm"].includes(c.method)));
      }
    } finally { rig.close(); }
  });

  test("an answer already given is answered from the database after one channel read, with no Discord write", options, async () => {
    const rig = await start(storage), at = future();
    try {
      insertEvent(rig, 1, { spots: 1 });
      signup(rig, 1, CY, "maybe", at); signup(rig, 1, BO, "going", at);
      const before = state(rig);
      const again = await call(rig, "signup", { event: 1, status: "maybe" }, "member");
      assert.deepEqual(answered(again), { done: PAGE.alreadyMaybe });
      for (const reply of [again, await call(rig, "signup", { event: 1, status: "maybe" }, "member")]) {
        // The channel is checked first (fix round 4), so a member who lost it learns nothing from their answer.
        assert.equal(discordCalls(reply).filter(c => c.method === "memberPermissions" && c.args[2] !== undefined && c.args[2] !== null).length, 1);
        assert.deepEqual(reply.run.actions, []);
      }
      assert.equal(state(rig), before);
    } finally { rig.close(); }
  });

  test("changing an answer twice within three seconds is refused; the first change is kept", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1);
      assert.match(answered(await call(rig, "signup", { event: 1, status: "maybe" }, "member")).done, /maybe/i);
      const before = state(rig), reply = await call(rig, "signup", { event: 1, status: "no" }, "member");
      refused(reply, PAGE.waitAnswer);
      assert.equal(state(rig), before);
      // Round 2: the caller's channel read comes first (one read), then the wait.
      assert.ok(discordCalls(reply).filter(c => typeof c.args[2] === "string").length <= 1, "at most one channel read");
      assert.equal(rig.query<{ status: string }>("select status from events_rsvps where user_id = ?", CY.id)[0]!.status, "maybe");
      // Past the wait, the change goes through.
      rig.exec("update events_rsvps set at = ?", Date.now() - 5_000);
      assert.match(answered(await call(rig, "signup", { event: 1, status: "no" }, "member")).done, /not going/i);
    } finally { rig.close(); }
  });

  test("a timed-out member cannot answer", options, async () => {
    const rig = await start(storage), original = RecordingDiscordHost.prototype.fetchMember;
    try {
      insertEvent(rig, 1);
      RecordingDiscordHost.prototype.fetchMember = async function (guild, user) {
        const member = await original.call(this, guild, user);
        return user === CY.id ? { ...member, timedOutUntil: Date.now() + HOUR } : member;
      };
      const before = state(rig), reply = await call(rig, "signup", { event: 1, status: "going" }, "member");
      refused(reply, PAGE.timedOut);
      assert.equal(state(rig), before);
    } finally { RecordingDiscordHost.prototype.fetchMember = original; rig.close(); }
  });

  test("a member's list checks at most three channels, the soonest events' first, and at most four reads", options, async () => {
    const rig = await start(storage), at = future();
    try {
      for (let n = 1; n <= 10; n++) insertEvent(rig, n, { channel_id: channelId(n), starts_at: at + n * MINUTE, ends_at: at + n * MINUTE + HOUR });
      const reply = await read(rig, "list", { view: "upcoming" }, "member"), list = answered(reply);
      assert.deepEqual(list.rows.map((r: any) => r.id), [1, 2, 3]);
      assert.equal(list.total, 3);
      const reads = memberReads(reply);
      assert.ok(reads.length <= 4, `${reads.length} reads`);
      assert.deepEqual(reads.filter(c => typeof c.args[2] === "string").map(c => c.args[2]), [channelId(1), channelId(2), channelId(3)]);
    } finally { rig.close(); }
  });

  test("@everyone and @here need Mention Everyone in the event's channel, on save and on a ping", options, async () => {
    const rig = await start(storage), at = future();
    try {
      insertEvent(rig, 1); signup(rig, 1, CY, "going", at);
      rig.inServer.set(`${G}:${BO.id}`, HOST);
      for (const [short, args] of [
        ["save", saveArgs(at, { title: "Hey @everyone" })], ["save", saveArgs(at, { details: "ping @here" })],
        ["save", saveArgs(at, { event: 1, events_start: iso(at + 5 * HOUR), details: "@everyone come" })],
        ["host", { event: 1, action: "ping", message: "@everyone now" }],
      ] as const) {
        const before = state(rig), reply = await call(rig, short, args, "manager");
        refused(reply, PAGE.everyone);
        assert.equal(state(rig), before);
      }
      rig.inServer.set(`${G}:${BO.id}`, [...HOST, "mentionEveryone"]);
      assert.equal(answered(await call(rig, "host", { event: 1, action: "ping", message: "@everyone now" }, "manager")).done, PAGE.pinged);
      assert.equal(PAGE.pinged, "Queued. The bot pings everyone going in the event's channel.");
    } finally { rig.close(); }
  });

  test("the settings form with its zone left on Not set writes no zone", options, async () => {
    const rig = await start(storage);
    try {
      rig.exec("delete from core_settings where module = 'core'");
      const overview = await data(rig, "overview");
      assert.equal(overview.zone, "");
      assert.deepEqual(overview.zone_choices[0], { label: PAGE.notSet, value: "" });
      answered(await call(rig, "settings", { events_alert_channel: HERE, zone: "" }));
      assert.deepEqual(rig.query("select * from core_settings where module = 'core'"), []);
      assert.equal((await data(rig, "overview")).zone, "");
      // Choosing UTC on purpose is a choice.
      answered(await call(rig, "settings", { events_alert_channel: HERE, zone: "UTC" }));
      assert.equal((await data(rig, "overview")).zone, "UTC");
    } finally { rig.close(); }
  });

  test("a cancelled event shows in Past, under Cancelled, at once", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1, { title: "Next week" });
      patch(rig, 1, { state: "cancelled", next_step: null, next_at: null });
      for (const args of [{ view: "past" }, { view: "past", show: "cancelled" }] as const) {
        const list = await data(rig, "list", args);
        assert.deepEqual([list.total, list.rows.map((r: any) => r.id)], [1, [1]]);
      }
      assert.deepEqual((await data(rig, "list", { view: "past", show: "ended" })).rows, []);
      assert.deepEqual((await data(rig, "list", { view: "upcoming" })).rows, []);
    } finally { rig.close(); }
  });

  test("Post the card again while a repost is already queued is refused and queues nothing more", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1, { card_gone: 1 });
      rig.refuse.set(HERE, "busy, try it again later");
      assert.deepEqual(answered(await call(rig, "host", { event: 1, action: "repost" })), { done: PAGE.retrying });
      assert.equal(rig.query("select * from core_queue where kind = 'repost'").length, 1);
      const before = state(rig), reply = await call(rig, "host", { event: 1, action: "repost" });
      refused(reply, PAGE.repostQueued);
      assert.equal(state(rig), before);
      assert.equal(rig.query("select * from core_queue where kind = 'repost'").length, 1);
    } finally { rig.close(); }
  });
});
