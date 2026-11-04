import { expect, it } from "vitest";
import type { PreviewRun } from "@/api";
import { previewEntries, previewNames } from "./preview-entries";

const words = { command: (name: string) => `/mochi ${name}`, address: "mochi, hi" };
const ok = { ok: true, wallMs: 3, logs: [] };
let seq = 0;
const run = (patch: Partial<PreviewRun>): PreviewRun => ({
  seq: ++seq, rev: seq, at: 1_000 + seq, actor: "person", kind: "run", code: "saved", clientId: null, request: null, outcome: ok, actions: [], costUsd: 0, ...patch,
});

it("shows custom page calls and browser checks without claiming they owed a Discord reply", () => {
  const call = run({ code: "draft", request: { kind: "rpc", method: "increment" } });
  const browser = run({ actor: "builder", code: "draft", request: { kind: "ui" }, outcome: null, actions: null });
  expect(previewEntries([call, browser], [], words)).toMatchObject([
    { author: "system", code: "draft", message: { content: "Custom page method increment finished." } },
    { author: "system", byBuilder: true, code: "draft", pending: true, message: { content: "Custom page test is running…" } },
  ]);
  const failed = run({ request: { kind: "rpc", method: "count" }, outcome: { ok: false, wallMs: 1, logs: [], reason: "request", error: "Preview changed" } });
  expect(previewEntries([failed], [], words)).toMatchObject([{ author: "system", message: { content: "Custom page method count failed: Preview changed" } }]);
});

it("draws each run: what was asked, what the bot answered, and which code ran", () => {
  const roll = run({ costUsd: 0.0132, request: { kind: "command", command: "roll" }, actions: [{ type: "reply", id: "11", message: { content: "🎲 4", components: [{ type: "row", components: [{ type: "button", customId: "again", label: "Roll again" }] }] } }] });
  const said = run({ request: { kind: "message", content: "mochi, hi", messageId: "20", mentionsBot: true }, actions: [{ type: "react", emoji: "👋", messageId: "20" }, { type: "reply", id: "21", message: { content: "hey" } }] });
  const entries = previewEntries([said, roll], [], words);
  expect(entries.map((entry) => [entry.author, entry.message.content, entry.trigger, entry.code, entry.reactions])).toEqual([
    ["bot", "🎲 4", "used /mochi roll", "saved", undefined],
    ["me", "mochi, hi", undefined, "saved", ["👋"]],
    ["bot", "hey", undefined, undefined, undefined],
  ]);
  expect(entries[0].messageId).toBe("11");
  // What its AI cost, once, on its first entry.
  expect(entries.map((entry) => entry.costUsd)).toEqual([0.0132, undefined, undefined]);
});

it("edits and reactions land on the message they name, in any earlier run; a click is labelled from its button", () => {
  const first = run({ request: { kind: "command", command: "roll" }, actions: [{ type: "reply", id: "11", message: { content: "🎲 4", components: [{ type: "row", components: [{ type: "button", customId: "again", label: "Roll again" }] }] } }] });
  const second = run({ request: { kind: "command", command: "help" }, actions: [{ type: "reply", id: "12", message: { content: "help" } }] });
  const clicked = run({
    actor: "builder", code: "draft", request: { kind: "interaction", customId: "again", messageId: "11" },
    actions: [{ type: "edit", channel: "1", messageId: "11", message: { content: "🎲 6" } }, { type: "react", channel: "1", messageId: "12", emoji: "✅" }],
  });
  const entries = previewEntries([first, second, clicked], [], words);
  expect(entries.find((entry) => entry.messageId === "11")?.message.content).toBe("🎲 6");
  expect(entries.find((entry) => entry.messageId === "12")?.message.content).toBe("help");
  expect(entries.find((entry) => entry.messageId === "12")?.reactions).toEqual(["✅"]);
  // The click edited without replying: the channel says so, as the builder's, on its draft.
  expect(entries.at(-1)).toMatchObject({ author: "system", message: { content: "The bot finished without replying." }, byBuilder: true, code: "draft" });
  const failed = run({ actor: "builder", code: "draft", request: { kind: "interaction", customId: "again", messageId: "11" }, outcome: { ok: false, error: "boom", reason: "code", wallMs: 1, logs: [] }, actions: [] });
  expect(previewEntries([first, failed], [], words).at(-1)).toMatchObject({ trigger: "clicked “Roll again”", failedOn: "“Roll again”", byBuilder: true });
});

