// Fix round 5 for the events page: a field the page showed cut (a time reads longer than its notation) can't be edited
// there, a time the page can't read shows as a bracketed word, and a channel listing Discord refuses is told in words.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { PAGE } from "../templates/lib/events/config.ts";
import { restoreMarkup } from "../templates/lib/events/dashboard.ts";
import { IDS } from "./template-harness.ts";
import { BO, HERE, HOUR, NY, answered, call, data, event, future, insertEvent, iso, refused, saveArgs, skip, start, state } from "./templates-events-rig.ts";

const options = { skip, timeout: 240_000 };
const HOST = ["manageServer", "manageMessages", "view", "send", "history"] as const;

test("a time the page can't read shows as [a time], so the ordinary words 'a time' never stand for it", () => {
  const stored = "Kickoff <t:99999999999999:t>. One at a time.";
  assert.equal(restoreMarkup(stored, "One at a time. Kickoff [a time]."), "One at a time. Kickoff <t:99999999999999:t>.");
  // The reviewer's words: "a time" is only words now, so the time isn't put back in the wrong place.
  assert.equal(restoreMarkup(stored, "One at a time. Kickoff a time."), "One at a time. Kickoff a time.");
});

for (const storage of ["bot", "server"] as const) describe(`events fix round 5: ${storage} storage`, () => {
  test("a host's window picks and shows the start on the clock a change saves with; changing only How long moves nothing (fix round 6)", options, async () => {
    const rig = await start(storage), at = future();
    try {
      // Stored on Paris's clock; the server is on New York's (the rig's).
      insertEvent(rig, 1, { zone: "Europe/Paris" });
      const before = (await data(rig, "list", { view: "upcoming" })).rows[0];
      assert.deepEqual([before.zone, before.zone_label], [NY, "New York time"]);
      answered(await call(rig, "save", saveArgs(at, { event: 1, events_start: before.start_iso, title: before.title, events_length: 3 * HOUR })));
      const after = (await data(rig, "list", { view: "upcoming" })).rows[0];
      // The same moment on the same clock before and after; the event now holds the zone it was saved with.
      assert.deepEqual([after.starts_at, after.zone, after.zone_label, after.length], [before.starts_at, NY, "New York time", 3 * HOUR]);
      assert.equal(event(rig).zone, NY);
      // A member's row names no zone, so they read their own clock with no line.
      const member = (await data(rig, "list", { view: "upcoming" }, "member")).rows[0];
      assert.deepEqual([member.zone, member.zone_label], [undefined, undefined]);
    } finally { rig.close(); }
  });

  test("an edit to a field the page showed cut is refused, never cut; left as shown it saves whole", options, async () => {
    const rig = await start(storage), at = future();
    try {
      // The reviewer's cases: an 88-character title with two times is 106 on the page; 985 characters of details with three is over 1,000.
      const title = "Weekly raid night with the whole guild, <t:1790000000:t> and <t:1790003600:t> bring gear";
      const end = " Kickoff <t:1790000000:t>, break <t:1790003600:t>, end <t:1790007200:t>. Bring snacks.";
      const details = `Bring water. ${"a".repeat(985 - 13 - end.length)}${end}`;
      assert.deepEqual([title.length, details.length], [88, 985]);
      insertEvent(rig, 1, { title, details });
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      const row = (await data(rig, "list", { view: "upcoming" })).rows[0];
      assert.deepEqual([row.title.length, row.details.length], [100, 1_000]);
      const same = { event: 1, events_start: iso(event(rig).starts_at), title: row.title, details: row.details };
      const before = state(rig);
      refused(await call(rig, "save", saveArgs(at, { ...same, title: row.title.replace("raid", "Raid") }), "manager"), PAGE.timesTooLong);
      refused(await call(rig, "save", saveArgs(at, { ...same, details: row.details.replace("Bring", "Take") }), "manager"), PAGE.timesTooLong);
      assert.equal(state(rig), before);
      // Left as shown, both keep every word and time.
      answered(await call(rig, "save", saveArgs(at, { ...same, place: "The lounge" }), "manager"));
      assert.deepEqual([event(rig).title, event(rig).details, event(rig).place], [title, details, "The lounge"]);
    } finally { rig.close(); }
  });

  test("a channel listing Discord refuses is words, for a new event and in settings; a busy one stays Discord's wait", options, async () => {
    const rig = await start(storage), at = future();
    try {
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      const before = state(rig);
      rig.refusals.set("listChannels", "Missing Access (50001)");
      refused(await call(rig, "save", saveArgs(at, { events_channel: IDS.levels }), "manager"), PAGE.channelRead);
      refused(await call(rig, "settings", { events_event_channel: HERE }, "manager"), PAGE.channelRead);
      assert.equal(state(rig), before);
      rig.refusals.set("listChannels", "slow down: Discord rate limited this request");
      const busy = await call(rig, "save", saveArgs(at, { events_channel: IDS.levels }), "manager");
      assert.deepEqual([busy.run.outcome.ok, busy.run.outcome.reason === "refused"], [false, false]);
      assert.equal(state(rig), before);
    } finally { rig.close(); }
  });
});
