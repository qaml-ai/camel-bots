import { describe, expect, it } from "vitest";
import type { BotHistoryChange, HistoryPerson } from "@/api/types";
import { byDay, changeWords, dayLabel, fill, historyEntries, viaText, type Part } from "./bot-history";

const sam: HistoryPerson = { name: "Sam", username: "sam_rolls", avatarUrl: null, you: false, role: "editor" };
const rowan: HistoryPerson = { name: "Rowan", username: "rowan", avatarUrl: null, you: true, role: "owner" };
let ids = 100;
const change = (kind: string, detail: Record<string, unknown> = {}, patch: Partial<BotHistoryChange> = {}): BotHistoryChange => ({
  id: String(ids--), at: "2026-11-09T15:00:00.000Z", by: sam, via: "web", kind, detail, ...patch,
});
/** A sentence as it reads, values in [brackets], the person in *stars*. */
const read = (parts: Part[]) => parts.map((part) => (typeof part === "string" ? part : part.person ? `*${part.text}*` : part.mention ? `<${part.text}>` : `[${part.text}]`)).join("");
const words = (kind: string, detail: Record<string, unknown> = {}, patch: Partial<BotHistoryChange> = {}) => read(changeWords(change(kind, detail, patch)).parts);

describe("a change in words", () => {
  it("names the person, never 'You', and puts old and new values in the sentence", () => {
    expect(words("renamed", { name: { from: "screener", to: "raided" } })).toBe("*Sam* renamed it from [screener] to [raided]");
    expect(words("renamed", { name: { from: "a", to: "b" } }, { by: rowan })).toBe("*Rowan* renamed it from [a] to [b]");
    expect(words("picture", { emoji: { from: "🎲", to: "🔎" } })).toBe("*Sam* changed its picture from [🎲] to [🔎]");
    expect(words("picture", { uploaded: "added" })).toBe("*Sam* uploaded a new picture");
    expect(words("picture", { color: { from: "#111111", to: "#222222" } })).toBe("*Sam* changed its picture's color");
    expect(words("voice", { voice: { from: "rachel", to: "roger" } })).toBe("*Sam* changed its voice from [Rachel] to [Roger]");
    expect(words("voice", { voice: { from: null, to: "aria" } })).toBe("*Sam* set its voice to [Aria]");
  });
  it("names the card picture and who saved, replaced or removed it", () => {
    expect(words("image_asset_saved", { name: "badge" })).toBe("*Sam* saved the card picture [badge]");
    expect(words("image_asset_saved", { name: "badge", replaced: true })).toBe("*Sam* replaced the card picture [badge]");
    expect(words("image_asset_removed", { name: "badge" })).toBe("*Sam* removed the card picture [badge]");
    expect(words("image_asset_removed", { name: "badge", team: true })).toBe("The camelBots team removed the card picture [badge]");
    expect(changeWords(change("image_asset_saved", { name: "badge" })).parts.at(-1)).toEqual({ text: "badge", strong: true, code: true });
    expect(words("image_asset_saved", { replaced: true })).toBe("*Sam* changed it");
    expect(words("image_asset_removed", { team: true })).toBe("*Sam* changed it");
  });
  it("says where, with a fallback for a server or channel whose name isn't known", () => {
    expect(words("channel_added", { server: "Dice Goblins", channel: "dice-tower" })).toBe("*Sam* added it to <#dice-tower> in [Dice Goblins]");
    expect(words("channel_added", { server: null, channel: null })).toBe("*Sam* added it to a channel in a server");
    expect(words("channel_added", { server: "Dice Goblins", channels: 3 })).toBe("*Sam* added it to 3 channels in [Dice Goblins]");
    expect(words("channel_removed", { server: "Dice Goblins", channel: "general", leftServer: true })).toBe("*Sam* removed it from <#general> and from [Dice Goblins]");
    expect(words("channel_removed", { server: "Dice Goblins", all: true })).toBe("*Sam* removed it from [Dice Goblins]");
  });
  it("puts settings' and fields' names on the line under it", () => {
    const settings = changeWords(change("settings", { server: "Kai's Hangout", fields: ["Welcome message", "Roll channel"] }));
    expect([read(settings.parts), settings.note]).toEqual(["*Sam* changed its settings in [Kai's Hangout]", "Welcome message, Roll channel"]);
    expect(read(changeWords(change("settings", { fields: ["Prefix"] })).parts)).toBe("*Sam* changed its settings");
    expect(read(changeWords(change("settings", { server: "Kai's Hangout", fields: ["Prefix"], manager: true })).parts)).toBe("*Sam* changed its settings in [Kai's Hangout], a server they manage");
    const look = changeWords(change("look", { fields: ["displayName", "bio", "avatar"], displayName: { from: "Mochi", to: "free nitro" } }));
    expect([read(look.parts), look.note]).toEqual(["*Sam* changed its display name from [Mochi] to [free nitro]", "Also changed: About me, Picture"]);
    const looks = changeWords(change("look", { fields: ["bio", "banner"] }));
    expect([read(looks.parts), looks.note]).toEqual(["*Sam* changed its look in Discord", "About me, Banner"]);
  });
  it("says editors, links, versions and an automatic update", () => {
    expect(words("editor_removed", { editor: { ...sam, role: null } }, { by: rowan })).toBe("*Rowan* removed [Sam] as an editor");
    expect(words("invite_made", { username: "sam_rolls" })).toBe("*Sam* made an editor link for <@sam_rolls>");
    expect(words("invite_cancelled")).toBe("*Sam* canceled an editor link");
    expect(words("released", { version: 3, templateUpdate: true }, { by: null })).toBe("*Camel* published a safety fix as version [3]");
    expect(words("released", { version: 4, templateUpdate: true })).toBe("*Sam* published a fix from Camel as version [4]");
    expect(words("released", { version: 2, label: "Roll again" })).toBe("*Sam* published version [2], “[Roll again]”");
    expect(words("rolled_back", { version: 12, copyOf: 10 })).toBe("*Sam* went back to version [10]");
    expect(words("secret_set", {})).toBe("*Sam* saved a secret");
    expect(words("something_new")).toBe("*Sam* changed it");
  });
  it("says its page's changes: a new address, and its Terms and Privacy Policy edited or ready-made again, never their words", () => {
    expect(words("public_link_code", {}, { by: rowan })).toBe("*Rowan* replaced its link anyone can post");
    // Camel gave an own app's page a fresh address (the old one was a Camel's-app link turned off).
    expect(words("public_link_code", {}, { by: null, via: null })).toBe("*Camel* gave its page a new address");
    expect(words("public_text", { kind: "terms", chars: 1200 }, { by: rowan })).toBe("*Rowan* edited its Terms of Service");
    expect(words("public_text", { kind: "privacy", chars: 80 }, { by: rowan })).toBe("*Rowan* edited its Privacy Policy");
    expect(words("public_text", { kind: "terms", reset: true }, { by: rowan })).toBe("*Rowan* went back to the ready-made Terms of Service");
    expect(words("public_text", { kind: "privacy", reset: true }, { by: rowan })).toBe("*Rowan* went back to the ready-made Privacy Policy");
    expect(words("public_text", {}, { by: rowan })).toBe("*Rowan* edited its Terms of Service or Privacy Policy");
  });
  it("says a transfer of its ownership from the giver's side: sent, canceled, declined and accepted", () => {
    expect(words("transfer_sent", { editor: sam }, { by: rowan })).toBe("*Rowan* sent a transfer to [Sam]");
    expect(words("transfer_sent", {}, { by: rowan })).toBe("*Rowan* sent a transfer");
    expect(words("transfer_cancelled", { editor: sam }, { by: rowan })).toBe("*Rowan* canceled the transfer to [Sam]");
    expect(words("transfer_cancelled", {}, { by: rowan })).toBe("*Rowan* canceled a transfer");
    expect(words("transfer_declined", { editor: rowan })).toBe("*Sam* declined the transfer from [Rowan]");
    expect(words("transfer_declined", {})).toBe("*Sam* declined a transfer");
    expect(words("owner_changed", { editor: rowan })).toBe("*Sam* became the owner (from [Rowan])");
    expect(words("owner_changed", {})).toBe("*Sam* became the owner");
  });
  it("a person without a display name by their @username", () => {
    expect(words("paused", {}, { by: { ...sam, name: null } })).toBe("*@sam_rolls* paused it");
  });
  it("says the camelBots team banned it or lifted the ban, naming nobody and never the reason", () => {
    const team = { by: null, via: null };
    expect(words("banned", { byTeam: true }, team)).toBe("Banned by the camelBots team");
    expect(words("unbanned", { byTeam: true }, team)).toBe("The camelBots team lifted its ban");
    expect(words("banned", { byTeam: true, reason: "spam" }, team)).not.toContain("spam");
    expect(changeWords(change("banned", { byTeam: true, reason: "spam" }, team)).note).toBeNull();
  });
  it("says the camelBots team published a version to fix its database, naming nobody and never the reason", () => {
    const team = { by: null, via: null };
    expect(words("migrations_restored", { version: 7, byTeam: true }, team)).toBe("The camelBots team published version [7] to fix its database");
    expect(words("migrations_restored", { byTeam: true }, team)).toBe("The camelBots team published version [?] to fix its database");
    expect(words("migrations_restored", { version: 7, byTeam: true, reason: "dropped steps" }, team)).not.toContain("dropped steps");
    expect(changeWords(change("migrations_restored", { version: 7, byTeam: true }, team)).note).toBeNull();
    expect(words("sources_repaired", { version: 8, byTeam: true }, team)).toBe("The camelBots team published version [8] with a maintenance fix");
    expect(words("sources_repaired", { version: 8, byTeam: true, reason: "svg migration" }, team)).not.toContain("svg migration");
  });
});