it("a delete removes the message it names, and says so", () => {
  const posted = run({ request: { kind: "command", command: "post" }, actions: [{ type: "reply", id: "51", message: { content: "post", components: [{ type: "row", components: [{ type: "button", customId: "remove", label: "Remove" }] }] } }] });
  const removed = run({ request: { kind: "interaction", customId: "remove", messageId: "51" }, actions: [{ type: "delete", channel: "1", messageId: "51" }] });
  const entries = previewEntries([posted, removed], [], words);
  expect(entries.find((entry) => entry.messageId === "51")).toBeUndefined();
  expect(entries.at(-1)).toMatchObject({ author: "system", message: { content: "The bot deleted its message." } });
});

it("someone's edit or delete changes the message it names; the bot deleting someone's message says so", () => {
  const said = run({ request: { kind: "message", content: "hello", messageId: "61", mentionsBot: false } });
  const other = run({ request: { kind: "message", content: "spam", messageId: "62", mentionsBot: false } });
  const edited = run({ request: { kind: "messageEdited", content: "hello!", messageId: "61" }, actions: [{ type: "send", id: "63", channel: "1", message: { content: "logged" } }] });
  const purged = run({ request: { kind: "message", content: "!purge", messageId: "64", mentionsBot: true }, actions: [{ type: "delete", channel: "1", messageId: "62" }] });
  const deleted = run({ request: { kind: "messageDeleted", messageId: "61" }, actions: [] });
  const entries = previewEntries([said, other, edited, purged, deleted], [], words);
  expect(entries.find((entry) => entry.messageId === "61")).toBeUndefined();
  expect(entries.find((entry) => entry.messageId === "62")).toBeUndefined();
  expect(entries.find((entry) => entry.messageId === "63")).toMatchObject({ trigger: "edited a message" });
  expect(entries.some((entry) => entry.message.content === "The bot deleted a message.")).toBe(true);
  expect(previewEntries([said, edited], [], words).find((entry) => entry.messageId === "61")?.message.content).toBe("hello!");
});

it("a command's attachment options' files are named in its trigger", () => {
  const sent = run({ request: { kind: "command", command: "upload", attachments: [{ id: "pf_1", name: "cat.png", url: "https://x/cat.png", contentType: "image/png", size: 3 }] }, actions: [{ type: "reply", id: "61", message: { content: "got it" } }] });
  expect(previewEntries([sent], [], words)[0]).toMatchObject({ trigger: "used /mochi upload with cat.png" });
});

it("a form a button opened is named by its button; a role select's pick is a click on its menu", () => {
  const panel = run({ request: { kind: "command", command: "panel" }, actions: [{ type: "reply", id: "71", message: { components: [
    { type: "row", components: [{ type: "button", customId: "apply:1", label: "Apply", modal: "apply" }] },
    { type: "row", components: [{ type: "roleSelect", customId: "roles", placeholder: "Pick roles" }] },
  ] } }] });
  const applied = run({ request: { kind: "interaction", customId: "apply:1", modal: "apply", messageId: "71", fields: { why: "fun" }, checked: { rules: true } }, actions: [{ type: "reply", id: "72", message: { content: "thanks" } }] });
  const picked = run({ request: { kind: "interaction", customId: "roles", messageId: "71", values: ["100000000000000011"] }, actions: [{ type: "reply", id: "73", message: { content: "ok" } }] });
  const entries = previewEntries([panel, applied, picked], [], words);
  expect(entries.find((entry) => entry.messageId === "72")).toMatchObject({ trigger: "filled in “Apply”'s form" });
  expect(entries.find((entry) => entry.messageId === "73")).toMatchObject({ trigger: "clicked “Pick roles”" });
});

it("says why a message got no reply, shows runs still going as thinking, and resets", () => {
  const unaddressed = run({ request: { kind: "message", content: "hi", messageId: "30", mentionsBot: false } });
  const running = run({ actor: "builder", code: "draft", request: { kind: "command", command: "roll" }, outcome: null, actions: null });
  const reset = run({ kind: "reset", actor: "builder", code: null, request: null, outcome: null, actions: null });
  const entries = previewEntries([unaddressed, running, reset], [], words);
  expect(entries.map((entry) => [entry.author, entry.message.content ?? null, entry.pending ?? false])).toEqual([
    ["me", "hi", false],
    ["system", "No reply. This message didn't address the bot (like “mochi, hi”); in its channels on Discord it still gets it.", false],
    ["bot", null, true],
    ["system", "camel-builder reset the test data. The bot starts fresh.", false],
  ]);
  expect(entries[2]).toMatchObject({ trigger: "used /mochi roll", byBuilder: true });
});

