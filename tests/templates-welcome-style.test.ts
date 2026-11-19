// Welcome's style defaults must keep the old card JSON, including property order. These expectations are written
// from the old layout by hand, never made with the drawing helpers. The rig checks stored defaults and settings too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { GuildRole, LayoutMessage, ServerInfo } from "../src/types.ts";
import { COLORS } from "../templates/lib/core/index.ts";
import { defaultValue } from "../templates/lib/core/settings.ts";
import { groupCard, singleCard, startCard, waveCard, type CardBase, type Face } from "../templates/lib/welcome/cards.ts";
import { SETTINGS, type WelcomeCore, type WelcomeSettings } from "../templates/lib/welcome/settings.ts";
import { checkRows, NO_JOINS } from "../templates/lib/welcome/setup.ts";
import type { State } from "../templates/lib/welcome/store.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const WELCOME = "200000000000000041";
const PICTURE = "https://images.example.com/welcome.gif";
const cy: Face = { id: IDS.cy, name: "Cy", avatar: "https://cdn.discordapp.com/embed/avatars/3.png", hidden: false };
const bo: Face = { id: IDS.bo, name: "Bo", avatar: "https://cdn.discordapp.com/embed/avatars/2.png", hidden: false };
const defaults = (): WelcomeSettings => Object.fromEntries(Object.entries(SETTINGS).map(([key, setting]) => [key, defaultValue(setting)])) as WelcomeSettings;
const base = (settings = defaults()): CardBase => ({ settings, server: { name: "Server A", icon: null }, notes: {}, rules: 0, menus: 0 });
const sameJson = (actual: unknown, expected: unknown) => assert.equal(JSON.stringify(actual), JSON.stringify(expected));

const OLD_SINGLE = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "section", text: ["## Welcome, Cy!", "Hi <@300000000000000003>, make yourself at home in **Server A**. We're glad you're here!"], accessory: { type: "thumbnail", url: "https://cdn.discordapp.com/embed/avatars/3.png" } },
    { type: "row", components: [{ type: "button", customId: "welcome:hi", label: "Say hi", style: "secondary", emoji: "👋" }] },
    { type: "text", content: "-# You're member #300." },
  ] }],
};
const OLD_SINGLE_NO_AVATAR = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "text", content: "## Welcome, Cy!\nHi <@300000000000000003>, make yourself at home in **Server A**. We're glad you're here!" },
    { type: "row", components: [{ type: "button", customId: "welcome:hi", label: "Say hi", style: "secondary", emoji: "👋" }] },
    { type: "text", content: "-# You're member #300." },
  ] }],
};
const OLD_SINGLE_PICTURE = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "section", text: ["## Welcome, Cy!", "Hi <@300000000000000003>, make yourself at home in **Server A**. We're glad you're here!"], accessory: { type: "thumbnail", url: "https://cdn.discordapp.com/embed/avatars/3.png" } },
    { type: "gallery", items: [{ url: "https://images.example.com/welcome.gif" }] },
    { type: "row", components: [{ type: "button", customId: "welcome:hi", label: "Say hi", style: "secondary", emoji: "👋" }] },
    { type: "text", content: "-# You're member #300." },
  ] }],
};
const OLD_SINGLE_PICTURE_NO_AVATAR = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "text", content: "## Welcome, Cy!\nHi <@300000000000000003>, make yourself at home in **Server A**. We're glad you're here!" },
    { type: "gallery", items: [{ url: "https://images.example.com/welcome.gif" }] },
    { type: "row", components: [{ type: "button", customId: "welcome:hi", label: "Say hi", style: "secondary", emoji: "👋" }] },
    { type: "text", content: "-# You're member #300." },
  ] }],
};
const OLD_HIDDEN = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "text", content: "## Welcome!\nWelcome to **Server A**, new member! We're glad you're here." },
    { type: "row", components: [{ type: "button", customId: "welcome:hi", label: "Say hi", style: "secondary", emoji: "👋" }] },
    { type: "text", content: "-# You're member #300." },
  ] }],
};
const OLD_GROUP = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "text", content: "## Welcome, everyone!\nHi <@300000000000000003> and <@300000000000000002>, make yourself at home in **Server A**. We're glad you're here!" },
    { type: "gallery", items: [
      { url: "https://cdn.discordapp.com/embed/avatars/3.png", description: "Cy" },
      { url: "https://cdn.discordapp.com/embed/avatars/2.png", description: "Bo" },
    ] },
    { type: "row", components: [{ type: "button", customId: "welcome:hi", label: "Say hi", style: "secondary", emoji: "👋" }] },
    { type: "text", content: "-# 2 new members." },
  ] }],
};
const OLD_WAVE = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "text", content: "## Welcome, everyone!\n12 people just joined. Welcome to **Server A**, all of you!" },
    { type: "text", content: "-# We're 312 now." },
  ] }],
};
const OLD_START = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "text", content: "## 👋 Start here\nWelcome to **Server A**! Here's where to begin." },
  ] }],
};
const OLD_START_GUIDE = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "section", text: ["## 👋 Start here", "Welcome to **Server A**! Here's where to begin."], accessory: { type: "thumbnail", url: "https://images.example.com/server.png" } },
    { type: "text", content: "<#200000000000000041> Say hi here." },
    { type: "row", components: [
      { type: "button", customId: "welcome:rules", label: "Rules", style: "secondary", emoji: "📜" },
      { type: "button", customId: "welcome:tour:0", label: "Pick your roles", style: "secondary", emoji: "🎭" },
    ] },
    { type: "text", content: "-# New here? Press Rules first." },
  ] }],
};
const OLD_TEST = {
  layout: [{ type: "container", accentColor: COLORS.brand, components: [
    { type: "text", content: "## Welcome, Ada!\nHi <@300000000000000001>, make yourself at home in **Server A**. We're glad you're here!" },
    { type: "text", content: "-# A test from the welcome setup." },
  ] }],
};

