import { expect, it } from "vitest";
import { activitySchema, botSchema, checkSchema, logSchema, previewResultSchema, versionSchema } from "./types";

// Payloads shaped as the server's openapi.json describes them.

it("reads a bot: ISO times to ms, unnamed guilds and channels filled in", () => {
  const bot = botSchema.parse({
    id: "b0123", name: "mochi", description: "Rolls dice", avatarEmoji: "🎲", status: "live", releasedVersion: 2,
    bindings: [{ guildId: "900000000000000001", guildName: null, channelId: "910000000000000001", channelName: "general" }],
    updatedAt: "2026-10-07T12:00:00.000Z", draftChanged: true, lastActivityAt: null,
  });
  expect(bot.updatedAt).toBe(Date.parse("2026-10-07T12:00:00.000Z"));
  expect(bot.bindings[0].guildName).toBe("your server");
  expect(bot.draftChanged).toBe(true);
});

it("keeps the manifest's commands it can read and skips the rest", () => {
  const check = checkSchema.parse({ ok: true, problems: [], manifest: { commands: [{ name: "roll", description: "Roll", options: [{ name: "sides", description: "n", type: "integer" }] }, { nope: 1 }], schedules: [] } });
  expect(check.manifest?.commands).toEqual([{ name: "roll", description: "Roll", options: [{ name: "sides", description: "n", type: "integer" }] }]);
});

it("shows preview messages it can't draw as a note instead of failing", () => {
  const result = previewResultSchema.parse({
    outcome: { ok: true, wallMs: 12, logs: [] },
    actions: [{ type: "reply", message: { content: "hi", embeds: [{ title: "t" }] } }, { type: "send", message: { poll: { question: "?" }, components: "weird" } }, { type: "react", emoji: "👋" }],
  });
  expect(result.actions[0].message).toEqual({ content: "hi", embeds: [{ title: "t" }] });
  expect(result.actions[1].message?.content).toMatch(/can't show/);
  expect(result.actions[2].message).toBeUndefined();
});

it("reads versions, events and logs", () => {
  expect(versionSchema.parse({ version: 3, createdAt: "2026-10-07T12:00:00Z", released: true, manifest: { commands: ["roll"], schedules: [] } }).createdAt).toBeTypeOf("number");
  const event = activitySchema.parse({ id: "7", version: 3, kind: "command", ok: false, reason: "code", error: "TypeError: x", wallMs: 20, cpuMs: 3, at: "2026-10-07T12:00:00Z", name: "roll", user: { id: "1", name: "kit" }, channelName: null });
  expect(event.name).toBe("roll");
  expect(logSchema.parse({ id: "1", eventId: "7", level: "debug", message: "m", at: "2026-10-07T12:00:00Z" }).level).toBe("info");
});