it("shows the page's own runs at once, until the server has them", () => {
  const local = { clientId: "c1", at: 5, request: { kind: "message" as const, content: "mochi, hi" } };
  expect(previewEntries([], [local], words).map((entry) => [entry.author, entry.pending ?? false])).toEqual([["me", false], ["bot", true]]);
  const arrived = run({ clientId: "c1", request: { kind: "message", content: "mochi, hi", messageId: "40", mentionsBot: true }, outcome: null, actions: null });
  expect(previewEntries([arrived], [local], words).map((entry) => entry.id)).toEqual([`${arrived.seq}-me`, `${arrived.seq}-wait`]);
});

it("an agent's answer shows as it streams, under its name, then with what the agent handler did; its tool calls as lines", () => {
  const asked = run({ request: { kind: "message", content: "mochi, help", messageId: "50", mentionsBot: true }, actions: [{ type: "agent", agent: "support" }] });
  const streaming = run({ request: { kind: "agent", agent: "support", key: "1" }, outcome: null, actions: [{ type: "reply", id: "51", message: { content: "Let me look" } }] });
  const tool = run({ request: { kind: "tool", tool: "lookup_order", agent: "support", key: "1" } });
  const entries = previewEntries([asked, streaming, tool], [], words);
  expect(entries.slice(1).map((entry) => [entry.author, entry.message.content, entry.trigger, entry.streaming ?? false, entry.byBot ?? false])).toEqual([
    ["bot", "Let me look", "The support agent's answer", true, true],
    ["system", "The support agent used the tool lookup_order", undefined, false, false],
  ]);
  // Not yet written: the agent working.
  expect(previewEntries([run({ request: { kind: "agent", agent: "support", key: "1" }, outcome: null, actions: null })], [], words)[0]).toMatchObject({ pending: true, trigger: "The support agent's answer" });
  // Done: what streamed and what the handler sent, no longer streaming.
  const done = { ...streaming, outcome: ok, actions: [{ type: "reply" as const, id: "51", message: { content: "Found it." } }, { type: "send" as const, id: "52", channel: "1", message: { content: "turn done" } }] };
  expect(previewEntries([done], [], words).map((entry) => [entry.message.content, entry.streaming ?? false])).toEqual([["Found it.", false], ["turn done", false]]);
});

it("a timer run by hand says who ran it; an alarm that ran by itself, no one", () => {
  const byHand = run({ request: { kind: "schedule", schedule: "daily" }, actions: [{ type: "send", id: "60", channel: "1", message: { content: "good morning" } }] });
  const alarm = run({ actor: "builder", code: "draft", request: { kind: "schedule", schedule: "remind", once: true, auto: true } });
  const entries = previewEntries([byHand, alarm], [], words);
  expect(entries.map((entry) => [entry.author, entry.message.content, entry.trigger, entry.byBot ?? false])).toEqual([
    ["bot", "good morning", "ran the ⏰ timer “Daily”", false],
    ["system", "The timer “Remind” ran without posting anything.", undefined, true],
  ]);
});

it("someone else, elsewhere, a reply to the bot, a form, and a message the bot got blank", () => {
  const answer = run({ request: { kind: "command", command: "roll" }, actions: [{ type: "reply", id: "70", message: { content: "**4**" } }] });
  const reply = run({ request: { kind: "message", content: "thanks", messageId: "71", mentionsBot: true, replyTo: "70", as: "Alex", channel: "general" } });
  const blank = run({ request: { kind: "message", content: "hi", messageId: "72", mentionsBot: false, blank: true } });
  const form = run({ request: { kind: "interaction", customId: "feedback", fields: { what: "nice" }, as: "Sam" }, actions: [{ type: "reply", id: "73", message: { content: "thanks" } }] });
  const entries = previewEntries([answer, reply, blank, form], [], words);
  expect(entries[1]).toMatchObject({ as: "Alex", channel: "general", replyTo: { id: "70", author: "bot", text: "4" } });
  expect(entries.find((entry) => entry.messageId === "72")).toMatchObject({ blank: true });
  expect(entries.at(-1)).toMatchObject({ trigger: "filled in /mochi feedback's form as Sam" });
});