test("default welcome styles keep every old card byte for byte", () => {
  const original = base();
  const pictured = base({ ...defaults(), picture: PICTURE });
  sameJson(singleCard(original, cy, 300).message, OLD_SINGLE);
  sameJson(singleCard(original, { ...cy, avatar: null }, 300).message, OLD_SINGLE_NO_AVATAR);
  sameJson(singleCard(pictured, cy, 300).message, OLD_SINGLE_PICTURE);
  sameJson(singleCard(pictured, { ...cy, avatar: null }, 300).message, OLD_SINGLE_PICTURE_NO_AVATAR);
  sameJson(singleCard(original, { ...cy, hidden: true }, 300).message, OLD_HIDDEN);
  sameJson(groupCard(original, [cy, bo], 302).message, OLD_GROUP);
  sameJson(waveCard(original, 12, 312), OLD_WAVE);
  sameJson(startCard(original), OLD_START);
  sameJson(startCard({
    ...base({ ...defaults(), guide: [WELCOME] }), server: { name: "Server A", icon: "https://images.example.com/server.png" },
    notes: { [WELCOME]: { name: "welcome", note: "Say hi here." } }, rules: 1, menus: 1,
  }), OLD_START_GUIDE);
  sameJson(singleCard(original, { id: IDS.ada, name: "Ada", avatar: null, hidden: false }, 301, { test: true }).message, OLD_TEST);
});

