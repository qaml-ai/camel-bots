// A preview's pins, emojis, stickers and scheduled events (src/app/preview.ts): checked as the live host checks them
// (the manifest, an image's bytes, whose event it is), described in the test channel, never done.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { HostError } from "../src/discord/manage.ts";
import { RecordingDiscordHost, type PreviewAction } from "../src/app/preview.ts";

const TRY = "100000000000000001";
const event: MessageEvent = {
  kind: "message", bot: "b1", guild: "100000000000000000", channel: TRY, user: { id: "300000000000000001", name: "Ana" }, at: 0,
  message: { id: "900000000000000001", content: "hi", mentionsBot: true },
};
const labels = { [TRY]: "#try" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);
const notes = (host: RecordingDiscordHost) => host.actions.map(action => (action as Extract<PreviewAction, { type: "discord" }>).note.replace(" (a preview changes nothing in Discord)", ""));

test("a preview pins, makes emojis, stickers and scheduled events only in words, and lists what it made", async () => {
  const host = new RecordingDiscordHost(event, { manifest: { pins: true, manageExpressions: true, scheduledEvents: true }, labels });
  await host.pin(TRY, "900000000000000001", { reason: "rules" });
  const emoji = await host.createEmoji({ name: "party", image: { data: PNG } });
  const sticker = await host.createSticker({ name: "wave", tags: "👋", image: { data: PNG } });
  const start = Date.parse("2030-06-01T18:00:00Z");
  const made = await host.createScheduledEvent({ name: "Game night", start, location: "Room 2" });
  await host.editScheduledEvent(made.id, { status: "active" });
  assert.deepEqual((await host.listEmojis(null)).map(e => [e.name, e.mine]), [["party", true]]);
  assert.deepEqual((await host.listStickers(null)).map(s => s.name), ["wave"]);
  assert.deepEqual((await host.listScheduledEvents(null)).map(e => [e.name, e.status, e.end]), [["Game night", "active", start + 3_600_000]]);
  await host.deleteEmoji(emoji.mention, {});
  await host.deleteSticker(sticker.id, {});
  await host.deleteScheduledEvent(made.id);
  assert.deepEqual(notes(host), [
    "Pinned message 900000000000000001 in #try (reason: rules)",
    "Made emoji :party:",
    "Made sticker “wave” (👋)",
    "Scheduled event “Game night” on 2030-06-01 18:00 UTC at Room 2",
    "Edited scheduled event “Game night” (active)",
    "Deleted emoji :party:",
    "Deleted sticker “wave”",
    "Deleted scheduled event “Game night”",
  ]);
  assert.deepEqual(await host.listEmojis(null), []);
});

test("a preview refuses what live refuses: no opt-in, an image that isn't one, someone else's event without manageEvents", async () => {
  await assert.rejects(new RecordingDiscordHost(event).pin(TRY, "900000000000000001", {}), refused(/pin needs `pins: true`/));
  await assert.rejects(new RecordingDiscordHost(event).createEmoji({ name: "x1", image: { data: PNG } }), refused(/createEmoji needs `manageExpressions: true`/));
  const host = new RecordingDiscordHost(event, { manifest: { manageExpressions: true, scheduledEvents: true }, labels });
  await assert.rejects(host.createEmoji({ name: "x1", image: { data: new Uint8Array([1, 2, 3]) } }), refused(/an emoji is a PNG, JPEG, GIF or WebP/));
  await assert.rejects(host.editScheduledEvent("620000000000000001", { name: "Mine" }), refused(/takes a scheduled event the bot made .* `manageEvents: true`/));
  const manager = new RecordingDiscordHost(event, { manifest: { manageEvents: true }, labels });
  await manager.deleteScheduledEvent("620000000000000001");
  assert.deepEqual(notes(manager), ["Deleted scheduled event 620000000000000001"]);
});