it("a thread or channel the bot made shows as a note in the channel (a preview makes none), and isn't a missing reply", () => {
  const opened = run({
    request: { kind: "command", command: "ticket" },
    actions: [{ type: "discord", id: "30", channel: "1", note: "Made a private thread “ticket-1” in #try for Ana (a preview changes nothing in Discord)" }, { type: "reply", id: "31", message: { content: "Opened your ticket" } }],
  });
  const closed = run({ request: { kind: "command", command: "close" }, actions: [{ type: "discord", channel: "30", note: "thread “ticket-1”: archived it (a preview changes nothing in Discord)" }] });
  const entries = previewEntries([opened, closed], [], words);
  expect(entries.map((entry) => [entry.author, entry.message.content])).toEqual([
    ["system", "Made a private thread “ticket-1” in #try for Ana (a preview changes nothing in Discord)"],
    ["bot", "Opened your ticket"],
    ["system", "thread “ticket-1”: archived it (a preview changes nothing in Discord)"],
  ]);
});

it("a reaction and a member joining say what happened, and what the bot did about it", () => {
  const reacted = run({ request: { kind: "reaction", emoji: "✅", action: "add", messageId: "70" }, actions: [{ type: "discord", note: "Gave role Verified to Ana (a preview changes nothing in Discord)" }] });
  const joined = run({ request: { kind: "member", action: "join", as: "Alex" }, actions: [{ type: "send", id: "71", channel: "1", message: { content: "welcome Alex" } }] });
  const left = run({ request: { kind: "member", action: "leave" }, outcome: { ok: false, wallMs: 1, logs: [], error: "boom" } });
  const entries = previewEntries([reacted, joined, left], [], words);
  expect(entries.map((entry) => [entry.author, entry.message.content, entry.trigger, entry.failedOn])).toEqual([
    ["system", "Gave role Verified to Ana (a preview changes nothing in Discord)", undefined, undefined],
    ["bot", "welcome Alex", "joined the server as Alex", undefined],
    ["bot", undefined, "left the server", "someone leaving"],
  ]);
});

