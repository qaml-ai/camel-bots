import { test } from "node:test";
import assert from "node:assert/strict";
import type { OutgoingMessage } from "../src/types.ts";
import { ValidationError, namespaceCustomId, parseCustomId, parseEmoji, toDiscordMessage } from "../src/discord/validate.ts";

const ctx = { bot: "mochi1", allowEphemeral: false };
const ok = (m: OutgoingMessage | string, c = ctx) => toDiscordMessage(m, c);
const bad = (m: unknown, pattern: RegExp, c = ctx) => assert.throws(() => toDiscordMessage(m as OutgoingMessage, c), (e: unknown) => e instanceof ValidationError && pattern.test(e.message));
const row = (...components: unknown[]) => ({ type: "row", components });
const button = (customId: string, extra: object = {}) => ({ type: "button", label: "Go", customId, ...extra });

test("a string becomes content; mentions never reach roles or @everyone", () => {
  assert.deepEqual(ok("hi"), { content: "hi", allowed_mentions: { parse: ["users"], replied_user: true } });
});

test("content length: 2000 is fine, 2001 is not; an empty message is refused", () => {
  ok("x".repeat(2000));
  bad("x".repeat(2001), /2001 characters; the limit is 2000/);
  bad({}, /needs content, embeds, components or files/);
  bad({ content: "" }, /needs content/);
  bad(42, /must be an object/);
});

test("embed limits: count, per-field sizes, the 6000 total, colors and https urls", () => {
  ok({ embeds: Array.from({ length: 10 }, () => ({ title: "t" })) });
  bad({ embeds: Array.from({ length: 11 }, () => ({ title: "t" })) }, /embeds has 11 items/);
  bad({ embeds: [{ title: "x".repeat(257) }] }, /title is 257/);
  bad({ embeds: [{ description: "x".repeat(4097) }] }, /description is 4097/);
  bad({ embeds: [{ fields: Array.from({ length: 26 }, () => ({ name: "n", value: "v" })) }] }, /fields has 26/);
  bad({ embeds: [{ fields: [{ name: "n", value: "x".repeat(1025) }] }] }, /value is 1025/);
  ok({ embeds: [{ description: "x".repeat(4096) }, { description: "x".repeat(1904) }] });
  bad({ embeds: [{ description: "x".repeat(4096) }, { description: "x".repeat(1905) }] }, /6001 characters in all/);
  bad({ embeds: [{ title: "t", color: 0x1000000 }] }, /color/);
  bad({ embeds: [{ title: "t", color: 1.5 }] }, /color/);
  bad({ embeds: [{ title: "t", url: "http://example.com" }] }, /https/);
  bad({ embeds: [{ image: { url: "javascript:alert(1)" } }] }, /https/);
  bad({ embeds: [{}] }, /is empty/);
  const built = ok({ embeds: [{ title: "t", image: { url: "https://x.test/a.png" }, footer: { text: "f" }, extra: "dropped" } as never] });
  assert.deepEqual(built.embeds, [{ title: "t", image: { url: "https://x.test/a.png" }, footer: { text: "f" } }]);
});

test("buttons: custom ids are namespaced; link buttons are https and have no custom id", () => {
  const built = ok({ components: [row(button("inc"), { type: "button", label: "Docs", url: "https://docs.test" })] } as OutgoingMessage);
  assert.deepEqual(built.components, [
    {
      type: 1,
      components: [
        { type: 2, style: 1, label: "Go", custom_id: "b:mochi1:inc" },
        { type: 2, style: 5, label: "Docs", url: "https://docs.test" },
      ],
    },
  ]);
  bad({ components: [row({ type: "button", label: "x", url: "http://docs.test" })] }, /https/);
  bad({ components: [row({ type: "button", label: "x", style: "link", url: "https://d.test", customId: "a" })] }, /link button has a url, not a customId/);
  bad({ components: [row({ type: "button", label: "x", style: "primary", url: "https://d.test" })] }, /only link buttons/);
  bad({ components: [row({ type: "button", label: "x".repeat(81), customId: "a" })] }, /label is 81/);
  bad({ components: [row({ type: "button", label: "x", customId: "a", style: "fancy" })] }, /style/);
});

