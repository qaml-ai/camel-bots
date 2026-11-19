// Fix round 4 for the events page: names on a card can't become links, and an answer someone already gave is told only
// after the channel check, so a member who lost the channel learns nothing from pressing again.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { PAGE } from "../templates/lib/events/config.ts";
import { shownName } from "../templates/lib/events/views.ts";
import { answered, call, channelId, insertEvent, refused, skip, start } from "./templates-events-rig.ts";

const options = { skip, timeout: 240_000 };

test("a name on a card is markdown escaped and never pings", () => {
  assert.equal(shownName("[Free Nitro](https://nitro.example)"), "\\[Free Nitro\\]\\(https://nitro.example\\)");
  assert.equal(shownName("**Ada** @everyone"), "\\*\\*Ada\\*\\* @‍everyone");
  assert.equal(shownName("Bo"), "Bo");
});

for (const storage of ["bot", "server"] as const) describe(`events fix round 4: ${storage} storage`, () => {
  test("pressing an answer again in a channel the member can no longer see reads as a missing event", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 2, { channel_id: channelId(2) });
      answered(await call(rig, "signup", { event: 2, status: "going" }, "member"));
      // Older than the 3 second wait, so only the channel decides.
      rig.exec("update events_rsvps set at = ?", Date.now() - 5_000);
      rig.refusals.set(`memberPermissions:${channelId(2)}`, new Error("no view"));
      for (const status of ["going", "maybe", "no"]) refused(await call(rig, "signup", { event: 2, status }, "member"), PAGE.gone);
      refused(await call(rig, "signup", { event: 999, status: "going" }, "member"), PAGE.gone);
    } finally { rig.close(); }
  });
});
