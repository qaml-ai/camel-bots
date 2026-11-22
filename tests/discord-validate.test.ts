import { test } from "node:test";
import assert from "node:assert/strict";
import type { OutgoingMessage } from "../src/types.ts";
import { ValidationError, activityButtonCustomId, dmButtonCustomId, editBody, formChoices, formCustomId, withChoices, isLayout, namespaceCustomId, parseActivityButtonCustomId, parseCustomId, parseDmButtonCustomId, parseEmoji, parseFormCustomId, splitContent, toDiscordMessage } from "../src/discord/validate.ts";

const ctx = { bot: "mochi1", allowEphemeral: false };
const ok = (m: OutgoingMessage | string, c = ctx) => toDiscordMessage(m, c);
const bad = (m: unknown, pattern: RegExp, c = ctx) => assert.throws(() => toDiscordMessage(m as OutgoingMessage, c), (e: unknown) => e instanceof ValidationError && pattern.test(e.message));
const row = (...components: unknown[]) => ({ type: "row", components });
/** A message the types don't describe (a test of what the host refuses or builds anyway). */
const loose = (m: unknown, c: Parameters<typeof toDiscordMessage>[1] = ctx) => toDiscordMessage(m as OutgoingMessage, c);
const button = (customId: string, extra: object = {}) => ({ type: "button", label: "Go", customId, ...extra });

test("layout edits can reference retained attachments; sends and replacements need uploaded files", () => {
  for (const layout of [
    [{ type: "gallery", items: [{ url: "attachment://cat.png" }] }],
    [{ type: "section", text: "Cat", accessory: { type: "thumbnail", url: "attachment://cat.png" } }],
    [{ type: "file", url: "attachment://notes.txt" }],
  ]) {
    const message = { layout } as OutgoingMessage;
    assert.equal(toDiscordMessage(message, { ...ctx, edit: true }).attachments, undefined);
    bad(message, /names no file/);
    assert.throws(() => toDiscordMessage({ ...message, files: [] }, { ...ctx, edit: true }), /names no file/);
  }
  assert.throws(() => toDiscordMessage({ layout: [{ type: "file", url: "attachment://" }] }, { ...ctx, edit: true }), /names no file/);
});

test("a string becomes content; mentions never reach roles or @everyone", () => {
  assert.deepEqual(ok("hi"), { content: "hi", allowed_mentions: { parse: ["users"], replied_user: true } });
});

test("pingRoles allows only the named roles, drops duplicates and leaves default mentions alone", () => {
  const role = "400000000000000001", other = "400000000000000002";
  const roles = [role, other, role];
  const message = { content: `<@&${role}> <@&${other}> @everyone @here`, pingRoles: roles };
  const expected = { parse: ["users"], replied_user: true, roles: [role, other] };
  assert.deepEqual(ok(message).allowed_mentions, expected);
  assert.deepEqual(ok({ layout: [{ type: "text", content: message.content }], pingRoles: roles }).allowed_mentions, expected);
  assert.deepEqual(toDiscordMessage(message, { ...ctx, edit: true }).allowed_mentions, expected);
  assert.deepEqual(roles, [role, other, role], "building does not change the input");
  assert.deepEqual(ok({ content: "quiet", pingRoles: [] }).allowed_mentions, { ...expected, roles: [] });
  assert.deepEqual(ok("still quiet").allowed_mentions, { parse: ["users"], replied_user: true });
});

test("pingRoles validates the array, every snowflake and the ten-item limit", () => {
  for (const pingRoles of [null, "400000000000000001", {}, 42]) bad({ content: "x", pingRoles }, /pingRoles must be an array/);
  for (const role of [null, undefined, 400000000000000001, "", "123", "x00000000000000001", "1".repeat(22), "<@&400000000000000001>"]) {
    bad({ content: "x", pingRoles: [role] }, /pingRoles must contain Discord role ids/);
  }
  bad({ content: "x", pingRoles: Array(1) }, /pingRoles must contain Discord role ids/);
  const roles = Array.from({ length: 11 }, (_, n) => String(400000000000000000n + BigInt(n)));
  assert.deepEqual(ok({ content: "x", pingRoles: roles.slice(0, 10) }).allowed_mentions.roles, roles.slice(0, 10));
  bad({ content: "x", pingRoles: roles }, /pingRoles has 11 items; the limit is 10/);
  bad({ content: "x", pingRoles: Array(11).fill(roles[0]) }, /pingRoles has 11 items; the limit is 10/);
});