test("check rows keep the Discord lines, with unique ids and plain page words", () => {
  const role: GuildRole = { id: IDS.roleA, name: " **Staff** <@123456789012345678> <#123456789012345678> <t:123:R> ", color: 0, position: 1, hoist: false, mentionable: false, managed: false, permissions: [] };
  const server: ServerInfo = { id: IDS.guildA, name: "Server A", icon: null, owner: IDS.ada, members: 300, online: 0, boosts: 0, level: 0, systemChannel: WELCOME, createdAt: 0 };
  const state: State = {
    count: 0, lastCard: 0, batchDue: null, waveUntil: 0, namesBusySince: 0, lastWave: null, lastLog: 0, logDue: null,
    start: { channel: WELCOME, message: "old", ok: false }, menuSeq: 0, joins: "no", joinsCheckedAt: 0, lastJoinAt: 0,
    postProblem: "refused", roleProblem: IDS.roleA, rules: ["Be kind."], notes: {},
  };
  const core = { has: () => false } as unknown as WelcomeCore;
  const original = { ...base({ ...defaults(), autoRoles: [IDS.roleA], agreeRole: IDS.roleA, when: "verified" }), rules: 1, menus: 2 };
  const rows = checkRows(core, original, server, state, [role]);
  assert.deepEqual(rows.map(row => row.text), [
    NO_JOINS,
    `⚠️ I can't post in <#${WELCOME}>. Add me to that channel, or pick another one below.`,
    "⚠️ Welcome them waits for verification, but this bot doesn't verify people. I welcome them as they join instead.",
    `ℹ️ If Discord also posts its own join message in <#${WELCOME}>, people get two welcomes. Turn off "Send a random welcome message" in Server Settings > Engagement. Keep the system channel itself, so boost messages still come.`,
    `⚠️ I couldn't give <@&${IDS.roleA}> last time. Move my role above it in Server Settings > Roles.`,
    `⚠️ <@&${IDS.roleA}> sounds like a staff role, and everyone who joins gets it.`,
    `⚠️ <@&${IDS.roleA}> sounds like a staff role, and everyone who joins gets it.`,
    `✅ 1 rule. Agreeing gives <@&${IDS.roleA}>.`,
    "✅ 2 role menus.",
    "⚠️ The Start here card is gone. Post it again.",
  ]);
  assert.deepEqual(rows.map(row => row.id), ["joins", "channel", "when", "system-channel", "join-roles", `staff-role:${IDS.roleA}`, `staff-role:${IDS.roleA}:2`, "rules", "menus", "start"]);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  assert.equal(rows.find(row => row.id === "channel")?.page, "The bot can't post in the welcome channel. Add it to the channel's permissions.");
  assert.equal(rows.find(row => row.id === "rules")?.page, "1 rule. Agreeing gives Staff.");
  for (const row of rows) {
    assert.equal(row.tone, row.text.startsWith("✅") ? "ok" : row.text.startsWith("⚠️") ? "fix" : "note");
    assert.doesNotMatch(row.page, /<@|<#|<t:|\*|^✅|^⚠️|^ℹ️/);
    assert.ok(row.page.endsWith("."));
  }
});

// The same host override as the acceptance tests: a real server name, count and system channel.
const world = { name: "Server A", members: 300, systemChannel: WELCOME, icon: null };
{
  const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: never[]) => Promise<unknown>>;
  const getServer = host.getServer!;
  host.getServer = async function (this: unknown, ...args: never[]) {
    const server = await getServer.apply(this, args) as ServerInfo;
    return { ...server, ...world };
  };
}
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const sent = (run: Run) => run.calls.filter(call => call.method === "send" && call.args[0] === WELCOME).map(call => call.args[1]);
const replyId = (run: Run) => {
  const reply = [...run.actions].reverse().find(action => action.type === "reply");
  assert.ok(reply && typeof reply.id === "string");
  return reply.id;
};
async function open(from: string[] | Record<string, string> = ["welcome"]): Promise<TemplateRig> {
  const rig = await TemplateRig.start(from, pool);
  ok(await rig.command("help"));
  return rig;
}

test("unset styles keep a real join and setup's Send a test in the old shape", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    assert.deepEqual(rig.query("select value from core_settings where guild = ? and module = 'welcome'", IDS.guildA), []);
    const joined = await rig.member("join");
    ok(joined);
    assert.equal(sent(joined).length, 1);
    sameJson(sent(joined)[0], OLD_SINGLE);
    const setup = await rig.command("welcome setup");
    ok(setup);
    const tested = await rig.click("welcome:su:test", { messageId: replyId(setup) });
    ok(tested);
    assert.equal(sent(tested).length, 1);
    sameJson(sent(tested)[0], OLD_TEST);
  } finally { rig.close(); }
});

/** A test-only command on welcome, so writes use its real core.setSetting rather than editing SQL. */
async function withStyleCommand(): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["welcome"]);
  return {
    ...files,
    "lib/welcome/original.ts": files["lib/welcome/index.ts"]!,
    "lib/welcome/index.ts": `import { defineModule } from "../core/index.ts";
import welcome from "./original.ts";
export default defineModule({
  ...welcome,
  manifest: { ...welcome.manifest, commands: [...(welcome.manifest?.commands ?? []), {
    name: "style", group: "welcome", description: "Set styles for a test", requires: ["manageServer"], ephemeral: true,
    options: [{ name: "plain", description: "No emoji and a black accent", type: "boolean" }],
  }] },
  async command(event, ctx, core) {
    if (event.name !== "style") return welcome.command?.(event, ctx, core);
    const guild = event.guild!;
    await core.setSetting(guild, "title", "Hello {name}, {server}'s {nth} member ({count})!");
    await core.setSetting(guild, "emoji", event.options.plain ? "   " : "  🌵  ");
    await core.setSetting(guild, "accent", event.options.plain ? 0 : 0x123456);
    await ctx.reply({ content: JSON.stringify(await core.settings(guild)), ephemeral: true });
  },
});`,
  };
}