describe("rows and days", () => {
  it("one row for code changes one person made one after another, the same way", () => {
    const rows = historyEntries([
      change("code_saved"), change("code_saved"), change("code_saved"),
      change("code_saved", {}, { by: rowan }),
      change("code_saved", {}, { via: "camel-builder" }),
      change("released", { version: 4 }),
      change("code_saved"),
    ]);
    expect(rows.map((row) => [read(row.parts), row.count])).toEqual([
      ["*Sam* changed its code 3 times", 3],
      ["*Rowan* changed its code", 1],
      ["*Sam* changed its code", 1],
      ["*Sam* published version [4]", 1],
      ["*Sam* changed its code", 1],
    ]);
  });
  it("days as Discord's dividers say them", () => {
    const now = Date.parse("2026-11-09T18:00:00");
    expect(dayLabel(new Date("2026-11-09T09:00:00").toISOString(), now)).toBe("Today");
    expect(dayLabel(new Date("2026-11-08T23:00:00").toISOString(), now)).toBe("Yesterday");
    expect(dayLabel(new Date("2026-11-03T12:00:00").toISOString(), now)).toBe("November 3, 2026");
    const days = byDay(historyEntries([
      change("paused", {}, { at: new Date("2026-11-09T09:00:00").toISOString() }),
      change("resumed", {}, { at: new Date("2026-11-08T09:00:00").toISOString() }),
      change("renamed", {}, { at: new Date("2026-11-08T08:00:00").toISOString() }),
    ]), now);
    expect(days.map((day) => [day.label, day.entries.length])).toEqual([["Today", 1], ["Yesterday", 2]]);
  });
  it("how each was made", () => {
    expect([viaText("web"), viaText("camel-builder"), viaText("manager"), viaText("discord"), viaText("mcp"), viaText(null, sam), viaText(null)])
      .toEqual(["on the website", "with camel-builder", "with camel-builder", "in Discord", "with an AI app", null, "automatically"]);
    // The camelBots team's ban isn't automatic: its sentence says who.
    expect(viaText(null, null, true)).toBeNull();
  });
  it("fills placeholders it has and leaves the text between them", () => {
    expect(fill("{who} met {other} at {place}", { who: { text: "A", person: true }, other: { text: "B" } })).toEqual([{ text: "A", strong: true, person: true }, " met ", { text: "B", strong: true }, " at {place}"]);
  });
});