test("long plain content splits at a sensible place, a code block going on in the next part; anything else stays one message", () => {
  assert.equal(splitContent("x".repeat(2000)), null);
  assert.equal(splitContent({ content: "x".repeat(2001), embeds: [{ title: "t" }] }), null);
  assert.equal(splitContent({ content: "x".repeat(2001), components: [] }), null);
  assert.equal(splitContent({ layout: [] }), null);
  assert.equal(splitContent("x".repeat(9_501)), null, "past the most is refused, as ever");
  assert.ok(splitContent("x".repeat(9_500)));
  const blanks = Array.from({ length: 95 }, () => "y".repeat(98)).join("\n\n");
  assert.equal((splitContent(blanks) as string[]).join(""), blanks, "text with breaks all through it splits too, in however many parts");
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i} of the long list`).join("\n");
  const parts = splitContent(lines) as string[];
  assert.ok(parts.length > 1 && parts.every(part => part.length <= 1900));
  assert.equal(parts.join(""), lines, "nothing lost, broken at line ends");
  assert.ok(parts.slice(0, -1).every(part => part.endsWith("\n")));
  assert.deepEqual(splitContent({ content: "word ".repeat(500), ephemeral: true })!.map(part => (part as { ephemeral?: boolean }).ephemeral), [true, true]);
  const code = (splitContent(`Here:\n\`\`\`js\n${"x();\n".repeat(600)}\`\`\`\nDone`) as string[]);
  assert.equal(code.length, 2);
  assert.ok(code[0]!.endsWith("\n\`\`\`"));
  assert.ok(code[1]!.startsWith("\`\`\`js\n") && code[1]!.endsWith("\`\`\`\nDone"));
  const emoji = splitContent("😀".repeat(1100)) as string[];
  assert.ok(emoji.every(part => !/[\ud800-\udbff]$/.test(part)));
  assert.equal(emoji.join(""), "😀".repeat(1100));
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

test("selects: option counts, value uniqueness, min/max, emoji, default and disabled", () => {
  const opts = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `L${i}`, value: `v${i}` }));
  ok({ components: [row({ type: "select", customId: "s", options: opts(25) })] } as OutgoingMessage);
  bad({ components: [row({ type: "select", customId: "s", options: opts(26) })] }, /options has 26/);
  bad({ components: [row({ type: "select", customId: "s", options: [] })] }, /must not be empty/);
  bad({ components: [row({ type: "select", customId: "s", options: [{ label: "a", value: "x" }, { label: "b", value: "x" }] })] }, /used twice/);
  bad({ components: [row({ type: "select", customId: "s", options: opts(2), max: 3 })] }, /max/);
  bad({ components: [row({ type: "select", customId: "s", options: opts(3), min: 3, max: 2 })] }, /max/);
  bad({ components: [row({ type: "select", customId: "s", options: [{ label: "a", value: "x".repeat(101) }] })] }, /value is 101/);
  // Unicode, custom, and animated emojis, default, and disabled (in classic rows and layout rows).
  const rich = {
    type: "select",
    customId: "cat",
    placeholder: "Pick a category",
    disabled: true,
    options: [
      { label: "Support", value: "support", description: "Get help", emoji: "📁", default: true },
      { label: "VIP", value: "vip", emoji: "<:crown:123456789012345678>", default: false },
      { label: "Event", value: "event", emoji: "<a:sparkle:123456789012345679>" },
    ],
  };
  const expectedSelect = {
    type: 3,
    custom_id: "b:mochi1:cat",
    placeholder: "Pick a category",
    min_values: 1,
    max_values: 1,
    disabled: true,
    options: [
      { label: "Support", value: "support", description: "Get help", emoji: { name: "📁" }, default: true },
      { label: "VIP", value: "vip", emoji: { name: "crown", id: "123456789012345678" } },
      { label: "Event", value: "event", emoji: { name: "sparkle", id: "123456789012345679", animated: true } },
    ],
  };
  assert.deepEqual((ok({ components: [row(rich)] } as OutgoingMessage).components![0] as { components: unknown[] }).components[0], expectedSelect);
  assert.deepEqual((ok({ layout: [row(rich)] } as OutgoingMessage).components![0] as { components: unknown[] }).components[0], expectedSelect);
  // Invalid option emoji warns and omits cleanly when warn is present, else throws (matching Button.emoji).
  const warnings: string[] = [];
  const warn = { ...ctx, warn: (message: string) => warnings.push(message) };
  const built = loose({ components: [row({ type: "select", customId: "s", options: [{ label: "Bad", value: "bad", emoji: ":fire:" }, { label: "Good", value: "good", emoji: "🔥" }] })] }, warn);
  const builtOptions = ((built.components![0] as { components: Array<{ options: Array<Record<string, unknown>> }> }).components[0]!).options;
  assert.deepEqual(builtOptions.map((o) => o.emoji), [undefined, { name: "🔥" }]);
  assert.deepEqual(warnings, [`components[0].components[0].options[0].emoji ":fire:" isn't an emoji Discord takes (a unicode emoji or <:name:id>): the option was sent without it`]);
  bad({ components: [row({ type: "select", customId: "s", options: [{ label: "Bad", value: "bad", emoji: ":fire:" }] })] }, /emoji must be a unicode emoji or <:name:id>/);
  bad({ components: [row({ type: "select", customId: "s", options: [{ label: "A", value: "a", default: "yes" }] })] }, /default must be a boolean/);
  bad({ components: [row({ type: "select", customId: "s", disabled: "yes", options: [{ label: "A", value: "a" }] })] }, /disabled must be a boolean/);
});