it("every message the bot sends shows, labelled with where it goes on Discord: a tool's, a schedule's, a thread's", () => {
  const image = { name: "art.png", contentType: "image/png", size: 4, url: "https://files.example/art.png" };
  // An agent's tool posts a drawing to another channel: shown under the tool's line, not just the line.
  const drawn = run({
    request: { kind: "tool", tool: "draw", agent: "artist" },
    actions: [{ type: "send", id: "81", channel: "200000000000000077", message: { content: "Here it is", files: [image] }, warning: "the live bot isn't added to channel 200000000000000077" }],
  });
  const daily = run({ request: { kind: "schedule", schedule: "daily" }, actions: [{ type: "send", id: "82", channel: "100000000000000002", message: { embeds: [{ title: "Daily" }] } }] });
  const here = run({ request: { kind: "command", command: "ping" }, actions: [{ type: "send", id: "83", channel: "100000000000000001", message: { content: "pong" } }] });
  // A ticket: a thread made, a panel sent into it; its button's reply goes there too.
  const ticket = run({
    request: { kind: "command", command: "ticket" },
    actions: [
      { type: "discord", id: "90", channel: "100000000000000001", name: "thread “Ticket 1”", note: "Made a public thread “Ticket 1” in #try (a preview changes nothing in Discord)" },
      { type: "send", id: "91", channel: "90", message: { content: "Staff will be with you", components: [{ type: "row", components: [{ type: "button", customId: "close", label: "Close" }] }] } },
      { type: "reply", id: "92", message: { content: "Opened your ticket", ephemeral: true } },
    ],
  });
  const closed = run({ request: { kind: "interaction", customId: "close", messageId: "91" }, actions: [{ type: "reply", id: "93", channel: "90", message: { content: "Closing" } }] });
  const entries = previewEntries([drawn, daily, here, ticket, closed], [], words);
  expect(entries.find((entry) => entry.messageId === "81")).toMatchObject({ author: "bot", byBot: true, to: "channel 200000000000000077", warning: expect.stringMatching(/isn't added/), message: { files: [image] } });
  expect(entries.find((entry) => entry.messageId === "82")).toMatchObject({ to: "#general", trigger: "ran the ⏰ timer “Daily”" });
  expect(entries.find((entry) => entry.messageId === "83")?.to).toBeUndefined();
  expect(entries.find((entry) => entry.messageId === "91")).toMatchObject({ to: "thread “Ticket 1”", trigger: "used /mochi ticket" });
  expect(entries.find((entry) => entry.messageId === "92")?.to).toBeUndefined();
  expect(entries.find((entry) => entry.messageId === "93")).toMatchObject({ to: "thread “Ticket 1”", trigger: "clicked “Close”" });
});

it("what a failed run sent before it failed shows, then the error", () => {
  const failed = run({
    request: { kind: "command", command: "art" }, outcome: { ok: false, error: "boom", reason: "code", wallMs: 1, logs: [] },
    actions: [{ type: "send", id: "95", channel: "100000000000000001", message: { content: "drawing…", files: [{ name: "a.png", contentType: "image/png", size: 1 }] } }],
  });
  const entries = previewEntries([failed], [], words);
  expect(entries.map((entry) => [entry.messageId, entry.trigger, entry.outcome?.ok])).toEqual([["95", "used /mochi art", undefined], [undefined, undefined, false]]);
});

it("a message that didn't address the bot and got no reply never says the bot missed it, even when it ran (#222)", () => {
  const heard = run({ costUsd: 0.0001, request: { kind: "message", content: "thanks, that worked!", messageId: "31", mentionsBot: false }, outcome: { ok: true, wallMs: 3, logs: [{ level: "info", message: "chatter", at: 1 }] } });
  const note = previewEntries([heard], [], words).find((entry) => entry.author === "system");
  expect(note?.message.content).toMatch(/didn't address the bot/);
  expect(note?.message.content).not.toMatch(/only notices/);
});

it("a reaction tried here shows on the message it names, and a remove takes it off (#224); a refusal is the run's outcome (#223)", () => {
  const said = run({ request: { kind: "command", command: "roll" }, actions: [{ type: "reply", id: "80", message: { content: "🎲 4" } }] });
  const added = run({ request: { kind: "reaction", emoji: "👍", action: "add", messageId: "80" } });
  const again = run({ request: { kind: "reaction", emoji: "🎉", action: "add", messageId: "80", as: "Alex" } });
  expect(previewEntries([said, added, again], [], words).find((entry) => entry.messageId === "80")?.theirs).toEqual(["👍", "🎉"]);
  const removed = run({ request: { kind: "reaction", emoji: "👍", action: "remove", messageId: "80" } });
  expect(previewEntries([said, added, again, removed], [], words).find((entry) => entry.messageId === "80")?.theirs).toEqual(["🎉"]);
  const refused = run({ request: { kind: "command", command: "reset", as: "Alex" }, outcome: { ok: false, reason: "refused", error: "Discord refuses /reset for Alex: it needs Manage Server", wallMs: 0, logs: [] } });
  expect(previewEntries([refused], [], words).at(-1)).toMatchObject({ author: "bot", outcome: { reason: "refused" }, trigger: "used /mochi reset as Alex" });
});

it("names what mentions point at: the test server's people, channels and roles, and what the bot made (#239)", () => {
  const made = run({ request: { kind: "command", command: "setup" }, actions: [
    { type: "discord", id: "500000000000000001", name: "@Verified", note: "Made role Verified" },
    { type: "discord", id: "500000000000000002", name: "#tickets", note: "Made a public channel #tickets" },
  ] });
  const names = previewNames([made], { id: "300000000000000001", name: "Ana" });
  expect(Object.fromEntries(names)).toMatchObject({
    "300000000000000001": "Ana", "200000000000000101": "Alex", "200000000000000102": "Sam", "100000000000000001": "#try", "100000000000000011": "@Moderator",
    "500000000000000001": "@Verified", "500000000000000002": "#tickets",
  });
});


it("labels a feed's latest fake item in the test channel", () => {
  const preview = run({ request: { kind: "feed", feed: "https://example.com/feed" }, actions: [{ type: "send", id: "feed1", channel: "1", message: { content: "A new upload" } }] });
  expect(previewEntries([preview], [], words)[0]).toMatchObject({ trigger: "tested the latest feed item (https://example.com/feed)", message: { content: "A new upload" } });
});