test("saved title, emoji and accent reach the cards while setup panels keep the brand colour", { skip, timeout: 60_000 }, async () => {
  const rig = await open(await withStyleCommand());
  try {
    const saved = await rig.command("welcome style");
    ok(saved);
    const settings = JSON.parse(textOf(lastMessage(saved))) as WelcomeSettings;
    const styled = base(settings);
    const single = singleCard(styled, cy, 300).message;
    const hidden = singleCard(styled, { ...cy, hidden: true }, 300).message;
    const group = groupCard(styled, [cy, bo], 302).message;
    const wave = waveCard(styled, 12, 312);
    const start = startCard(styled);
    assert.match(textOf(single), /^## 🌵 Hello Cy, Server A's 300th member \(300\)!/);
    assert.match(textOf(hidden), /^## 🌵 Welcome!\n/);
    assert.match(textOf(group), /^## 🌵 Welcome, everyone!\n/);
    assert.match(textOf(wave), /^## 🌵 Welcome, everyone!\n/);
    assert.match(textOf(start), /^## 👋 Start here\n/);
    for (const card of [single, hidden, group, wave, start]) {
      assert.equal(card.layout[0]?.type, "container");
      if (card.layout[0]?.type === "container") assert.equal(card.layout[0].accentColor, 0x123456);
    }
    // Comparing the rest to the literal old JSON also catches unintended changes to buttons, copy and key order.
    sameJson(single, JSON.parse(JSON.stringify(OLD_SINGLE).replace(String(COLORS.brand), String(0x123456)).replace("## Welcome, Cy!", "## 🌵 Hello Cy, Server A's 300th member (300)!")));
    const joined = await rig.member("join");
    ok(joined);
    sameJson(sent(joined)[0], single);

    const setup = await rig.command("welcome setup");
    ok(setup);
    const panel = lastMessage(setup) as LayoutMessage;
    assert.match(textOf(panel), /## 🌵 Hello Ada, Server A's 301st member \(301\)!/);
    for (const container of panel.layout) {
      assert.equal(container.type, "container");
      if (container.type === "container") assert.equal(container.accentColor, COLORS.brand);
    }
    const rules = await rig.click("welcome:su:rules", { messageId: replyId(setup) });
    ok(rules);
    const rulePanel = lastMessage(rules) as LayoutMessage;
    if (rulePanel.layout[0]?.type === "container") assert.equal(rulePanel.layout[0].accentColor, COLORS.brand);
    const testCard = await rig.click("welcome:su:test", { messageId: replyId(setup) });
    ok(testCard);
    assert.match(textOf(sent(testCard)[0]), /## 🌵 Hello Ada,/);
    const postedStart = await rig.click("welcome:su:start", { messageId: replyId(setup), channel: WELCOME });
    ok(postedStart);
    sameJson(sent(postedStart)[0], start);

    const plain = await rig.command("welcome style", { plain: true });
    ok(plain);
    const black = base(JSON.parse(textOf(lastMessage(plain))) as WelcomeSettings);
    for (const card of [singleCard(black, cy, 300).message, singleCard(black, { ...cy, hidden: true }, 300).message, groupCard(black, [cy, bo], 302).message, waveCard(black, 12, 312), startCard(black)]) {
      assert.doesNotMatch(textOf(card), /##  |🌵/);
      if (card.layout[0]?.type === "container") assert.equal(card.layout[0].accentColor, 0);
    }
  } finally { rig.close(); }
});

test("/settings lists title and emoji after message, and never lists accent", { skip, timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const settings = await rig.command("settings");
    ok(settings);
    const id = replyId(settings);
    const keys: string[] = [];
    let target = "core:s:go:welcome:0";
    const visited = new Set<string>();
    while (target) {
      assert.ok(!visited.has(target), "settings pages must advance");
      visited.add(target);
      const run = await rig.click(target, { messageId: id });
      ok(run);
      const message = lastMessage(run);
      assert.doesNotMatch(JSON.stringify(message), /Card colour|core:s:(?:set|ask):welcome:accent/);
      const controls = components(message);
      keys.push(...controls.flatMap(control => {
        const match = /^core:s:(?:set|ask):welcome:(.+)$/.exec(String(control.customId ?? ""));
        return match ? [match[1]!] : [];
      }));
      const more = controls.find(control => control.label === "More ▶" && control.disabled !== true);
      target = more ? String(more.customId) : "";
    }
    assert.ok(keys.includes("message"));
    assert.ok(keys.includes("title"));
    assert.ok(keys.includes("emoji"));
    assert.ok(keys.indexOf("message") < keys.indexOf("title"));
    assert.ok(keys.indexOf("title") < keys.indexOf("emoji"));
    assert.ok(keys.indexOf("emoji") < keys.indexOf("guide"));
  } finally { rig.close(); }
});