test("custom ids: the namespace counts toward Discord's 100 characters", () => {
  const room = 100 - "b:mochi1:".length;
  assert.equal(namespaceCustomId("mochi1", "x".repeat(room)).length, 100);
  assert.throws(() => namespaceCustomId("mochi1", "x".repeat(room + 1)), /at most 91 characters/);
  assert.throws(() => namespaceCustomId("bad:bot", "x"), /invalid bot id/);
  assert.throws(() => namespaceCustomId("mochi1", ""), /non-empty/);
});

test("component customIds reserve a leading slash for commands and say how to fix it", () => {
  for (const component of [button("/x"), button("/x", { modal: "ticket" }), button("/x", { dm: true }),
    { type: "select", customId: "/x", options: [{ label: "X", value: "x" }] },
    { type: "userSelect", customId: "/x" }]) {
    for (const message of [{ components: [row(component)] }, { layout: [row(component)] }]) {
      bad(message, /customId can't start with \/\. Commands use that\. Choose another id\./);
    }
  }
  assert.doesNotThrow(() => loose({ components: [row(button("approve"), button("path/x"))] }));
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

test("a button's emoji Discord wouldn't take is left out, with a warning, where the caller hears warnings; else it fails the message", () => {
  const warnings: string[] = [];
  const warn = { ...ctx, warn: (message: string) => warnings.push(message) };
  const built = loose({ layout: [{ type: "container", components: [{ type: "text", content: "Pick" }, row(button("a", { emoji: ":fire:" }), button("b", { emoji: "🔥" }))] }] }, warn);
  const buttons = (built.components![0] as { components: Array<{ components?: Array<Record<string, unknown>> }> }).components[1]!.components!;
  assert.deepEqual(buttons.map((b) => b.emoji), [undefined, { name: "🔥" }]);
  assert.equal(buttons[0]!.label, "Go");
  assert.deepEqual(warnings, [`layout[0].components[1].components[0].emoji ":fire:" isn't an emoji Discord takes (a unicode emoji or <:name:id>): the button was sent without it`]);
  // A classic row's button too; anything else wrong still fails.
  assert.equal((loose({ content: "x", components: [row(button("c", { emoji: "fire" }))] }, warn).components![0] as { components: Array<Record<string, unknown>> }).components[0]!.emoji, undefined);
  bad({ content: "x", components: [row(button("c", { emoji: "fire", style: "nope" }))] }, /style must be/, warn);
  bad({ content: "x", components: [row(button("c", { emoji: "fire" }))] }, /emoji must be a unicode emoji or <:name:id>/);
});

test("an embed's color reaches Discord as given; a part an embed doesn't take is left out, with a warning", () => {
  const warnings: string[] = [];
  const built = toDiscordMessage({ embeds: [{ title: "t", color: 0xe74c3c, colour: 0x00ff00, author: { name: "a" } } as never] }, { ...ctx, warn: (message: string) => warnings.push(message) });
  assert.deepEqual(built.embeds, [{ title: "t", color: 0xe74c3c }]);
  assert.deepEqual(warnings, ["embeds[0].colour, embeds[0].author left out: an embed sets title, description, url, color, fields, footer, image, thumbnail"]);
  bad({ embeds: [{ title: "t", color: "#e74c3c" }] }, /color must be an integer from 0 to 0xFFFFFF/);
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

// Layout messages (Discord's Components V2).

const V2 = 1 << 15;
const png = { name: "logo.png", data: new Uint8Array([1, 2, 3]) };
const text = (content: string) => ({ type: "text", content });
const lay = (...layout: unknown[]) => ({ layout }) as unknown as OutgoingMessage;

test("a layout becomes Discord's components with IS_COMPONENTS_V2, and no content or embeds", () => {
  const built = ok({
    layout: [{
      type: "container", accentColor: 0x5865f2, spoiler: true, components: [
        { type: "section", text: ["## Support", "Open a ticket"], accessory: { type: "thumbnail", url: "attachment://logo.png", description: "logo" } },
        { type: "separator", spacing: "large", divider: false },
        { type: "row", components: [{ type: "button", customId: "open", label: "Open", emoji: "🎫" }] },
        { type: "section", text: "Docs", accessory: { type: "button", label: "Read", url: "https://docs.test" } },
        { type: "gallery", items: [{ url: "https://img.test/a.png", spoiler: true }, { url: "https://img.test/b.png", description: "b" }] },
      ],
    }, { type: "text", content: "-# footer" }],
    files: [png],
  });
  assert.equal(built.flags, V2);
  assert.equal(built.content, undefined);
  assert.equal(built.embeds, undefined);
  assert.deepEqual(built.attachments, [{ id: 0, filename: "logo.png" }]);
  assert.deepEqual(built.components, [
    {
      type: 17, accent_color: 0x5865f2, spoiler: true, components: [
        { type: 9, components: [{ type: 10, content: "## Support" }, { type: 10, content: "Open a ticket" }], accessory: { type: 11, media: { url: "attachment://logo.png" }, description: "logo" } },
        { type: 14, divider: false, spacing: 2 },
        { type: 1, components: [{ type: 2, style: 1, label: "Open", custom_id: "b:mochi1:open", emoji: { name: "🎫" } }] },
        { type: 9, components: [{ type: 10, content: "Docs" }], accessory: { type: 2, style: 5, label: "Read", url: "https://docs.test" } },
        { type: 12, items: [{ media: { url: "https://img.test/a.png" }, spoiler: true }, { media: { url: "https://img.test/b.png" }, description: "b" }] },
      ],
    },
    { type: 10, content: "-# footer" },
  ]);
});

test("a layout message has no content, embeds or rows of its own", () => {
  bad({ layout: [text("x")], content: "hi" }, /layout message has no content/);
  bad({ layout: [text("x")], embeds: [{ title: "t" }] }, /layout message has no embeds/);
  bad({ layout: [text("x")], components: [row(button("a"))] }, /layout message has no components/);
  bad({ layout: [] }, /layout must not be empty/);
  bad({ layout: "x" }, /layout must be an array/);
});

test("layout placement: thumbnails only as accessories, no container in a container, buttons in rows", () => {
  bad(lay({ type: "thumbnail", url: "https://i.test/a.png" }), /layout\[0\]: a thumbnail goes only in a section/);
  bad(lay({ type: "container", components: [{ type: "container", components: [text("x")] }] }), /layout\[0\]\.components\[0\]: a container can't hold another container/);
  bad(lay(button("a")), /layout\[0\]: a button goes in a row/);
  bad(lay({ type: "embed" }), /layout\[0\]\.type must be one of "container", "section"/);
  bad(lay({ type: "container", components: [] }), /components must not be empty/);
  bad(lay({ type: "section", text: "x" }), /accessory is missing/);
  bad(lay({ type: "section", text: "x", accessory: text("y") }), /accessory\.type must be "thumbnail" or "button"/);
  bad(lay({ type: "section", text: [], accessory: button("a") }), /text must not be empty/);
  bad(lay({ type: "section", text: ["a", "b", "c", "d"], accessory: button("a") }), /text has 4 items; the limit is 3/);
});

test("layout fields are checked, and a misspelt one is an error rather than dropped", () => {
  bad(lay({ type: "container", accent_color: 1, components: [text("x")] }), /layout\[0\] has no "accent_color" \(it takes type, components, accentColor, spoiler\)/);
  bad(lay({ type: "text", text: "x" }), /layout\[0\] has no "text"/);
  bad(lay({ type: "container", accentColor: 0x1000000, components: [text("x")] }), /accentColor must be an integer from 0 to 0xFFFFFF/);
  bad(lay({ type: "container", accentColor: 1.5, components: [text("x")] }), /accentColor/);
  bad(lay({ type: "separator", spacing: 2 }), /spacing must be "small" or "large"/);
  bad(lay({ type: "separator", divider: "no" }), /divider must be a boolean/);
  bad(lay(text("")), /content must not be empty/);
  bad(lay({ type: "gallery", items: [] }), /items must not be empty/);
  bad(lay({ type: "gallery", items: Array.from({ length: 11 }, () => ({ url: "https://i.test/a.png" })) }), /items has 11 items; the limit is 10/);
  bad(lay({ type: "gallery", items: [{ url: "https://i.test/a.png", alt: "x" }] }), /items\[0\] has no "alt"/);
  bad(lay({ type: "gallery", items: [{ url: "https://i.test/a.png", description: "x".repeat(1025) }] }), /description is 1025 characters; the limit is 1024/);
  bad(lay({ type: "gallery", items: [{ url: "http://i.test/a.png" }] }), /https/);
  bad(lay({ type: "section", text: "x", accessory: { type: "thumbnail", url: "javascript:alert(1)" } }), /https/);
});

test("layout limits: 40 components counting nested ones, 4000 characters of text in all", () => {
  // 1 container + 39 texts = 40.
  ok(lay({ type: "container", components: Array.from({ length: 39 }, (_, i) => text(`t${i}`)) }));
  bad(lay({ type: "container", components: Array.from({ length: 40 }, (_, i) => text(`t${i}`)) }), /layout has 41 components .*the limit is 40/);
  // A row and its 5 buttons are 6; a section with 3 texts and a button is 5.
  const rows = Array.from({ length: 6 }, (_, r) => row(...Array.from({ length: 5 }, (_, i) => button(`b${r}-${i}`))));
  ok(lay(...rows, text("a"), text("b"), text("c"), text("d")));
  bad(lay(...rows, text("a"), text("b"), text("c"), text("d"), text("e")), /41 components/);
  const sections = Array.from({ length: 8 }, (_, i) => ({ type: "section", text: ["a", "b", "c"], accessory: button(`s${i}`) }));
  ok(lay(...sections));
  bad(lay(...sections, text("x")), /41 components/);
  ok(lay(text("x".repeat(2000)), { type: "section", text: ["x".repeat(1000), "x".repeat(1000)], accessory: button("a") }));
  bad(lay(text("x".repeat(2000)), { type: "section", text: ["x".repeat(1000), "x".repeat(1001)], accessory: button("a") }), /4001 characters in all; the limit is 4000/);
  bad(lay(text("x".repeat(4001))), /4001 characters; the limit is 4000/);
});

test("layout rows: 5 buttons or a select alone; custom ids unique across the whole message", () => {
  const select = { type: "select", customId: "pick", options: [{ label: "A", value: "a" }] };
  ok(lay({ type: "container", components: [row(select)] }));
  bad(lay({ type: "container", components: [row(select, button("x"))] }), /a select must be alone in its row/);
  bad(lay(row(...Array.from({ length: 6 }, (_, i) => button(`b${i}`)))), /has 6 items; the limit is 5/);
  bad(lay({ type: "section", text: "x", accessory: button("a") }, { type: "container", components: [row(button("a"))] }), /"a" is used twice/);
  bad(lay(row({ type: "button", label: "x", customId: "a", url: "https://d.test" })), /link button has a url, not a customId/);
  const built = ok(lay({ type: "container", components: [row({ ...select, placeholder: "Pick one" })] }));
  assert.equal(((built.components![0] as any).components[0].components[0]).custom_id, "b:mochi1:pick");
});

test("layout files: attachment:// names one of the message's files, of a type the component shows, and every file is shown", () => {
  const pdf = { name: "rules.pdf", data: new Uint8Array([1]) };
  const mp4 = { name: "clip.mp4", data: new Uint8Array([1]) };
  const built = ok({ layout: [{ type: "file", url: "attachment://rules.pdf", spoiler: true }, { type: "gallery", items: [{ url: "attachment://clip.mp4" }, { url: "attachment://logo.png" }] }], files: [pdf, mp4, png] } as OutgoingMessage);
  assert.deepEqual(built.components![0], { type: 13, file: { url: "attachment://rules.pdf" }, spoiler: true });
  assert.equal(built.files!.length, 3);
  bad({ layout: [{ type: "file", url: "https://x.test/rules.pdf" }] }, /must be attachment:\/\/<name>/);
  bad({ layout: [{ type: "file", url: "attachment://nope.pdf" }], files: [pdf] }, /names no file of this message \(its files: rules.pdf\)/);
  bad({ layout: [{ type: "gallery", items: [{ url: "attachment://rules.pdf" }] }], files: [pdf] }, /rules.pdf \(application\/pdf\); it shows images and videos/);
  bad({ layout: [{ type: "section", text: "x", accessory: { type: "thumbnail", url: "attachment://clip.mp4" } }], files: [mp4] }, /it shows images$/);
  bad({ layout: [text("x")], files: [png] }, /files\[0\] "logo.png" isn't shown: a layout message shows a file only where a file, gallery or thumbnail names it/);
});

test("layout ephemeral: both flags, only where allowed; an edit's body keeps the layout flag and clears content", () => {
  bad({ layout: [text("x")], ephemeral: true }, /only for replies/);
  const built = toDiscordMessage({ layout: [{ type: "text", content: "x" }], ephemeral: true }, { bot: "mochi1", allowEphemeral: true });
  assert.equal(built.flags, V2 | 64);
  assert.ok(isLayout(built));
  const { files: _, ...payload } = built;
  assert.deepEqual(editBody(payload), { allowed_mentions: built.allowed_mentions, components: built.components, content: null, embeds: [], flags: V2 });
  const plain = toDiscordMessage({ content: "x", ephemeral: true }, { bot: "mochi1", allowEphemeral: true });
  assert.equal(isLayout(plain), false);
  assert.deepEqual(editBody(plain), { content: "x", allowed_mentions: plain.allowed_mentions });
});

test("member, role, mentionable and channel selects: Discord's types 5-8, alone in a row, with defaults and channel kinds", () => {
  const picker = (type: string, extra: object = {}) => loose({ components: [row({ type, customId: "pick", ...extra })] }).components![0] as { components: Array<Record<string, unknown>> };
  assert.deepEqual(picker("userSelect").components[0], { type: 5, custom_id: "b:mochi1:pick", min_values: 1, max_values: 1 });
  assert.deepEqual(picker("roleSelect", { placeholder: "Roles", min: 0, max: 3, defaults: ["400000000000000001"] }).components[0], {
    type: 6, custom_id: "b:mochi1:pick", placeholder: "Roles", min_values: 0, max_values: 3, default_values: [{ id: "400000000000000001", type: "role" }],
  });
  assert.deepEqual(picker("mentionableSelect", { max: 2, defaults: [{ user: "300000000000000001" }, { role: "400000000000000001" }] }).components[0].default_values,
    [{ id: "300000000000000001", type: "user" }, { id: "400000000000000001", type: "role" }]);
  assert.deepEqual(picker("channelSelect", { channelTypes: ["text", "thread"], disabled: true }).components[0], {
    type: 8, custom_id: "b:mochi1:pick", min_values: 1, max_values: 1, channel_types: [0, 10, 11, 12], disabled: true,
  });
  // In a layout's rows too.
  assert.equal((loose({ layout: [row({ type: "userSelect", customId: "who" })] }).components![0] as { components: Array<{ type: number }> }).components[0]!.type, 5);

  bad({ components: [row({ type: "userSelect", customId: "a" }, button("b"))] }, /a select must be alone in its row/);
  bad({ components: [row({ type: "userSelect", customId: "a", max: 26 })] }, /max must be an integer from max\(1, min\) to 25/);
  bad({ components: [row({ type: "userSelect", customId: "a", defaults: ["1", "2"] })] }, /defaults\[0\] must be a Discord id/);
  bad({ components: [row({ type: "userSelect", customId: "a", defaults: ["300000000000000001", "300000000000000002"] })] }, /defaults has 2; it takes 1/);
  bad({ components: [row({ type: "mentionableSelect", customId: "a", defaults: ["300000000000000001"] })] }, /must be \{ user: id \} or \{ role: id \}/);
  bad({ components: [row({ type: "roleSelect", customId: "a", channelTypes: ["text"] })] }, /only a channelSelect has channelTypes/);
  bad({ components: [row({ type: "channelSelect", customId: "a", channelTypes: ["dm"] })] }, /channelTypes must list some of text, voice/);
  bad({ components: [row({ type: "personSelect", customId: "a" })] }, /must be "button", or a select: "select", "userSelect"/);
});

test("a button that opens a modal: its custom id names the modal, which the manifest must have", () => {
  const withModals = { ...ctx, modals: new Set(["apply"]) };
  const built = loose({ components: [row(button("apply:42", { modal: "apply" }))] }, withModals).components![0] as { components: Array<{ custom_id: string }> };
  assert.equal(built.components[0]!.custom_id, "f:mochi1:apply:apply:42");
  assert.deepEqual(parseFormCustomId("f:mochi1:apply:apply:42"), { bot: "mochi1", modal: "apply", id: "apply:42" });
  assert.equal(parseFormCustomId("b:mochi1:apply"), null);
  assert.equal(parseCustomId("f:mochi1:apply:x"), null, "never read as a plain button's");
  bad({ components: [row(button("x", { modal: "nope" }))] }, /the manifest has no modal "nope" \(its modals: apply\)/, withModals);
  bad({ components: [row(button("x", { modal: "Bad Name" }))] }, /must name one of the manifest's modals/);
  bad({ components: [row({ type: "button", label: "Go", url: "https://x.test", modal: "apply" })] }, /a link button opens its url, not a modal/);
  // The modal's name shares Discord's 100 characters: 100 - "f:" - bot - ":" - modal - ":".
  loose({ components: [row(button("x".repeat(100 - 2 - 6 - 1 - 5 - 1), { modal: "apply" }))] }, withModals);
  bad({ components: [row(button("x".repeat(100 - 2 - 6 - 1 - 5), { modal: "apply" }))] }, /a button that opens "apply" takes at most 85 characters/, withModals);
  assert.equal(formCustomId("mochi1", "apply", "a"), "f:mochi1:apply:a");
  // Without the manifest's names (a host that doesn't know them), the edge says so at the click instead.
  loose({ components: [row(button("x", { modal: "later" }))] });
});

test("a select that opens a modal: a form custom id, with room for the choices it carries; a picker's ids too", () => {
  const withModals = { ...ctx, modals: new Set(["apply"]) };
  const options = [{ label: "Mods", value: "mods" }, { label: "Art", value: "art" }];
  const built = loose({ components: [row({ type: "select", customId: "role", options, max: 2, modal: "apply" })] }, withModals).components![0] as { components: Array<{ custom_id: string }> };
  assert.equal(built.components[0]!.custom_id, "f:mochi1:apply:role");
  const picker = loose({ components: [row({ type: "userSelect", customId: "who", modal: "apply" })] }, withModals).components![0] as { components: Array<{ custom_id: string }> };
  assert.equal(picker.components[0]!.custom_id, "f:mochi1:apply:who");
  assert.deepEqual(formChoices("role\u001fmods\u001fart"), { id: "role", values: ["mods", "art"] });
  assert.deepEqual(formChoices("role"), { id: "role" });
  assert.equal(withChoices("f:mochi1:apply:role", ["x".repeat(90)]), null);
  bad({ components: [row({ type: "select", customId: "role", options: [{ label: "L", value: "v".repeat(90) }], modal: "apply" })] }, /carries what was chosen to it, in 100 characters/, withModals);
  bad({ components: [row({ type: "userSelect", customId: "who", max: 5, modal: "apply" })] }, /lower max/, withModals);
  bad({ components: [row({ type: "select", customId: "role", options, modal: "nope" })] }, /the manifest has no modal "nope"/, withModals);
  bad({ components: [row({ type: "select", customId: "a\u001fb", options, modal: "apply" })] }, /control characters/, withModals);
});

test("Chat in DMs (dm: true): camelBot's dm:c: namespace around the bot's own id, its label and id when left out; never a link or a form", () => {
  const sent = ok({ content: "Want to keep going?", components: [{ type: "row", components: [{ type: "button", dm: true }, { type: "button", dm: true, label: "Talk to me privately", customId: "scene-3", style: "secondary", emoji: "💬" }] }] });
  assert.deepEqual(sent.components, [{ type: 1, components: [
    { type: 2, style: 1, label: "Chat in DMs", custom_id: "dm:c:mochi1:dm" },
    { type: 2, style: 2, label: "Talk to me privately", custom_id: "dm:c:mochi1:scene-3", emoji: { name: "💬" } },
  ] }]);
  assert.deepEqual(parseDmButtonCustomId("dm:c:mochi1:scene-3"), { bot: "mochi1", id: "scene-3" });
  // A section's accessory too.
  const laid = ok({ layout: [{ type: "section", text: "Aria waits by the fire.", accessory: { type: "button", dm: true } }] });
  assert.equal((laid.components![0] as { accessory: { custom_id: string } }).accessory.custom_id, "dm:c:mochi1:dm");
  bad({ components: [row({ type: "button", dm: true }, { type: "button", dm: true, label: "Again" })] }, /customId "dm" is used twice/);
  // A bot names only itself: another bot's id inside its own is just its own id.
  assert.deepEqual(parseDmButtonCustomId(dmButtonCustomId("mochi1", "dm:c:rex1:x")), { bot: "mochi1", id: "dm:c:rex1:x" });
  assert.deepEqual([parseCustomId("dm:c:mochi1:dm"), parseFormCustomId("dm:c:mochi1:dm"), parseDmButtonCustomId("b:mochi1:dm"), parseDmButtonCustomId("dm:t:mochi1")], [null, null, null, null]);
  // The namespace counts toward Discord's 100 characters.
  assert.equal(dmButtonCustomId("mochi1", "x".repeat(100 - "dm:c:mochi1:".length)).length, 100);
  assert.throws(() => dmButtonCustomId("mochi1", "x".repeat(101 - "dm:c:mochi1:".length)), /a Chat in DMs button takes at most 88 characters/);
  // It opens the DM: no url, no link style, no form; dm is a boolean.
  bad({ components: [row({ type: "button", dm: true, url: "https://x.test" })] }, /opens the DM, so it has no url/);
  bad({ components: [row({ type: "button", dm: true, style: "link" })] }, /opens the DM, so it has no url/);
  bad({ components: [row({ type: "button", dm: true, modal: "apply" })] }, /opens the DM, not a modal/);
  bad({ components: [row({ type: "button", dm: "yes" })] }, /dm must be a boolean/);
  // dm: false is a plain button, its label needed as ever.
  bad({ components: [row({ type: "button", dm: false, customId: "x" })] }, /label must be a string/);
});

test("Chat in DMs on an own app is a plain button of the bot's, said in a warning, so its messages don't break when it moves there", () => {
  const warnings: string[] = [];
  const sent = loose({ components: [row({ type: "button", dm: true })] }, { ...ctx, ownApp: true, warn: (warning: string) => { warnings.push(warning); } });
  assert.deepEqual(sent.components, [{ type: 1, components: [{ type: 2, style: 1, label: "Chat in DMs", custom_id: "b:mochi1:dm" }] }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^components\[0\]\.components\[0\]\.dm: Chat in DMs works on the camel app only\. On the bot's own app people DM its app directly, so this is a plain button/);
});

test("Activity buttons open the first or a named page, in a row or beside a section, on either app", () => {
  const open = { type: "button", label: "Open bracket", activity: true } as const;
  const first = { type: 2, style: 1, label: open.label, custom_id: `act:${ctx.bot}:` };
  const bracket = { ...first, custom_id: `act:${ctx.bot}:bracket` };
  for (const ownApp of [false, true]) {
    const context = { ...ctx, ownApp };
    const sent = loose({ components: [row(open, { ...open, page: "bracket" })] }, context);
    assert.deepEqual(sent.components, [{ type: 1, components: [first, bracket] }]);
    const laid = toDiscordMessage({ layout: [{ type: "section", text: "Scores", accessory: {
      ...open, page: "bracket", style: "secondary", emoji: "🏆", disabled: true,
    } }] }, context);
    assert.deepEqual(laid.components, [{ type: 9, components: [{ type: 10, content: "Scores" }],
      accessory: { ...bracket, style: 2, emoji: { name: "🏆" }, disabled: true } }]);
  }
  for (const page of [null, "bracket", "round-2"]) {
    const id = activityButtonCustomId(ctx.bot, page);
    assert.deepEqual(parseActivityButtonCustomId(id), { bot: ctx.bot, page });
    assert.equal(parseCustomId(id), null);
    assert.equal(parseFormCustomId(id), null);
  }
  const longestBot = "b".repeat(64);
  assert.equal(activityButtonCustomId(longestBot, "p".repeat(31)).length, 100);
  assert.throws(() => activityButtonCustomId(longestBot, "p".repeat(32)), /customId is too long/);
  assert.throws(() => activityButtonCustomId("bad:bot", "bracket"), /invalid bot id/);
  for (const id of ["act::bracket", "act:bot", "act:bot:Bracket", "act:bot:ui/bracket", "act:bot:" + "a".repeat(33)]) {
    assert.equal(parseActivityButtonCustomId(id), null);
  }
  const plain = loose({ components: [row(button("act:other:bracket", { activity: false }))] });
  const ownId = `b:${ctx.bot}:act:other:bracket`;
  assert.deepEqual(plain.components, [{ type: 1, components: [{ type: 2, style: 1, label: "Go", custom_id: ownId }] }]);
  assert.equal(parseActivityButtonCustomId(ownId), null);
});

test("Activity buttons require a label, a page file id when given, and one action per button", () => {
  const open = { type: "button", label: "Open bracket", activity: true, page: "bracket" };
  const at = "components[0].components[0]";
  const refused = (change: object, message: string) => assert.throws(
    () => loose({ components: [row({ ...open, ...change })] }), { name: "ValidationError", message: at + message });
  refused({ dm: true }, ": a button can't both open the bot's screen in Discord (activity: true) and chat in DMs (dm: true). Use two buttons.");
  for (const link of [{ url: "https://x.test" }, { style: "link" }]) {
    refused(link, ": an Open in Discord button (activity: true) opens the bot's screen, so it has no url");
  }
  refused({ customId: "open" }, ": an Open in Discord button (activity: true) is answered by Discord and camelBots, not your code, so it has no customId");
  refused({ modal: "open" }, ": an Open in Discord button (activity: true) opens the bot's screen, not a modal");
  refused({ activity: undefined }, ".page goes with activity: true");
  refused({ activity: false }, ".page goes with activity: true");
  refused({ activity: "yes" }, ".activity must be a boolean");
  refused({ label: undefined }, ".label must be a string");
  for (const page of ["Bracket", "ui/bracket", "", "a".repeat(33), 42, null]) {
    refused({ page }, '.page is the name of one of the bot\'s page files: lowercase letters, digits and -, up to 32 (for ui/bracket.tsx, write "bracket")');
  }
  bad({ components: [row(open, open)] }, /is used twice in this message/);
  bad({ layout: [row(open), { type: "section", text: "Scores", accessory: open }] }, /is used twice in this message/);
});