test("component layout: 5 rows of 5 buttons, a select alone, unique custom ids", () => {
  const five = (r: number) => row(...Array.from({ length: 5 }, (_, i) => button(`b${r}-${i}`)));
  ok({ components: Array.from({ length: 5 }, (_, r) => five(r)) } as OutgoingMessage);
  bad({ components: Array.from({ length: 6 }, (_, r) => five(r)) }, /components has 6/);
  bad({ components: [row(...Array.from({ length: 6 }, (_, i) => button(`b${i}`)))] }, /has 6 items/);
  bad({ components: [row(button("a"), button("a"))] }, /used twice/);
  bad({ components: [row()] }, /is empty/);
  bad({ components: [{ type: "grid", components: [button("a")] }] }, /must be "row"/);
  const select = { type: "select", customId: "pick", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }] };
  bad({ components: [row(select, button("x"))] }, /alone in its row/);
  const built = ok({ components: [row({ ...select, max: 2, placeholder: "Pick" })] } as OutgoingMessage);
  assert.deepEqual(built.components![0], {
    type: 1,
    components: [{ type: 3, custom_id: "b:mochi1:pick", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], placeholder: "Pick", min_values: 1, max_values: 2 }],
  });
});

test("selects: option counts, value uniqueness, min/max", () => {
  const opts = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `L${i}`, value: `v${i}` }));
  ok({ components: [row({ type: "select", customId: "s", options: opts(25) })] } as OutgoingMessage);
  bad({ components: [row({ type: "select", customId: "s", options: opts(26) })] }, /options has 26/);
  bad({ components: [row({ type: "select", customId: "s", options: [] })] }, /must not be empty/);
  bad({ components: [row({ type: "select", customId: "s", options: [{ label: "a", value: "x" }, { label: "b", value: "x" }] })] }, /used twice/);
  bad({ components: [row({ type: "select", customId: "s", options: opts(2), max: 3 })] }, /max/);
  bad({ components: [row({ type: "select", customId: "s", options: opts(3), min: 3, max: 2 })] }, /max/);
  bad({ components: [row({ type: "select", customId: "s", options: [{ label: "a", value: "x".repeat(101) }] })] }, /value is 101/);
});

test("custom ids: the namespace counts toward Discord's 100 characters", () => {
  const room = 100 - "b:mochi1:".length;
  assert.equal(namespaceCustomId("mochi1", "x".repeat(room)).length, 100);
  assert.throws(() => namespaceCustomId("mochi1", "x".repeat(room + 1)), /at most 91 characters/);
  assert.throws(() => namespaceCustomId("bad:bot", "x"), /invalid bot id/);
  assert.throws(() => namespaceCustomId("mochi1", ""), /non-empty/);
});

test("custom ids round-trip, and a bot can't put itself in another bot's namespace", () => {
  assert.deepEqual(parseCustomId(namespaceCustomId("mochi1", "inc")), { bot: "mochi1", id: "inc" });
  // A bot that tries to claim rex's namespace only nests it inside its own.
  const spoof = namespaceCustomId("mochi1", "b:rex:inc");
  assert.deepEqual(parseCustomId(spoof), { bot: "mochi1", id: "b:rex:inc" });
  assert.equal(parseCustomId("inc"), null);
  assert.equal(parseCustomId("b::inc"), null);
  assert.equal(parseCustomId("b:mochi1:"), null);
});

test("ephemeral only where allowed", () => {
  bad({ content: "x", ephemeral: true }, /only for replies/);
  assert.equal(toDiscordMessage({ content: "x", ephemeral: true }, { bot: "mochi1", allowEphemeral: true }).flags, 64);
  assert.equal(toDiscordMessage({ content: "x", ephemeral: false }, { bot: "mochi1", allowEphemeral: true }).flags, undefined);
});

test("emoji: unicode or custom", () => {
  assert.deepEqual(parseEmoji("👍"), { name: "👍" });
  assert.deepEqual(parseEmoji("<:party:123456789012345678>"), { name: "party", id: "123456789012345678" });
  assert.deepEqual(parseEmoji("<a:dance:123456789012345678>"), { name: "dance", id: "123456789012345678", animated: true });
  assert.deepEqual(parseEmoji("party:123456789012345678"), { name: "party", id: "123456789012345678" });
  assert.throws(() => parseEmoji("not an emoji"));
  assert.throws(() => parseEmoji(""));
  assert.throws(() => parseEmoji(".."));
  assert.throws(() => parseEmoji("1"));
  assert.deepEqual(parseEmoji("1️⃣"), { name: "1️⃣" });
  assert.deepEqual(parseEmoji("🇺🇸"), { name: "🇺🇸" });
  assert.deepEqual(parseEmoji("👩🏽‍💻"), { name: "👩🏽‍💻" });
});
