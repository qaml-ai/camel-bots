// The bot runtime (src/runtime) on local workerd, with a fake host over an in-memory node:sqlite database. Needs
// workerd built (npm run build:workerd); CI builds it, and fails rather than skips without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import sharp from "sharp";
import { BundleError, EventClock, bundleBot, loadScript, runEvent, LocalWorkerdExec, workerdAvailable, type CodeExecutor } from "../src/runtime/index.ts";
import { DEFAULT_AVATARS } from "../src/runtime/default-avatars.ts";
import { registerImageRenderer } from "../src/runtime/image-render.ts";
import { PRELUDE, fetchedName } from "../src/runtime/run.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";
import { WorkerdBotDatabase } from "../src/storage/index.ts";
import type { BotEvent, BotHost, BotVersion, DecisionItem, MessageEvent, OutgoingMessage, ScheduleEvent, SqlRow } from "../src/types.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { DiscordBotHost, DiscordRest, HostError, MemoryBotDirectory, SendLimiter } from "../src/discord/index.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
// As the runtime's own pool, two processes started ahead; none when skipping (without the binary, spawning it fails,
// and has killed whole local runs).
const pool = new LocalWorkerdExec();
test.after(() => pool.close());

const base = { bot: "b1", guild: "g1", channel: "c1", user: { id: "u1", name: "ada" }, at: 0 };
const events = {
  configChanged: { kind: "configChanged", bot: "b1", guild: null, channel: null, user: { id: "u1", name: "ada" }, at: 0, scope: "bot", baseRevision: 1, revision: 1, oldValues: {}, newValues: {}, changedKeys: [] },
  webhook: { kind: "webhook", bot: "b1", name: "github", method: "POST", headers: {}, query: {}, contentType: "application/json", rawBody: "e30=", receivedAt: 0, at: 0, guild: null, channel: null, user: null },
  message: { ...base, kind: "message", message: { id: "m1", content: "hi <@b1>", mentionsBot: true } },
  command: { ...base, kind: "command", name: "roll", options: { sides: 6 }, interaction: { id: "i1", token: "secret-token" } },
  interaction: { ...base, kind: "interaction", customId: "again", values: ["x"], interaction: { id: "i2", token: "secret-token" }, message: { id: "m2" } },
  schedule: { bot: "b1", at: 0, kind: "schedule", name: "daily", guild: null, channel: null, user: null, scheduledAt: 0, firedAt: 0 },
  agent: {
    bot: "b1", at: 0, kind: "agent", guild: "g1", channel: "c1", user: { id: "u1", name: "ada" }, agent: { name: "support", key: "c1" }, turn: "t1",
    phase: "done", text: "the answer", messages: ["m9"], data: { ticket: "7" }, delivery: "secret-delivery",
  },
  tool: {
    bot: "b1", at: 0, kind: "tool", guild: "g1", channel: "c1", user: { id: "u1", name: "ada" }, name: "lookup", args: { order: "A-1" },
    call: { id: "call-1", agent: { name: "support", key: "c1" }, turn: "t1" },
  },
  page: {
    kind: "page", bot: "b1", guild: "g1", channel: null, at: 0, user: { id: "u1", name: "ada" }, op: "data", name: "top", args: {},
    call: { id: "call-0001", user: { id: "u1", name: "ada" }, rights: "owner", guild: { id: "g1", name: "Cafe" }, channel: null, surface: "web", instance: null, preview: false },
  },
  reaction: { ...base, kind: "reaction", action: "add", emoji: "✅", message: { id: "m9", author: "app" } },
  member: { bot: "b1", at: 0, kind: "member", action: "join", guild: "g1", channel: null, user: { id: "u2", name: "bo" }, member: { bot: false, joinedAt: 5 } },
  messageEdited: { ...base, kind: "messageEdited", message: { id: "m3", content: "fixed", editedAt: 7 } },
  messageDeleted: { bot: "b1", at: 0, kind: "messageDeleted", guild: "g1", channel: "c1", user: null, messages: ["m4", "m5"] },
  voice: { bot: "b1", at: 0, kind: "voice", action: "move", guild: "g1", channel: "v2", from: "v1", user: { id: "u2", name: "bo" }, member: { bot: false } },
  boost: { ...base, kind: "boost", boost: { count: 1, level: 1 }, message: { id: "m6" } },
  audit: {
    bot: "b1", at: 0, kind: "audit", guild: "g1", channel: null, user: { id: "u3", name: "" },
    entry: { id: "e1", action: "channelDelete", type: 12, user: "u3", target: "c7", reason: null, at: 0 },
  },
  speech: { ...base, kind: "speech", guild: "g1", channel: "v1", text: "add milk to the list", seconds: 1.8, language: "en", addressed: false },
  presence: {
    bot: "b1", at: 0, kind: "presence", guild: "g1", channel: null, user: { id: "u2", name: "" },
    presence: { status: "online", customStatus: "gg", activities: [{ type: "custom", name: "Custom Status", state: "gg" }] }, before: { status: "offline", customStatus: null, activities: [] },
  },
  authorized: { bot: "b1", at: 0, kind: "authorized", guild: null, channel: null, user: { id: "u2", name: "bo" }, scopes: ["identify", "guilds.join"], data: "g1" },
  recording: {
    bot: "b1", at: 0, kind: "recording", guild: "g1", channel: "v1", user: null,
    recording: { id: "vr_1", guild: "g1", channel: "v1", tracks: "mixed", seconds: 60, endedBy: "callEnded", startedAt: 0, expiresAt: 1, files: [{ name: "recording.ogg", contentType: "audio/ogg", size: 3, seconds: 60 }] },
  },
  twitch: {
    bot: "b1", at: 0, kind: "twitch", guild: null, channel: null, user: null, action: "online",
    streamer: { id: "141981764", login: "twitchdev", name: "TwitchDev", url: "https://www.twitch.tv/twitchdev" },
    stream: { id: "9001", type: "live", startedAt: 5, thumbnail: "https://static-cdn.jtvnw.net/previews-ttv/live_user_twitchdev-1280x720.jpg?t=0", title: "Building", game: "Software and Game Development" },
  },
  erlc: { bot: "b1", at: 0, kind: "erlc", guild: null, channel: null, user: null, server: { id: "srv1", name: "Tampa RP" }, entries: [{ type: "join", at: 5000, player: { name: "Ana", id: 10 } }] },
  feed: { kind: "feed", bot: "b1", at: 0, guild: null, channel: null, user: null, feed: { url: "https://example.com/feed" }, item: { id: "one", title: "News", link: "https://example.com/one", published: null, author: null, summary: "" } },
} satisfies Record<BotEvent["kind"], BotEvent>;

/** A host that records every call, over a real in-memory SQLite database. */
function fakeHost(overrides: { discord?: Partial<BotHost["discord"]>; ai?: BotHost["ai"] } = {}) {
  const db = new DatabaseSync(":memory:");
  const calls: unknown[][] = [];
  const logs: string[] = [];
  const record = (...call: unknown[]) => { calls.push(call); };
  const host: BotHost = {
    discord: {
      reply: async (event, message) => (record("reply", event.kind, message), { id: "r1" }),
      send: async (channel, message) => (record("send", channel, message), { id: "s1" }),
      edit: async (channel, id, message) => record("edit", channel, id, message),
      delete: async (channel, id) => record("delete", channel, id),
      deleteMessage: async (channel, id, options) => record("deleteMessage", channel, id, options),
      deleteMessages: async (channel, ids, options) => record("deleteMessages", channel, ids, options),
      dm: async (user, message) => (record("dm", user, message), { id: "d1" }),
      setNickname: async (guild, user, nick, options) => record("setNickname", guild, user, nick, options),
      react: async (channel, id, emoji) => record("react", channel, id, emoji),
      createThread: async (channel, options) => (record("createThread", channel, options), { id: "t1" }),
      createChannel: async options => (record("createChannel", options), { id: "c9" }),
      addMember: async (channel, user) => record("addMember", channel, user),
      authorizeLink: async options => (record("authorizeLink", options), { url: "https://discord.com/oauth2/authorize?client_id=1" }),
      addToServer: async (guild, user, options) => (record("addToServer", guild, user, options), { added: true }),
      removeMember: async (channel, user) => record("removeMember", channel, user),
      editThread: async (thread, edit) => record("editThread", thread, edit),
      deleteChannel: async channel => record("deleteChannel", channel),
      fetchMessages: async (channel, options) => (record("fetchMessages", channel, options), [{ id: "m1", content: "hi", author: { id: "u1", name: "ada", avatar: "https://cdn.discordapp.com/embed/avatars/0.png", bot: false }, at: 1 }]),
      setPermissions: async (channel, target, permissions) => record("setPermissions", channel, target, permissions),
      getChannel: async channel => (record("getChannel", channel), { id: channel, guild: "g1", name: "general", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 3, overwrites: [{ role: "g1", allow: [], deny: ["send"] }] }),
      editChannel: async (channel, edit, options) => record("editChannel", channel, edit, options),
      lockChannel: async (channel, options) => record("lockChannel", channel, options),
      unlockChannel: async (channel, options) => record("unlockChannel", channel, options),
      hideChannel: async (channel, options) => record("hideChannel", channel, options),
      unhideChannel: async (channel, options) => record("unhideChannel", channel, options),
      cloneChannel: async (channel, options) => (record("cloneChannel", channel, options), { id: "c10" }),
      kick: async (guild, user, options) => record("kick", guild, user, options),
      ban: async (guild, user, options) => record("ban", guild, user, options),
      unban: async (guild, user, options) => record("unban", guild, user, options),
      timeout: async (guild, user, until, options) => record("timeout", guild, user, until, options),
      addRole: async (guild, user, role, options) => record("addRole", guild, user, role, options),
      removeRole: async (guild, user, role, options) => record("removeRole", guild, user, role, options),
      createRole: async options => (record("createRole", options), { id: "r9" }),
      editRole: async (role, edit) => record("editRole", role, edit),
      deleteRole: async role => record("deleteRole", role),
      listRoles: async guild => (record("listRoles", guild), [{ id: "r9", name: "Verified", color: 0, position: 1, hoist: false, mentionable: false, managed: false, permissions: [] }]),
      botRole: async guild => (record("botRole", guild), null),
      getRole: async (guild, role) => (record("getRole", guild, role), role === "r404" ? null : { id: role, name: "Alerts", mentionable: true, managed: false }),
      fetchMember: async (guild, user) => (record("fetchMember", guild, user), user === "u404" ? null : { id: user, name: "ada", avatar: "https://cdn.discordapp.com/embed/avatars/0.png", bot: false, roles: ["r9"], joinedAt: 5 }),
      memberPermissions: async (guild, user, channel) => (record("memberPermissions", guild, user, channel), user === "u404" ? null : ["view", "kick"]),
      listChannels: async guild => (record("listChannels", guild), [{ id: "c1", guild: guild ?? "g1", name: "general", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] }]),
      moveMember: async (guild, user, channel, options) => record("moveMember", guild, user, channel, options),
      leaveServer: async guild => (record("leaveServer", guild), { left: true }),
      setServerCommands: async commands => (record("setServerCommands", commands), commands.map(command => `/mochi ${command.name}`)),
      setServerForms: async forms => record("setServerForms", forms),
      getServer: async guild => (record("getServer", guild), { id: guild ?? "g1", name: "Cafe", icon: null, owner: "u1", members: 42, online: 7, boosts: 3, level: 1, systemChannel: "c1", createdAt: 1 }),
      listMembers: async (guild, options) => (record("listMembers", guild, options), [{ id: "u1", name: "ada", avatar: "https://cdn.discordapp.com/embed/avatars/0.png", bot: false, roles: [], joinedAt: 5 }]),
      getPresence: async (user, guild) => (record("getPresence", user, guild), { status: "online", customStatus: "discord.gg/camel", activities: [{ type: "custom", name: "Custom Status", state: "discord.gg/camel" }] }),
      listInvites: async guild => (record("listInvites", guild), [{ code: "abc", inviter: "u1", channel: "c1", uses: 4, maxUses: 0, expiresAt: null, createdAt: 1 }]),
      fetchAuditLog: async (guild, options) => (record("fetchAuditLog", guild, options), []),
      pin: async (channel, id, options) => record("pin", channel, id, options),
      unpin: async (channel, id, options) => record("unpin", channel, id, options),
      listPins: async (channel, options) => (record("listPins", channel, options), []),
      listEmojis: async guild => (record("listEmojis", guild), []),
      createEmoji: async options => (record("createEmoji", { ...options, image: { bytes: options.image.data.byteLength, contentType: options.image.contentType } }),
        { id: "e1", name: options.name, animated: false, url: "https://cdn.discordapp.com/emojis/e1.png", mention: `<:${options.name}:e1>`, roles: [], available: true, mine: true }),
      deleteEmoji: async (emoji, options) => record("deleteEmoji", emoji, options),
      listStickers: async guild => (record("listStickers", guild), []),
      createSticker: async options => (record("createSticker", { ...options, image: { bytes: options.image.data.byteLength } }),
        { id: "st1", name: options.name, description: "", tags: options.tags, format: "png", url: "https://media.discordapp.net/stickers/st1.png", available: true, mine: true }),
      deleteSticker: async (sticker, options) => record("deleteSticker", sticker, options),
      listScheduledEvents: async guild => (record("listScheduledEvents", guild), []),
      createScheduledEvent: async options => (record("createScheduledEvent", options), { id: "ev1", guild: "g1", name: options.name, description: null, start: 1, end: null, channel: null, location: "here", status: "scheduled", creator: null, interested: 0, url: "https://discord.com/events/g1/ev1", mine: true }),
      editScheduledEvent: async (event, edit) => (record("editScheduledEvent", event, edit), { id: event, guild: "g1", name: "x", description: null, start: 1, end: null, channel: null, location: "here", status: "active", creator: null, interested: 0, url: "https://discord.com/events/g1/ev1", mine: true }),
      deleteScheduledEvent: async event => record("deleteScheduledEvent", event),
      ...overrides.discord,
    },
    sql: {
      exec: async (sql, params) => {
        const { changes, lastInsertRowid } = db.prepare(sql).run(...params);
        return { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) };
      },
      query: async (sql, params) => db.prepare(sql).all(...params) as SqlRow[],
      begin: async () => { record("begin"); db.exec("begin"); },
      commit: async () => { record("commit"); db.exec("commit"); },
      rollback: async () => { record("rollback"); db.exec("rollback"); },
    },
    games: { status: async query => (record("games", query), { online: false, players: { online: 0, max: 0 }, latencyMs: 0 }) },
    fetch: async (url, init) => (record("fetch", url, init), { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) }),
    ai: overrides.ai ?? (async request => (record("ai", request), { text: `echo: ${request.prompt}` })),
    transcribe: async (audio, options) => (record("transcribe", audio, options), { text: "heard", language: "en", seconds: audio.seconds ?? 1 }),
    images: { generate: async request => (record("image", request), { data: new Uint8Array([137, 80, 78, 71, request.images?.length ?? 0]), contentType: "image/png", width: 1024, height: 1024 }) },
    decide: async (request, options) => {
      record("decide", "items" in request ? request.items.length : 1, typeof options?.deadline);
      // Each noul answers yes when its state says "spam".
      const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: JSON.stringify(item.state).includes("spam") ? 0.99 : 0.01 }])) });
      return "items" in request ? { results: request.items.map(answer) } : answer(request);
    },
    schedule: { every: async (name, spec, data) => record("every", name, spec, data), at: async (name, when, data) => record("at", name, when, data), cancel: async name => record("cancel", name) },
    agent: {
      send: async (name, key, text, options) => (record("agent_send", name, key, text, options), { turn: "t1" }),
      stop: async (name, key) => record("agent_stop", name, key),
      reset: async (name, key) => record("agent_reset", name, key),
    },
    log: (level, message) => { logs.push(`${level}: ${message}`); },
  };
  return { host, db, calls, logs };
}

async function version(source: string, files: Record<string, string> = {}): Promise<BotVersion> {
  const { script, manifest } = await bundleBot({ "bot.ts": source, ...files }, "bot.ts", { pool });
  return { bot: "b1", version: 1, script, manifest, createdAt: 0 };
}
const run = (bot: BotVersion, event: BotEvent, host: BotHost, limits?: Parameters<typeof runEvent>[0]["limits"]) => runEvent({ version: bot, event, host, pool, ...(limits ? { limits } : {}) });

test("server commands and forms cross the prelude and bridge only for a dashboard manager's method", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    const commands = { access: "member", async run(_args, ctx) { return ctx.discord.setServerCommands([{ name: "rules", description: "Read rules" }]); } };
    const forms = { access: "member", async run(_args, ctx) { await ctx.discord.setServerForms({ ticket: { title: "Ticket", fields: [{ id: "question", label: "Question" }] } }); } };
    const direct = { access: "member", async run() { return tools.discord_set_server_commands({ commands: [], guild: "another-server" }); } };
    export const ui = { methods: { commands, forms }, data: { commands, forms, direct } };
    export default { async message(_event, ctx) { await ctx.discord.setServerCommands([]); } };
  `);
  for (const rights of ["owner", "manager", "member"] as const) for (const op of ["method", "data"] as const) {
    for (const name of ["commands", "forms"]) {
      const event = { ...events.page, at: Date.now(), op, name, call: { ...events.page.call, rights } };
      const { host, calls } = fakeHost();
      const outcome = await run(bot, event, host);
      const method = name === "commands" ? "setServerCommands" : "setServerForms";
      if (op === "method" && rights !== "member") {
        assert.equal(outcome.ok, true, outcome.error);
        assert.equal(calls[0]?.[0], method);
        if (name === "commands") assert.deepEqual(outcome.result, ["/mochi rules"]);
      } else {
        assert.equal(outcome.ok, false);
        assert.equal(outcome.error?.split("\n")[0], `Error: ${method} works only in a dashboard action a server manager runs (ui.methods).`);
        assert.deepEqual(calls, []);
      }
    }
  }
  for (const event of [events.message, { ...events.page, name: "direct", at: Date.now() }]) {
    const { host, calls } = fakeHost();
    const outcome = await run(bot, event, host);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error?.split("\n")[0], "Error: setServerCommands works only in a dashboard action a server manager runs (ui.methods).");
    assert.deepEqual(calls, []);
  }
});

test("image rendering via ctx.images.renderSvg and ctx.images.encodePng takes a tiny fraction of the CPU limit", { skip, timeout: 30_000 }, async () => {
  // Bots render cards and pixel art through the native ctx.images.renderSvg / ctx.images.encodePng bridge
  // rather than hand-written JS encoders, keeping guest CPU time well under the event budget.
  const bot = await version(`export default { async message(_event, ctx) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="560"><rect width="400" height="560" fill="#1e1f22"/><text x="24" y="64" font-family="sans-serif" font-size="32" fill="#ffffff">Card #1</text></svg>';
    const card = await ctx.images.renderSvg(svg, { width: 400, height: 560, name: "card.png" });
    const rgba = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < rgba.length; i += 4) { rgba[i] = 88; rgba[i + 1] = 101; rgba[i + 2] = 242; rgba[i + 3] = 255; }
    const badge = await ctx.images.encodePng({ width: 64, height: 64, rgba, name: "badge.png" });
    console.log(JSON.stringify({ card: [card.width, card.height], badge: [badge.width, badge.height] }));
  } };`);
  const { host } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(JSON.parse(outcome.logs[0]!.message), { card: [400, 560], badge: [64, 64] });
  assert.ok(outcome.cpuMs !== undefined && outcome.cpuMs < 700, `${outcome.cpuMs} ms of CPU`);
});

test("renderSvg paints a saved image and reports refused picture references to the bot", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><image width="2" height="2" href="' + event.message.content + '"/></svg>';
    await ctx.reply({ files: [await ctx.images.renderSvg(svg)] });
  } };`);
  const { host, calls } = fakeHost();
  const red = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
  host.images.asset = async name => name === "card" ? { bytes: red, contentType: "image/png" } : null;
  const render = (content: string) => run(bot, { ...events.message, message: { ...events.message.message, content } }, host);
  const ok = await render("asset:card");
  assert.ok(ok.ok, ok.error);
  const reply = calls.find(call => call[0] === "reply")?.[2] as { files: { data: Uint8Array; guild?: string }[] };
  assert.equal(reply.files[0].guild, undefined);
  const pixels = await sharp(reply.files[0].data).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...pixels], Array(4).fill([255, 0, 0, 255]).flat());

  host.images.assetNames = async () => ["card"];
  const missing = await render("asset:missing");
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /No saved image named missing\. This bot's saved images: card\./);
  const refused = await render("https://example.test/card.png");
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /renderSvg can't load pictures from example\.test\./);
});

test("one event serializes SVG renders and PNG encodes and shares its saved pictures", { skip, timeout: 30_000 }, async t => {
  const bot = await version(`export default { async message(_event, ctx) {
    const svg = '<svg><image href="asset:card"/></svg>';
    await Promise.all([ctx.images.renderSvg(svg), ctx.images.renderSvg(svg), ctx.images.renderSvg(svg), ctx.images.renderSvg(svg),
      ctx.images.encodePng({ width: 1, height: 1, rgba: new Uint8Array(4) })]);
  } };`);
  let active = 0, peak = 0, completed = 0, reads = 0;
  const draw = async () => {
    peak = Math.max(peak, ++active);
    await sleep(15);
    active--;
    completed++;
    return { data: Uint8Array.of(1), width: 1, height: 1 };
  };
  registerImageRenderer({ renderSvgToPng: draw, encodeRgbaToPng: draw });
  t.after(() => registerImageRenderer(null));
  const { host } = fakeHost();
  host.images.asset = async () => { reads++; return { bytes: Uint8Array.of(1), contentType: "image/png" }; };
  const outcome = await run(bot, events.message, host);
  assert.ok(outcome.ok, outcome.error);
  assert.deepEqual({ peak, completed, reads }, { peak: 1, completed: 5, reads: 1 });
});

test("renderSvg checks options and uploaded byte counts before reading pictures and marks storage failures", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) {
    let svg = '<svg><image href="asset:card"/></svg>';
    if (event.message.content === "upload") svg = svg.padEnd(262145, " ");
    await ctx.images.renderSvg(svg, event.message.content === "width" ? { width: 0 } : {});
  } };`);
  let reads = 0;
  const { host } = fakeHost();
  host.images.asset = async () => { reads++; throw new Error("internal storage detail"); };
  const render = (content: string) => run(bot, { ...events.message, message: { ...events.message.message, content } }, host);
  const badWidth = await render("width");
  assert.match(badWidth.error ?? "", /width must be an integer from 1 to 2048/);
  const tooBig = await render("upload");
  assert.match(tooBig.error ?? "", /svg is 262145 bytes; at most 262144 bytes \(256 KiB\)/);
  assert.equal(reads, 0);
  const unavailable = await render("storage");
  assert.match(unavailable.error ?? "", /couldn't read asset:card just now/);
  assert.doesNotMatch(unavailable.error ?? "", /internal storage detail/);
  assert.equal(unavailable.platform, true);
  assert.equal(reads, 1);
});

test("an event timeout aborts the render in progress and skips queued renders", { skip, timeout: 30_000 }, async t => {
  const bot = await version(`export default { async message(_event, ctx) {
    await Promise.all([ctx.images.renderSvg("<svg/>"), ctx.images.renderSvg("<svg/>")]);
  } };`);
  const signals: AbortSignal[] = [];
  registerImageRenderer({ renderSvgToPng: async (_svg, _options, internal) => {
    const signal = internal!.signal!;
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  t.after(() => registerImageRenderer(null));
  const outcome = await run(bot, events.message, fakeHost().host, { wallMs: 500, waitingWallMs: 500 });
  assert.equal(outcome.reason, "wall");
  assert.equal(signals.length, 1);
  assert.ok(signals[0].aborted);
});

test("the event clock waits for slow SVG renders and PNG encodes", { skip, timeout: 30_000 }, async t => {
  const bot = await version(`export default { async message(_event, ctx) {
    const card = await ctx.images.renderSvg("<svg/>");
    const badge = await ctx.images.encodePng({ width: 1, height: 1, rgba: new Uint8Array(4) });
    await ctx.reply({ files: [card, badge] });
  } };`);
  const draw = async () => {
    await sleep(800);
    return { data: Uint8Array.of(1), width: 1, height: 1 };
  };
  registerImageRenderer({ renderSvgToPng: draw, encodeRgbaToPng: draw });
  t.after(() => registerImageRenderer(null));
  const { host, calls } = fakeHost();
  const outcome = await run(bot, events.message, host, { wallMs: 400 });
  assert.ok(outcome.ok, outcome.error);
  assert.equal(calls.at(-1)?.[0], "reply");
});

test("cards made with server pictures keep their guild, while saved images and avatars can be read", { skip, timeout: 30_000 }, async t => {
  // renderSvg fetches Discord's default avatar from its CDN: answer here, not over the network.
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => String(input).startsWith("https://cdn.discordapp.com/")
    ? Promise.resolve(new Response(new Uint8Array(DEFAULT_AVATARS[3].bytes))) : realFetch(input, init));
  const bot = await version(`export const manifest = { manageExpressions: true }; export default { async message(event, ctx) {
    const bound = event.message.content === "server";
    const ref = bound ? "pic_" + "a".repeat(26) : "asset:card";
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><image width="2" height="2" href="' + ref
      + '"/><image width="1" height="1" href="https://cdn.discordapp.com/embed/avatars/3.png"/></svg>';
    const card = await ctx.images.renderSvg(svg);
    await ctx.reply({ files: [card] });
    const info = await ctx.files.info(card);
    if (!bound) {
      ctx.log((await ctx.files.read(card)).byteLength === info.size);
      await ctx.agent("cards").send("Save this card", { images: [card] });
      return;
    }
    await ctx.ai({ prompt: "Describe the card", images: [card] });
    for (const use of [
      () => ctx.agent("cards").send("Save this card", { images: [card] }),
      () => ctx.files.read(card),
      () => ctx.images.generate({ prompt: "Make it blue", images: [card] }),
      () => ctx.discord.createEmoji({ name: "card", image: card }),
      () => tools.images_render_svg({ handle: card.handle }),
      () => tools.images_encode_png({ handle: card.handle, width: 1, height: 1 }),
    ]) {
      try { await use(); ctx.log("unexpected success"); }
      catch (error) { ctx.log(error.message); }
    }
  } };`);
  const { host, calls } = fakeHost();
  host.images.takeFetch = () => true;
  host.images.asset = host.images.picture = async () => DEFAULT_AVATARS[0];
  const render = (content: string) => run(bot, { ...events.message, message: { ...events.message.message, content } }, host);
  const server = await render("server");
  assert.ok(server.ok, server.error);
  assert.equal(calls.filter(call => call[0] === "ai").length, 1);
  assert.equal(calls.filter(call => call[0] === "agent_send").length, 0);
  assert.deepEqual(server.logs.map(log => log.message), [
    ["images[0]", "ctx.agent().send"], ["the file", "ctx.files.read"], ["images[0]", "ctx.images.generate"], ["image", "an emoji or sticker"],
    ["svg", "ctx.images.renderSvg"], ["rgba", "ctx.images.encodePng"],
  ].map(([name, use]) => `${name} was drawn with a picture of this server (a pic_ id), so it can only be posted in this server or DMed to its members: ${use} can't take it.`));
  const other = await render("asset");
  assert.ok(other.ok, other.error);
  assert.equal(other.logs[0].message, "true");
  assert.equal(calls.filter(call => call[0] === "agent_send").length, 1);
  const replies = calls.filter(call => call[0] === "reply").map(call => call[2] as { files: { guild?: string }[] });
  assert.deepEqual(replies.map(reply => reply.files[0].guild), [events.message.guild, undefined]);
});

test("the prelude has no less-than sign, so v8-exec never runs it through its TypeScript stripper", () => {
  assert.ok(!PRELUDE.includes("<"));
});

test("message parent and actual everyone pings reach the bot; botRole crosses the bridge with an optional guild", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) {
    console.log(JSON.stringify(event));
    await ctx.discord.botRole();
    await ctx.discord.botRole("g2");
  } };`);
  const { host, calls } = fakeHost();
  const event: MessageEvent = { ...events.message, parent: "parent", message: { ...events.message.message, mentionsEveryone: true }, delivery: "hidden" };
  const outcome = await run(bot, event, host);
  assert.equal(outcome.ok, true, outcome.error);
  const shown = JSON.parse(outcome.logs[0]!.message);
  assert.equal(shown.parent, "parent");
  assert.equal(shown.message.mentionsEveryone, true);
  assert.equal(shown.delivery, undefined);
  assert.deepEqual(calls, [["botRole", undefined], ["botRole", "g2"]]);
});

test("ctx.commandPrefix is a frozen string and follows a shared-app bot's current name on each run", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        if (typeof ctx.commandPrefix !== "string" || !Object.isFrozen(ctx)) throw new Error("ctx must have a frozen string prefix");
        if (Reflect.set(ctx, "commandPrefix", "wrong")) throw new Error("commandPrefix must be read-only");
        await ctx.reply(ctx.commandPrefix);
      },
    };
  `);
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "b1", name: "mochi" });
  const discord = new DiscordBotHost({
    rest: new DiscordRest({ token: "t", baseUrl: "http://127.0.0.1:9" }), applicationId: "500000000000000001",
    directory, limiter: new SendLimiter(), event: events.message,
  });
  const { host, calls } = fakeHost();
  host.commandPrefix = () => discord.commandPrefix();
  const first = await run(bot, events.message, host);
  assert.equal(first.ok, true, first.error);
  await directory.upsertBot({ id: "b1", name: "pebble" });
  const renamed = await run(bot, events.message, host);
  assert.equal(renamed.ok, true, renamed.error);
  assert.deepEqual(calls, [["reply", "message", "mochi"], ["reply", "message", "pebble"]]);
});

test("a failed command prefix read warns and the handler still runs with an empty prefix", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) { await ctx.reply(JSON.stringify(ctx.commandPrefix)); } };`);
  const { host, calls, logs } = fakeHost();
  host.commandPrefix = async () => { throw new Error("database unavailable"); };
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [["reply", "message", '""']]);
  assert.equal(outcome.logs.length, 1);
  assert.equal(outcome.logs[0]!.level, "warn");
  assert.match(outcome.logs[0]!.message, /command prefix/);
  assert.deepEqual(logs, [`warn: ${outcome.logs[0]!.message}`]);
});

test("ctx.commandPrefix is empty on an own app, including through a user's install", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export const manifest = { commands: [{ name: "ping", description: "Pong" }] }; export default { async command(event, ctx) { await ctx.reply(JSON.stringify([typeof ctx.commandPrefix, ctx.commandPrefix])); } };`);
  const directory = new MemoryBotDirectory();
  await directory.createBot({ id: "b1", name: "mochi", app: "500000000000000002" });
  directory.bot = async () => { throw new Error("an own app must not read its profile"); };
  for (const context of [undefined, "user"] as const) {
    const event = { ...events.command, context };
    const discord = new DiscordBotHost({
      rest: new DiscordRest({ token: "t", baseUrl: "http://127.0.0.1:9" }), applicationId: "500000000000000002", ownApp: true,
      directory, limiter: new SendLimiter(), event,
    });
    const { host, calls } = fakeHost();
    host.commandPrefix = () => discord.commandPrefix();
    const outcome = await run(bot, event, host);
    assert.equal(outcome.ok, true, outcome.error);
    assert.deepEqual(calls, [["reply", "command", '["string",""]']]);
  }
});

test("DM commands survive the sandbox manifest schema (#408, #383)", { skip }, async () => {
  const command = { name: "ping", description: "Pong", dms: true };
  const source = (value: unknown) => `export const manifest = { commands: [${JSON.stringify(value)}] }; export default { command() {} };`;
  assert.deepEqual((await version(source(command))).manifest.commands, [command]);
  await assert.rejects(version(source({ ...command, dms: "yes" })), /Invalid manifest/);
  await assert.rejects(version(source({ ...command, requires: ["manageMessages"] })), /can't be used in DMs/);
});

test("a bundle with a manifest round-trips; imports reach only the bot's files", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    import { greet } from "./lib/greet";
    export const manifest = { commands: [{ name: "roll", description: "Roll a die", options: [{ name: "sides", description: "Sides", type: "integer" }] }], schedules: [{ name: "daily", every: "0 9 * * *" }, { name: "hourly", every: 3600000 }] };
    export default { async command(event: { name: string }, ctx: any) { await ctx.reply(greet(event.name)); } };
  `, { "lib/greet.ts": "export const greet = (name: string): string => `ran ${name}`;" });
  assert.deepEqual(bot.manifest, { commands: [{ name: "roll", description: "Roll a die", options: [{ name: "sides", description: "Sides", type: "integer" }] }], schedules: [{ name: "daily", every: "0 9 * * *" }, { name: "hourly", every: 3600000 }] });
  const { host, calls } = fakeHost();
  assert.equal((await run(bot, events.command, host)).ok, true);
  assert.deepEqual(calls, [["reply", "command", "ran roll"]]);

  await assert.rejects(bundleBot({ "bot.ts": `import fs from "node:fs"; export default { message() { fs; } };` }, "bot.ts", { pool }), /imports only its own files/);
  await assert.rejects(bundleBot({ "bot.ts": `export const manifest = { commands: [{ name: "Bad Name", description: "" }] }; export default { message() {} };` }, "bot.ts", { pool }), /Invalid manifest/);
  // Pro's 100 schedules fit the manifest; one more than the highest plan allows does not.
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `s${i}`, every: 60000 }));
  await bundleBot({ "bot.ts": `export const manifest = { schedules: ${JSON.stringify(many(100))} }; export default { schedule() {} };` }, "bot.ts", { pool });
  await assert.rejects(bundleBot({ "bot.ts": `export const manifest = { schedules: ${JSON.stringify(many(101))} }; export default { schedule() {} };` }, "bot.ts", { pool }), /Invalid manifest/);
  for (const schedules of [[{ name: "fast", every: 1000 }], [{ name: "x", every: "* * *" }], [{ name: "a", every: 60000 }, { name: "a", every: 120000 }]]) {
    await assert.rejects(bundleBot({ "bot.ts": `export const manifest = { schedules: ${JSON.stringify(schedules)} }; export default { schedule() {} };` }, "bot.ts", { pool }), /Invalid manifest/);
  }
  await assert.rejects(bundleBot({ "bot.ts": `export default { message() {`, }, "bot.ts", { pool }), /does not build/);
  await assert.rejects(bundleBot({ "bot.ts": `throw new Error("top level"); export default { message() {} };` }, "bot.ts", { pool }), /does not load:\nError: top level/);
  await assert.rejects(bundleBot({ "bot.ts": `export default {};` }, "bot.ts", { pool }), /no handlers/);
});

test("a command handler cannot silently lose its named manifest export", { skip }, async () => {
  const source = 'const manifest = { commands: [{ name: "hello", description: "Hello" }] }; export default { command() {} };';
  await assert.rejects(bundleBot({ "bot.ts": source }, "bot.ts", { pool }), /Missing manifest.*named manifest export/s);
  const fixed = await bundleBot({ "bot.ts": source.replace("const manifest", "export const manifest") }, "bot.ts", { pool });
  assert.deepEqual(fixed.manifest.commands?.map(command => command.name), ["hello"]);
});

test("a bundle names its handlers: the runtime's own, in their order", { skip, timeout: 30_000 }, async () => {
  const bundled = await bundleBot({ "bot.ts": `
    const helper = () => 1;
    export default { helper, async schedule() {}, label: "not a function", async message() {}, async interaction() {} };
  ` }, "bot.ts", { pool });
  assert.deepEqual(bundled.handlers, ["message", "interaction", "schedule"]);
  // Loading the script again (as a rollback does) reads the same.
  assert.deepEqual(await loadScript(bundled.script, { pool }), { manifest: {}, handlers: ["message", "interaction", "schedule"] });
  assert.deepEqual((await bundleBot({ "bot.ts": `export const manifest = {}; export default { async command() {} };` }, "bot.ts", { pool })).handlers, ["command"]);
  // Inherited methods count, as an event finds them.
  const dice = await bundleBot({ "bot.ts": `export const manifest = {}; class Dice { async command(event, ctx) { await ctx.reply("rolled"); } } export default new Dice();` }, "bot.ts", { pool });
  assert.deepEqual(dice.handlers, ["command"]);
  const { host, calls } = fakeHost();
  assert.equal((await run({ bot: "b1", version: 1, script: dice.script, manifest: dice.manifest, createdAt: 0 }, events.command, host)).ok, true);
  assert.deepEqual(calls, [["reply", "command", "rolled"]]);
  // Functions the runtime never calls are not handlers, and the error names them.
  await assert.rejects(bundleBot({ "bot.ts": `export default { helper() {}, messages() {} };` }, "bot.ts", { pool }), /no handlers.*\(it has `helper`, `messages`, which are not handlers\)/s);
  await assert.rejects(bundleBot({ "bot.ts": `export default { messsage() {} };` }, "bot.ts", { pool }), /\(it has `messsage`, which is not a handler\)/);
  await assert.rejects(bundleBot({ "bot.ts": `export default { label: "x" };` }, "bot.ts", { pool }), /or schedule$/);
});

test("each handler kind runs for its event, and a missing handler is a no-op", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = {};
    export default {
      async message(event, ctx) { await ctx.reply("message " + event.message.content); },
      async command(event, ctx) { await ctx.reply({ content: "command " + event.name + " " + event.options.sides + " " + JSON.stringify(event.interaction), ephemeral: true }); },
      async interaction(event, ctx) { await ctx.reply("interaction " + event.customId + " " + event.values.join()); },
    };
  `);
  const { host, calls } = fakeHost();
  // (A tool's event runs its tool, which this bot has none of: below; a page's, its ui export: tests/page-runtime.test.ts.)
  for (const event of Object.values(events).filter(event => event.kind !== "tool" && event.kind !== "page")) assert.equal((await run(bot, event, host)).ok, true, event.kind);
  // The interaction's token never reaches the bot.
  assert.deepEqual(calls, [
    ["reply", "message", "message hi <@b1>"],
    ["reply", "command", { content: `command roll 6 {"id":"i1"}`, ephemeral: true }],
    ["reply", "interaction", "interaction again x"],
  ]);
});

test("an alarm's event: once, both times and its data, without the host's claim", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default { async schedule(event, ctx) { ctx.log(JSON.stringify(event)); } };
  `);
  const { host } = fakeHost();
  const alarm: ScheduleEvent = { ...events.schedule, name: "remind", once: true, scheduledAt: 1_000, firedAt: 2_000, data: { who: "ana", n: [1, 2] }, claim: "secret-claim" };
  const outcome = await run(bot, alarm, host);
  assert.equal(outcome.ok, true, outcome.error);
  const { claim: _, ...seen } = alarm;
  assert.deepEqual(JSON.parse(outcome.logs[0].message), seen);
});

test("ctx calls round-trip through the host", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const sent = await ctx.discord.send("c2", { content: "hello", embeds: [{ title: "t" }] });
        await ctx.discord.edit(sent.id, "edited");
        await ctx.discord.delete(sent.id, "c2");
        await ctx.discord.react("👍");
        const response = await ctx.fetch("https://example.com/x", { method: "POST", headers: { a: "b" }, body: "{}" });
        const ai = await ctx.ai("ping");
        await ctx.schedule.every("tick", 60000);
        await ctx.schedule.every("tock", "0 9 * * *", { room: 1 });
        await ctx.schedule.at("remind", new Date(Date.UTC(2030, 0, 2, 3, 4, 5)), { note: "hi" });
        await ctx.schedule.at("later", "2030-01-02T03:04:05Z");
        await ctx.schedule.at("soon", 5000);
        await ctx.schedule.cancel("tick");
        await ctx.sql.exec("create table t (id integer primary key, name text, data blob, big integer)");
        const inserted = await ctx.sql.exec("insert into t (name, data, big) values (?, ?, ?)", "x", new Uint8Array([1, 2, 255]), 2n ** 40n);
        const [row] = await ctx.sql.query("select * from t where id = ?", inserted.lastInsertRowid);
        ctx.log("row", row.name, row.data instanceof Uint8Array ? [...row.data] : row.data, row.big);
        console.warn("careful");
        await ctx.reply([sent.id, response.status, response.ok, (await response.json()).url, ai.text, inserted.changes].join(" "));
      },
    };
  `);
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [
    ["send", "c2", { content: "hello", embeds: [{ title: "t" }] }],
    ["edit", "c1", "s1", "edited"],
    ["delete", "c2", "s1"],
    ["react", "c1", "m1", "👍"],
    ["fetch", "https://example.com/x", { method: "POST", headers: { a: "b" }, body: "{}", maxBytes: 20 * 1024 * 1024 }],
    ["ai", { prompt: "ping" }],
    ["every", "tick", 60000, undefined],
    ["every", "tock", "0 9 * * *", { room: 1 }],
    ["at", "remind", "2030-01-02T03:04:05.000Z", { note: "hi" }],
    ["at", "later", "2030-01-02T03:04:05Z", undefined],
    ["at", "soon", 5000, undefined],
    ["cancel", "tick"],
    ["reply", "message", "s1 201 true https://example.com/x echo: ping 1"],
  ]);
  assert.deepEqual(outcome.logs.map(({ level, message }) => [level, message]), [["info", "row x [1,2,255] 1099511627776"], ["warn", "careful"]]);
  assert.deepEqual(logs, ["info: row x [1,2,255] 1099511627776", "warn: careful"]);
  assert.ok(typeof outcome.cpuMs === "number" && outcome.wallMs >= 0);
});

test("ctx.fetch: a picture comes as a file of the event, never as text; the bot attaches it and shows it to ctx.ai (#362)", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const res = await ctx.fetch("https://scores.example/boards/Week%201.jpeg?x=1");
        const other = await ctx.fetch("https://scores.example/raw");
        ctx.log(JSON.stringify([res.body, res.file, other.file]));
        await ctx.ai({ prompt: "Read the scores", images: [res.file] });
        await ctx.reply({ content: "board", files: [res.file, { ...other.file, name: "raw.bin" }] });
      },
    };
  `);
  const { host, calls, logs } = fakeHost();
  // 600 KB of bytes that aren't UTF-8: as text they were over the sandbox's 1 MiB tool result.
  const jpeg = new Uint8Array(600_000).fill(0xff);
  host.fetch = async url => url.endsWith("/raw")
    ? { status: 200, headers: {} as Record<string, string>, body: "", bytes: new Uint8Array([1, 2, 3]) }
    : { status: 200, headers: { "content-type": "image/jpeg" }, body: "", bytes: jpeg };
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(JSON.parse(logs[0]!.slice("info: ".length)), [
    "", { handle: "file-1", name: "Week-1.jpeg", contentType: "image/jpeg", size: 600_000 }, { handle: "file-2", name: "raw.bin", contentType: "application/octet-stream", size: 3 },
  ]);
  const [ai, reply] = calls as [[string, any], [string, string, any]];
  assert.deepEqual([ai[0], ai[1].images[0].name, ai[1].images[0].contentType, ai[1].images[0].data.byteLength], ["ai", "Week-1.jpeg", "image/jpeg", 600_000]);
  assert.deepEqual(reply[2].files.map((file: any) => [file.name, file.contentType, file.data.byteLength]), [["Week-1.jpeg", "image/jpeg", 600_000], ["raw.bin", "application/octet-stream", 3]]);
  assert.deepEqual([fetchedName("https://x.example/a/cat.PNG", "image/png"), fetchedName("https://x.example/", "image/png"), fetchedName("https://x.example/photo.jpg", "image/webp"), fetchedName("https://x.example/f.rbxmx", "application/x-roblox")],
    ["cat.PNG", "file.png", "photo.webp", "f.rbxmx"]);
});

test("ctx.files: a fetched file's or an attachment's bytes and a picture's size reach the bot's code; mov and mkv attach (#509, #516)", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const res = await ctx.fetch("https://media.example/clip.mov");
        const bytes = await ctx.files.read(res.file);
        const photo = await ctx.files.read(event.message.attachments[0]);
        const sum = bytes.reduce((total, byte) => (total + byte) % 65521, 0);
        ctx.log(JSON.stringify([res.file, bytes.length, sum, photo.length, await ctx.files.info(event.message.attachments[0]),
          await ctx.files.info({ name: "own.gif", data: new Uint8Array([71, 73, 70, 56, 57, 97, 3, 0, 2, 0]) }), await ctx.files.info(res.file),
          [...await ctx.files.read(event.message.attachments[1])], await ctx.files.info(event.message.attachments[1])]));
        try { await ctx.files.read((await ctx.fetch("https://media.example/huge.mp4")).file); } catch (error) { ctx.log(error.message); }
        await ctx.reply({ content: "again", files: [res.file, { ...res.file, name: "copy.mkv" }] });
      },
    };
  `);
  const { host, calls, logs } = fakeHost();
  // Over one chunk (512 KiB) and the bridge's 1 MiB result: it comes back in parts.
  const clip = Uint8Array.from({ length: 1_300_000 }, (_, index) => (index * 7) % 256);
  const png = new Uint8Array(64);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0, 0, 0, 1, 0x2c]);
  host.fetch = async (url, init) => (calls.push(["fetch", url, init?.maxBytes]), url.endsWith(".mov") ? { status: 200, headers: { "content-type": "video/quicktime" }, body: "", bytes: clip }
    : url.endsWith(".mp4") ? { status: 200, headers: { "content-type": "video/mp4" }, body: "", bytes: new Uint8Array(9 * 1024 * 1024) }
    : url.endsWith("notes.txt") ? { status: 200, headers: { "content-type": "text/plain" }, body: "héllo" }
    : { status: 200, headers: { "content-type": "image/png" }, body: "", bytes: png });
  const event = { ...events.message, message: { ...events.message.message, attachments: [
    { id: "a1", name: "photo.png", url: "https://cdn.discordapp.com/attachments/1/2/photo.png", contentType: "image/png", size: 64 },
    { id: "a2", name: "notes.txt", url: "https://cdn.discordapp.com/attachments/1/3/notes.txt", contentType: "text/plain", size: 6 },
  ] } };
  const outcome = await run(bot, event, host);
  assert.equal(outcome.ok, true, outcome.error);
  const [file, length, sum, photo, info, own, video, text, notes] = JSON.parse(logs[0]!.slice("info: ".length));
  assert.deepEqual(file, { handle: "file-1", name: "clip.mov", contentType: "video/quicktime", size: 1_300_000 });
  assert.deepEqual([length, sum, photo], [1_300_000, clip.reduce((total, byte) => (total + byte) % 65521, 0), 64]);
  assert.deepEqual(info, { name: "photo.png", contentType: "image/png", size: 64, image: { format: "png", width: 512, height: 300 } });
  assert.deepEqual(own, { name: "own.gif", contentType: null, size: 10, image: { format: "gif", width: 3, height: 2 } });
  assert.deepEqual(video, { name: "clip.mov", contentType: "video/quicktime", size: 1_300_000 });
  assert.deepEqual([Buffer.from(text).toString(), notes], ["héllo", { name: "notes.txt", contentType: "text/plain", size: 6 }]);
  assert.match(logs[1]!, /9\.0 MiB; ctx\.files\.read takes 8 MiB at most/);
  const fetches = calls.filter(call => call[0] === "fetch");
  // Each fetch may bring no more than the event's files have room for: 20 MiB, less once they fill.
  assert.deepEqual(fetches.slice(0, 2).map(call => call[2]), [20 * 1024 * 1024, 20 * 1024 * 1024]);
  assert.deepEqual(fetches.map(call => call[1]), [
    "https://media.example/clip.mov", ...event.message.attachments.map(attachment => attachment.url), "https://media.example/huge.mp4",
  ]);
  const reply = calls.find(call => call[0] === "reply") as [string, string, any];
  assert.deepEqual(reply[2].files.map((file: any) => [file.name, file.data.byteLength]), [["clip.mov", 1_300_000], ["copy.mkv", 1_300_000]]);
});

test("ctx.files shares sequential and concurrent attachment fetches and retries failures in the same event", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const [sequential, concurrent, http, rejected] = event.message.attachments;
        const sequentialInfo = await ctx.files.info(sequential);
        ctx.log("sequential", sequentialInfo.size, [...await ctx.files.read(sequential)]);
        const [concurrentInfo, concurrentBytes] = await Promise.all([ctx.files.info(concurrent), ctx.files.read(concurrent)]);
        ctx.log("concurrent", concurrentInfo.size, [...concurrentBytes]);

        const failures = await Promise.allSettled([ctx.files.info(http), ctx.files.read(http)]);
        for (const failure of failures) ctx.log(failure.reason?.message ?? failure.status);
        ctx.log("HTTP retry", [...await ctx.files.read(http)]);

        try { await ctx.files.info(rejected); } catch (error) { ctx.log(error.message); }
        ctx.log("rejection retry", (await ctx.files.info(rejected)).size);
      },
    };
  `);
  const attachments = ["sequential.txt", "concurrent.txt", "http.txt", "rejected.txt"].map((name, index) => ({
    id: `a${index + 1}`, name, url: `https://cdn.discordapp.com/attachments/1/${index + 2}/${name}`, contentType: "text/plain", size: 2,
  }));
  const [sequential, concurrent, http, rejected] = attachments.map(attachment => attachment.url);
  const event = { ...events.message, message: { ...events.message.message, attachments } };
  const { host } = fakeHost();
  const fetched: string[] = [];
  host.fetch = async url => {
    const first = !fetched.includes(url);
    fetched.push(url);
    const headers = { "content-type": "text/plain" };
    if (first && url === http) return { status: 500, headers, body: "try again" };
    if (first && url === rejected) throw new Error("attachment fetch failed");
    return { status: 200, headers, body: "ok" };
  };
  const outcome = await run(bot, event, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(fetched, [sequential, concurrent, http, http, rejected, rejected]);
  assert.deepEqual(outcome.logs.map(log => log.message), [
    "sequential 2 [111,107]",
    "concurrent 2 [111,107]",
    "ctx.files.info: fetching http.txt answered HTTP 500",
    "ctx.files.read: fetching http.txt answered HTTP 500",
    "HTTP retry [111,107]",
    "attachment fetch failed",
    "rejection retry 2",
  ]);
});

test("ctx.files.read and ctx.reply round-trip ten 800 KiB images for Blind Ranking", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) {
    const files = [];
    for (const att of event.message.attachments) {
      const bytes = await ctx.files.read(att);
      files.push({ name: att.name, data: bytes, contentType: "image/png" });
    }
    await ctx.reply({ content: "ranked", files });
  } };`);
  const attachments = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), name: `rank-${i}.png`, url: `https://cdn.discordapp.com/attachments/1/${i}/rank-${i}.png`,
    contentType: "image/png", size: 800 * 1024,
  }));
  const images = new Map(attachments.map(({ url, size }, i) =>
    [url, Buffer.alloc(size, Buffer.from([i, 0, 127, 128, 255 - i]))]));
  const { host, calls } = fakeHost();
  host.fetch = async url => ({ status: 200, headers: { "content-type": "image/png" }, body: "", bytes: images.get(url)! });
  const outcome = await run(bot, { ...events.message, message: { ...events.message.message, attachments } }, host);
  assert.equal(outcome.ok, true, outcome.error);
  const reply = calls.find(call => call[0] === "reply")?.[2] as { content?: string; files?: Array<{ name: string; contentType?: string; data: Uint8Array }> } | undefined;
  assert.equal(reply?.content, "ranked");
  const replyFiles = reply?.files ?? [];
  assert.equal(replyFiles.length, attachments.length);
  for (const [i, { name, url, contentType }] of attachments.entries()) {
    const sent = replyFiles[i]!;
    assert.equal(sent.name, name);
    assert.equal(sent.contentType, contentType);
    assert.ok(images.get(url)!.equals(sent.data), `bytes differ for ${name}`);
  }
  assert.ok((outcome.cpuMs ?? 0) < 1_500, `round trip used ${outcome.cpuMs} metered CPU ms`);
});

test("threads, channels and history cross the bridge to the host; its refusals are the bot's to catch", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { channels: true, history: true };
    export default {
      async message(event, ctx) {
        const thread = await ctx.discord.createThread(event.channel, { name: "ticket-1", members: [event.user.id] });
        const channel = await ctx.discord.createChannel({ name: "ticket-1", roles: ["r1"], private: true });
        await ctx.discord.addMember(thread.id, "u2");
        await ctx.discord.removeMember(thread.id, "u2");
        await ctx.discord.editThread(thread.id, { archived: true });
        const page = await ctx.discord.fetchMessages(thread.id, { limit: 10 });
        await ctx.discord.deleteChannel(channel.id);
        try { await ctx.discord.createChannel({ name: "no" }); } catch (error) { ctx.log("caught", error.message); }
        await ctx.reply(page[0].content);
      },
    };
  `);
  assert.deepEqual([bot.manifest.channels, bot.manifest.history], [true, true]);
  let made = 0;
  const { host, calls, logs } = fakeHost({ discord: { createChannel: async options => { if (++made > 1) throw new Error("a bot keeps at most 50 channels"); calls.push(["createChannel", options]); return { id: "c9" }; } } });
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [
    ["createThread", "c1", { name: "ticket-1", members: ["u1"] }],
    ["createChannel", { name: "ticket-1", roles: ["r1"], private: true }],
    ["addMember", "t1", "u2"],
    ["removeMember", "t1", "u2"],
    ["editThread", "t1", { archived: true }],
    ["fetchMessages", "t1", { limit: 10 }],
    ["deleteChannel", "c9"],
    ["reply", "message", "hi"],
  ]);
  assert.deepEqual(logs, ["info: caught a bot keeps at most 50 channels"]);
});

test("a delete of someone else's message fails the same in a preview as live: the bot's catch sees one error, and so does its outcome", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        try { await ctx.discord.delete(event.message.id); } catch (error) { ctx.log("caught", error.name, error.message); }
        if (event.message.content === "uncaught") await ctx.discord.delete(event.message.id);
      },
    };
  `);
  const person = (content: string): MessageEvent => ({
    kind: "message", bot: "b1", guild: "100000000000000001", channel: "200000000000000001", user: { id: "300000000000000001", name: "ada" }, at: 0,
    message: { id: "900000000000000001", content, mentionsBot: true },
  });
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "b1", name: "mochi" });
  // Live refuses before it calls Discord (the ledger says the bot didn't send it), so its REST goes nowhere.
  const rest = new DiscordRest({ token: "t", baseUrl: "http://127.0.0.1:9" });
  const hosts = {
    live: (event: MessageEvent) => new DiscordBotHost({ rest, applicationId: "500000000000000001", directory, limiter: new SendLimiter(), event }),
    preview: (event: MessageEvent) => new RecordingDiscordHost(event),
  };
  const seen: Record<string, unknown> = {};
  for (const [name, make] of Object.entries(hosts)) {
    const deleting = (event: MessageEvent) => { const discord = make(event); return { delete: (channel: string, id: string) => discord.delete(channel, id) }; };
    const caught = fakeHost({ discord: deleting(person("hi")) });
    const ok = await run(bot, person("hi"), caught.host);
    const thrown = await run(bot, person("uncaught"), fakeHost({ discord: deleting(person("uncaught")) }).host);
    seen[name] = { ok: ok.ok, logs: caught.logs, uncaught: [thrown.ok, thrown.error] };
  }
  assert.deepEqual(seen.preview, seen.live);
  assert.deepEqual((seen.live as { logs: string[] }).logs, ["info: caught Error a bot can only delete its own messages"]);
});

test("getRole and pingRoles cross the prelude and bridge without a manifest capability", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const role = await ctx.discord.getRole(event.guild, "400000000000000001");
        const same = await ctx.discord.getRole(undefined, role.id);
        const gone = await ctx.discord.getRole(event.guild, "r404");
        ctx.log(role.name, same.mentionable, gone);
        const message = { content: "<@&" + role.id + "> Alert", pingRoles: [role.id] };
        await ctx.reply(message);
        const sent = await ctx.discord.send(event.channel, message);
        await ctx.discord.edit(sent.id, message, event.channel);
      },
    };
  `);
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(bot.manifest.mentionRoles, undefined);
  assert.equal(bot.manifest.roles, undefined);
  const role = "400000000000000001";
  const message = { content: `<@&${role}> Alert`, pingRoles: [role] };
  assert.deepEqual(calls, [
    ["getRole", "g1", role], ["getRole", undefined, role], ["getRole", "g1", "r404"],
    ["reply", "message", message], ["send", "c1", message], ["edit", "c1", "s1", message],
  ]);
  assert.deepEqual(logs, ["info: Alerts true null"]);
});

test("moderation and roles cross the bridge to the host (a Date timeout as an ISO time); its refusals are the bot's to catch", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { moderation: true, roles: true, channels: true };
    export default {
      async message(event, ctx) {
        const g = event.guild;
        await ctx.discord.kick(g, "u2", { reason: "spam" });
        await ctx.discord.ban(g, "u3", { reason: "raid", deleteMessageSeconds: 3600 });
        await ctx.discord.unban(g, "u3");
        await ctx.discord.timeout(g, "u2", 600, { reason: "cool off" });
        await ctx.discord.timeout(g, "u2", new Date(Date.UTC(2030, 0, 1)));
        await ctx.discord.timeout(g, "u2", null);
        const role = await ctx.discord.createRole({ name: "Verified", color: 0x2ecc71, permissions: ["view", "send"] });
        await ctx.discord.addRole(g, event.user.id, role.id, { reason: "verified" });
        await ctx.discord.removeRole(g, event.user.id, role.id);
        await ctx.discord.editRole(role.id, { name: "Member" });
        const roles = await ctx.discord.listRoles(g);
        const member = await ctx.discord.fetchMember(g, event.user.id);
        const gone = await ctx.discord.fetchMember(g, "u404");
        await ctx.discord.setPermissions("c9", { role: role.id }, { allow: ["view"] });
        await ctx.discord.setPermissions("c9", { user: "u2" });
        await ctx.discord.deleteRole(role.id);
        try { await ctx.discord.ban(g, "u4"); } catch (error) { ctx.log("caught", error.message); }
        await ctx.reply(roles[0].name + " " + member.roles.join() + " " + gone);
      },
    };
  `);
  assert.deepEqual([bot.manifest.moderation, bot.manifest.roles], [true, true]);
  const { host, calls, logs } = fakeHost({ discord: { ban: async (guild, user, options) => { if (user === "u4") throw new Error("slow down"); calls.push(["ban", guild, user, options]); } } });
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  const g = events.message.guild;
  assert.deepEqual(calls, [
    ["kick", g, "u2", { reason: "spam" }],
    ["ban", g, "u3", { reason: "raid", deleteMessageSeconds: 3600 }],
    ["unban", g, "u3", {}],
    ["timeout", g, "u2", 600, { reason: "cool off" }],
    ["timeout", g, "u2", "2030-01-01T00:00:00.000Z", {}],
    ["timeout", g, "u2", null, {}],
    ["createRole", { name: "Verified", color: 0x2ecc71, permissions: ["view", "send"] }],
    ["addRole", g, "u1", "r9", { reason: "verified" }],
    ["removeRole", g, "u1", "r9", {}],
    ["editRole", "r9", { name: "Member" }],
    ["listRoles", g],
    ["fetchMember", g, "u1"],
    ["fetchMember", g, "u404"],
    ["setPermissions", "c9", { role: "r9" }, { allow: ["view"] }],
    ["setPermissions", "c9", { user: "u2" }, null],
    ["deleteRole", "r9"],
    ["reply", "message", "Verified r9 null"],
  ]);
  assert.deepEqual(logs, ["info: caught slow down"]);
});

test("reactions and members run their handlers; the manifest asks for each exactly when the bot has its handler", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { reactions: true, members: true, roles: true };
    export default {
      async reaction(event, ctx) {
        if (event.action === "add" && event.emoji === "✅") await ctx.discord.addRole(event.guild, event.user.id, "r9", { reason: "verified" });
        await ctx.reply(event.action + " " + event.emoji + " on " + event.message.id);
      },
      async member(event, ctx) {
        try { await ctx.reply("hi"); } catch (error) { ctx.log("caught", error.message); }
        await ctx.discord.send("c1", event.action + " " + event.user.name + " " + event.member.bot);
      },
    };
  `);
  assert.deepEqual([bot.manifest.reactions, bot.manifest.members], [true, true]);
  const { host, calls, logs } = fakeHost({ discord: { reply: async (event, message) => { if (event.kind === "member") throw new Error("a member event has nothing to reply to"); calls.push(["reply", event.kind, message]); return { id: "r1" }; } } });
  assert.equal((await run(bot, events.reaction, host)).ok, true);
  assert.equal((await run(bot, events.member, host)).ok, true);
  assert.deepEqual(calls, [
    ["addRole", "g1", "u1", "r9", { reason: "verified" }],
    ["reply", "reaction", "add ✅ on m9"],
    ["send", "c1", "join bo false"],
  ]);
  assert.deepEqual(logs, ["info: caught a member event has nothing to reply to"]);
  // Both or neither; but `members` alone reads (listMembers).
  await assert.rejects(bundleBot({ "bot.ts": "export default { reaction() {} };" }, "bot.ts", { pool }), /the reaction handler needs `reactions: true` in the manifest/);
  await assert.rejects(bundleBot({ "bot.ts": "export default { member() {} };" }, "bot.ts", { pool }), /the member handler needs `members: true` in the manifest/);
  assert.equal((await bundleBot({ "bot.ts": "export const manifest = { members: true }; export default { message() {} };" }, "bot.ts", { pool })).manifest.members, true);
});

test("voice, boosts and audit entries run their handlers; servers, members, invites and the audit log are read through the host", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { voice: true, boosts: true, audit: true, members: true, invites: true };
    export default {
      async voice(event, ctx) {
        try { await ctx.reply("hi"); } catch (error) { ctx.log("caught", error.message); }
        await ctx.discord.send("c1", event.action + " " + event.user.name + " " + event.from + "->" + event.channel);
      },
      async boost(event, ctx) {
        const server = await ctx.discord.getServer();
        await ctx.reply("thanks " + event.user.name + " x" + event.boost.count + " level " + event.boost.level + ": " + server.boosts + " boosts, " + server.members + " members");
      },
      async audit(event, ctx) {
        const recent = await ctx.discord.fetchAuditLog(event.guild, { action: event.entry.action, user: event.entry.user, limit: 10 });
        const members = await ctx.discord.listMembers(undefined, { limit: 2 });
        const invites = await ctx.discord.listInvites();
        await ctx.discord.send("c1", event.entry.action + " by " + event.user.id + " on " + event.entry.target + "; " + recent.length + " " + members[0].avatar + " " + invites[0].uses);
      },
    };
  `);
  assert.deepEqual([bot.manifest.voice, bot.manifest.boosts, bot.manifest.audit, bot.manifest.invites], [true, true, true, true]);
  const { host, calls, logs } = fakeHost({ discord: { reply: async (event, message) => {
    if (event.kind === "voice") throw new Error("a voice event has nothing to reply to");
    calls.push(["reply", event.kind, message]);
    return { id: "r1" };
  } } });
  for (const kind of ["voice", "boost", "audit"] as const) assert.equal((await run(bot, events[kind], host)).ok, true, kind);
  assert.deepEqual(calls, [
    ["send", "c1", "move bo v1->v2"],
    ["getServer", null],
    ["reply", "boost", "thanks ada x1 level 1: 3 boosts, 42 members"],
    ["fetchAuditLog", "g1", { action: "channelDelete", user: "u3", limit: 10 }],
    ["listMembers", null, { limit: 2 }],
    ["listInvites", null],
    ["send", "c1", "channelDelete by u3 on c7; 0 https://cdn.discordapp.com/embed/avatars/0.png 4"],
  ]);
  assert.deepEqual(logs, ["info: caught a voice event has nothing to reply to"]);
  await assert.rejects(bundleBot({ "bot.ts": "export default { voice() {} };" }, "bot.ts", { pool }), /the voice handler needs `voice: true` in the manifest/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { boosts: true }; export default { message() {} };" }, "bot.ts", { pool }), /manifest.boosts: true needs a boost handler/);
  await assert.rejects(bundleBot({ "bot.ts": "export default { audit() {} };" }, "bot.ts", { pool }), /the audit handler needs `audit: true` in the manifest/);
});

test("a presence event runs the presence handler; ctx.discord.getPresence reads through the host", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { presence: true };
    export default {
      async presence(event, ctx) {
        try { await ctx.reply("hi"); } catch (error) { ctx.log("caught", error.message); }
        const now = await ctx.discord.getPresence(event.user.id);
        await ctx.discord.send("c1", event.before.status + "->" + event.presence.status + " " + event.presence.customStatus + " " + now.activities[0].state);
      },
    };`);
  assert.equal(bot.manifest.presence, true);
  const { host, calls, logs } = fakeHost({ discord: { reply: async (event) => { throw new Error(`a ${event.kind} event has nothing to reply to`); } } });
  assert.equal((await run(bot, events.presence, host)).ok, true);
  assert.deepEqual(calls, [["getPresence", "u2", null], ["send", "c1", "offline->online gg discord.gg/camel"]]);
  assert.deepEqual(logs, ["info: caught a presence event has nothing to reply to"]);
  // The handler needs the flag; the flag alone reads (getPresence).
  await assert.rejects(bundleBot({ "bot.ts": "export default { presence() {} };" }, "bot.ts", { pool }), /the presence handler needs `presence: true` in the manifest/);
  assert.equal((await bundleBot({ "bot.ts": "export const manifest = { presence: true }; export default { message() {} };" }, "bot.ts", { pool })).manifest.presence, true);
});

test("a speech event (a transcript) reaches the speech handler; ctx.voice joins, stops and leaves through the host, or says it isn't available", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { listen: true };
    export default {
      async speech(event, ctx) {
        await ctx.voice.join("v9");
        await ctx.voice.join();
        if (await ctx.voice.channelOf(event.user.id) !== "v7") throw new Error("channelOf");
        await ctx.voice.channelOf("u2", "g2");
        await ctx.voice.stop();
        await ctx.reply(event.user.name + ": " + event.text + " (" + event.seconds + " s, " + event.language + ")");
        await ctx.voice.leave();
        await ctx.voice.leave("g2");
      },
    };`);
  assert.equal(bot.manifest.listen, true);
  const { host, calls } = fakeHost();
  const voice: NonNullable<BotHost["voice"]> = {
    join: async channel => (calls.push(["voice_join", channel]), { channel: channel ?? "v7", guild: "g1" }),
    channelOf: async (user, guild) => (calls.push(["voice_channel_of", user, guild]), "v7"),
    leave: async guild => (calls.push(["voice_leave", guild]), { left: true }),
    stop: async guild => (calls.push(["voice_stop", guild]), { stopped: true }),
    list: async () => (calls.push(["voice_list"]), []),
    say: async (text, options) => (calls.push(["voice_say", text, options]), { queued: 0 }),
    prompt: async (instructions, options) => (calls.push(["voice_prompt", instructions, options]), { queued: 0 }),
    play: async (source, options) => (calls.push(["voice_play", source, options]), { track: "au_1", position: 0 }),
    audio: async options => (calls.push(["voice_audio", options]), { playing: null, queue: [], volume: 0.5, paused: false }),
  };
  const outcome = await run(bot, events.speech, { ...host, voice });
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [["voice_join", "v9"], ["voice_join", null], ["voice_channel_of", events.speech.user.id, null], ["voice_channel_of", "u2", "g2"], ["voice_stop", null], ["reply", "speech", "ada: add milk to the list (1.8 s, en)"], ["voice_leave", null], ["voice_leave", "g2"]]);
  // Where listening is off, the host has no voice.
  const off = await run(bot, events.speech, fakeHost().host);
  assert.equal(off.ok, false);
  assert.match(off.error ?? "", /Voice calls are turned off on this camel-bots server \(VOICE isn't on\)/);
  // Released code that still calls what realtime voice removed fails saying what to do instead (bundling refuses it).
  const old = await version(`export const manifest = { listen: true }; export default { async speech(event, ctx) { await ctx.voice["converse"](event); } };`);
  const conversed = await run(old, events.speech, { ...fakeHost().host, voice });
  assert.equal(conversed.ok, false);
  assert.match(conversed.error ?? "", /ctx\.voice\.converse was removed: voice calls are realtime now/);
  // ctx.voice.say is back (#440): it bundles.
  assert.equal((await version("export const manifest = { listen: true, speak: true }; export default { async command(e, ctx) { await ctx.voice.say('hi'); } };")).manifest.speak, true);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { listen: true }; export default { speech: (e, ctx) => ctx.voice.converse(e) };" }, "bot.ts", { pool }), (error: BundleError) => /ctx\.voice\.converse was removed/.test(error.problems[0]!.message));
  for (const key of ["voiceReplies: \"both\"", "speechEvents: \"addressed\"", "followUpSeconds: 10"]) {
    await assert.rejects(bundleBot({ "bot.ts": `export const manifest = { listen: true, ${key} }; export default { speech() {} };` }, "bot.ts", { pool }), (error: BundleError) => /was removed: voice calls are realtime now/.test(error.problems[0]!.message), key);
  }
  // A speech handler needs listen; listening only needs a speech handler (what it hears goes nowhere else), talking
  // doesn't (its voice model answers); speak needs listen.
  await assert.rejects(bundleBot({ "bot.ts": "export default { speech() {} };" }, "bot.ts", { pool }), /the speech handler needs `listen: true` in the manifest/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { listen: true }; export default { command() {} };" }, "bot.ts", { pool }), /manifest.listen: true needs a speech handler \(or `speak: true`/);
  assert.equal((await version("export const manifest = { listen: true, speak: true }; export default { command() {} };")).manifest.speak, true);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { speak: true }; export default { message() {} };" }, "bot.ts", { pool }), /manifest.speak: true needs `listen: true`/);
  // Recording: recordVoice needs listen, and is reason enough to listen; the recording handler needs recordVoice.
  assert.equal((await version("export const manifest = { listen: true, recordVoice: true }; export default { command() {} };")).manifest.recordVoice, true);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { recordVoice: true }; export default { command() {} };" }, "bot.ts", { pool }), /manifest.recordVoice: true needs `listen: true`/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { listen: true, speak: true }; export default { recording() {} };" }, "bot.ts", { pool }), /the recording handler needs `recordVoice: true` in the manifest/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { listen: true, playAudio: true }; export default { speech() {} };" }, "bot.ts", { pool }), /manifest.playAudio: true needs `speak: true`/);
});

test("a recording's files are its event's (attach, transcribe), fetched before the handler runs; ctx.voice.record reaches the host", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { listen: true, recordVoice: true };
    export default {
      async recording(event, ctx) {
        const [file] = event.recording.files;
        const heard = await ctx.transcribe(file, { language: "en" });
        await ctx.reply({ content: heard.text, files: event.recording.files });
        const started = await ctx.voice.record.start({ tracks: "speakers", maxMinutes: 5 });
        const again = await ctx.voice.record.get(event.recording.id);
        await ctx.discord.send("c1", { content: started.id + " " + again.files.map(f => f.handle ? "attached" : f.error).join(","), files: again.files });
        await ctx.voice.record.delete(event.recording.id);
      },
    };`);
  const { host, calls } = fakeHost();
  const bytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53]);
  const recording = events.recording.recording;
  const voice: NonNullable<BotHost["voice"]> = {
    join: async () => ({ channel: "v1", guild: "g1" }), channelOf: async () => null, leave: async () => ({ left: true }), stop: async () => ({ stopped: true }), list: async () => [],
    say: async () => ({ queued: 0 }), prompt: async () => ({ queued: 0 }), play: async () => ({ track: "au_1", position: 0 }),
    audio: async () => ({ playing: null, queue: [], volume: 0.5, paused: false }),
    record: {
      start: async (guild, options) => (calls.push(["record_start", guild, options]), { id: "vr_2", guild: "g1", channel: "v1", tracks: "speakers", maxMinutes: 5 }),
      stop: async () => recording,
      get: async id => (calls.push(["record_get", id]), recording),
      delete: async id => (calls.push(["record_delete", id]), { deleted: true }),
      file: async (id, name) => (calls.push(["record_file", id, name]), bytes),
    },
  };
  const outcome = await run(bot, events.recording, { ...host, voice, transcribe: async (audio, options) => (calls.push(["transcribe", audio, options]), { text: "hello there", language: "en", seconds: 60 }) });
  assert.equal(outcome.ok, true, outcome.error);
  const reply = calls.find(call => call[0] === "reply") as [string, string, { content: string; files: Array<{ name: string; data: Uint8Array }> }];
  assert.equal(reply[2].content, "hello there");
  assert.deepEqual(reply[2].files.map(file => [file.name, [...file.data]]), [["recording.ogg", [...bytes]]]);
  const transcribed = calls.find(call => call[0] === "transcribe")!;
  assert.deepEqual(transcribed[1], { data: bytes, name: "recording.ogg", contentType: "audio/ogg", seconds: 60 }, "the file's bytes, not a URL");
  assert.deepEqual(calls.filter(call => String(call[0]).startsWith("record_")).map(call => call.slice(0, 2)), [["record_file", "vr_1"], ["record_start", null], ["record_get", "vr_1"], ["record_file", "vr_1"], ["record_delete", "vr_1"]]);
  assert.deepEqual(calls.find(call => call[0] === "record_start")![2], { tracks: "speakers", maxMinutes: 5 });
  const sent = calls.find(call => call[0] === "send") as [string, string, { content: string }];
  assert.equal(sent[2].content, "vr_2 attached");
  // Where recording is off, ctx.voice.record says so.
  const { record: _record, ...without } = voice;
  const off = await run(bot, events.recording, { ...fakeHost().host, voice: without });
  assert.equal(off.ok, false);
  assert.match(off.error ?? "", /the attachment is a recording's file that wasn't fetched: Recording voice calls isn't available here/);
});

test("ctx.voice.say, prompt, play and audio reach the host, checked: text, URLs, files as bytes (#440, #548, #441)", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { listen: true, speak: true, playAudio: true };
    export default {
      async command(event, ctx) {
        await ctx.voice.say("The raid starts in five minutes.");
        await ctx.voice.say("Fire drill!", { interrupt: true, guild: "g2" });
        await ctx.voice.prompt("Welcome everyone who just joined.");
        await ctx.voice.play("https://example.com/theme.mp3", { title: "Theme", volume: 0.3 });
        await ctx.voice.play({ name: "chime.wav", data: new Uint8Array([82, 73, 70, 70]) }, { next: true });
        await ctx.voice.play({ url: "https://cdn.discordapp.com/attachments/1/2/song.mp3", name: "song.mp3" });
        await ctx.voice.audio.pause();
        await ctx.voice.audio.volume(0.8, "g2");
        const state = await ctx.voice.audio.state();
        for (const bad of [() => ctx.voice.play("http://example.com/a.mp3"), () => ctx.voice.play("not a url"), () => ctx.voice.say(""), () => ctx.voice.say("x".repeat(4001)), () => ctx.voice.audio.volume(2)]) {
          try { await bad(); throw new Error("not refused"); } catch (error) { if (error.message === "not refused") throw error; await ctx.reply(error.message.slice(0, 60)); }
        }
        await ctx.reply("volume " + state.volume);
        const card = await ctx.images.renderSvg('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><image width="2" height="2" href="pic_aaaaaaaaaaaaaaaaaaaaaaaaaa"/></svg>');
        try { await ctx.voice.play(card); } catch (error) { await ctx.reply(error.message); }
      },
    };`);
  const { host, calls } = fakeHost();
  host.images.picture = async () => DEFAULT_AVATARS[0];
  const voice: NonNullable<BotHost["voice"]> = {
    join: async () => ({ channel: "v1", guild: "g1" }), channelOf: async () => null, leave: async () => ({ left: true }), stop: async () => ({ stopped: true }), list: async () => [],
    say: async (text, options) => (calls.push(["voice_say", text, options]), { queued: 0 }),
    prompt: async (instructions, options) => (calls.push(["voice_prompt", instructions, options]), { queued: 1 }),
    play: async (source, options) => (calls.push(["voice_play", "bytes" in source ? Array.from(source.bytes) : source, options]), { track: "au_1", position: 0 }),
    audio: async options => (calls.push(["voice_audio", options]), { playing: null, queue: [], volume: 0.8, paused: true }),
  };
  const outcome = await run(bot, events.command, { ...host, voice });
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls.slice(0, 9), [
    ["voice_say", "The raid starts in five minutes.", { guild: null }],
    ["voice_say", "Fire drill!", { guild: "g2", interrupt: true }],
    ["voice_prompt", "Welcome everyone who just joined.", { guild: null }],
    ["voice_play", { url: "https://example.com/theme.mp3" }, { guild: null, title: "Theme", volume: 0.3 }],
    ["voice_play", [82, 73, 70, 70], { guild: null, next: true }],
    ["voice_play", { url: "https://cdn.discordapp.com/attachments/1/2/song.mp3" }, { guild: null }],
    ["voice_audio", { guild: null, action: "pause" }],
    ["voice_audio", { guild: "g2", volume: 0.8 }],
    ["voice_audio", { guild: null }],
  ]);
  const replies = calls.slice(9).map(call => call[2]);
  assert.match(String(replies[0]), /must be an https URL \(not http:/);
  assert.match(String(replies[1]), /must be an https URL/);
  assert.match(String(replies[2]), /text must say something/);
  assert.match(String(replies[3]), /ctx\.voice\.say takes 4000 at most/);
  assert.match(String(replies[4]), /volume must be a number from 0 to 1/);
  assert.equal(replies[5], "volume 0.8");
  assert.equal(replies[6], "source was drawn with a picture of this server (a pic_ id), so it can only be posted in this server or DMed to its members: ctx.voice.play can't take it.");
});

test("pins, emojis, stickers and scheduled events reach the host, an image's bytes fetched from Discord's CDN", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { pins: true, manageExpressions: true, scheduledEvents: true };
    export default {
      async message(event, ctx) {
        await ctx.discord.pin(event.message.id);
        await ctx.discord.unpin(event.message.id, "c2", { reason: "old" });
        await ctx.discord.listPins(undefined, { before: new Date(5000) });
        await ctx.discord.listEmojis();
        const emoji = await ctx.discord.createEmoji({ name: "party", image: "<a:party:123456789012345678>" });
        await ctx.discord.createEmoji({ name: "dot", image: { data: new Uint8Array([137, 80, 78, 71]), name: "dot.png" } });
        await ctx.discord.deleteEmoji(emoji.mention);
        await ctx.discord.createSticker({ name: "wave", tags: "wave", image: { id: "234567890123456789", name: "wave", format: "png", url: "https://media.discordapp.net/stickers/234567890123456789.png" } });
        await ctx.discord.deleteSticker("st1");
        await ctx.discord.listScheduledEvents("g1");
        const made = await ctx.discord.createScheduledEvent({ name: "Game night", start: new Date(86400000), location: "Room 2" });
        await ctx.discord.editScheduledEvent(made.id, { status: "active" });
        await ctx.discord.deleteScheduledEvent(made.id);
      },
    };
  `);
  const fetched: string[] = [];
  const { host, calls } = fakeHost();
  host.fetch = async url => (fetched.push(url), { status: 200, headers: { "content-type": "image/png" }, body: "", bytes: new Uint8Array([137, 80, 78, 71, 1]) });
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(fetched, ["https://cdn.discordapp.com/emojis/123456789012345678.gif", "https://media.discordapp.net/stickers/234567890123456789.png"]);
  assert.deepEqual(calls, [
    ["pin", "c1", "m1", {}],
    ["unpin", "c2", "m1", { reason: "old" }],
    ["listPins", "c1", { before: 5000 }],
    ["listEmojis", null],
    ["createEmoji", { name: "party", image: { bytes: 5, contentType: "image/png" } }],
    ["createEmoji", { name: "dot", image: { bytes: 4, contentType: undefined } }],
    ["deleteEmoji", "<:party:e1>", {}],
    ["createSticker", { name: "wave", tags: "wave", image: { bytes: 5 } }],
    ["deleteSticker", "st1", {}],
    ["listScheduledEvents", "g1"],
    ["createScheduledEvent", { name: "Game night", start: "1970-01-02T00:00:00.000Z", location: "Room 2" }],
    ["editScheduledEvent", "ev1", { status: "active" }],
    ["deleteScheduledEvent", "ev1"],
  ]);
});

test("any channel's settings, edits, locks, copies and deletes reach the host (manageChannels)", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { manageChannels: true };
    export default {
      async message(event, ctx) {
        const channel = await ctx.discord.getChannel(event.channel);
        await ctx.discord.editChannel(event.channel, { slowmode: 30, topic: null }, { reason: "raid" });
        await ctx.discord.lockChannel(event.channel, { reason: "raid" });
        await ctx.discord.unlockChannel(event.channel);
        await ctx.discord.hideChannel(event.channel);
        await ctx.discord.unhideChannel(event.channel, { reason: "over" });
        await ctx.discord.setPermissions(event.channel, { role: event.guild }, { deny: ["send"] }, { reason: "lock" });
        const copy = await ctx.discord.cloneChannel(event.channel, { reason: "nuke" });
        await ctx.discord.deleteChannel(event.channel, { reason: "nuke" });
        await ctx.discord.send(copy.id, channel.name + " " + channel.overwrites[0].deny.join());
      },
    };
  `);
  assert.equal(bot.manifest.manageChannels, true);
  const { host, calls } = fakeHost({ discord: { deleteChannel: async (channel, options) => { calls.push(["deleteChannel", channel, options]); } } });
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [
    ["getChannel", "c1"],
    ["editChannel", "c1", { slowmode: 30, topic: null }, { reason: "raid" }],
    ["lockChannel", "c1", { reason: "raid" }],
    ["unlockChannel", "c1", {}],
    ["hideChannel", "c1", {}],
    ["unhideChannel", "c1", { reason: "over" }],
    ["setPermissions", "c1", { role: "g1" }, { deny: ["send"] }],
    ["cloneChannel", "c1", { reason: "nuke" }],
    ["deleteChannel", "c1", { reason: "nuke" }],
    ["send", "c10", "general send"],
  ]);
});

test("discord.dm passes a timer's explicit guild and rejects guilds that are not snowflake strings", { skip, timeout: 30_000 }, async () => {
  const calls: unknown[][] = [];
  const { host } = fakeHost({ discord: { dm: async (...args) => { calls.push(args); return { id: "d1" }; } } });
  const bot = await version(`export default { async schedule(event, ctx) {
    await ctx.discord.dm("300000000000000001", "Alert", { guild: "100000000000000001" });
    for (const guild of [123, "invalid", null]) {
      try { await ctx.discord.dm("300000000000000001", "Alert", { guild }); }
      catch (error) { if (/guild must be a Discord id/.test(error.message)) continue; throw error; }
      throw new Error("invalid guild reached the host");
    }
  } };`);
  const outcome = await run(bot, events.schedule, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [["300000000000000001", "Alert", { guild: "100000000000000001" }]]);
});

test("edits and deletes run their handlers with `edits`; anyone's messages, DMs and nicknames reach the host", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { edits: true, messages: true, moderation: true };
    export default {
      async messageEdited(event, ctx) {
        await ctx.reply("now: " + event.message.content + " at " + event.message.editedAt);
        await ctx.discord.deleteMessage(event.message.id, undefined, { reason: "edited into spam" });
        const { id } = await ctx.discord.dm(event.user.id, "please don't");
        await ctx.discord.setNickname(event.guild, event.user.id, null);
        await ctx.discord.setNickname(event.guild, event.user.id, "calm", { reason: "x" });
        ctx.log("dm", id);
      },
      async messageDeleted(event, ctx) {
        await ctx.discord.deleteMessages(event.messages, "c9");
        await ctx.discord.send(event.channel, "deleted " + event.messages.join(",") + " " + event.user);
      },
    };
  `);
  assert.deepEqual([bot.manifest.edits, bot.manifest.messages], [true, true]);
  const { host, calls, logs } = fakeHost();
  const edited = await run(bot, events.messageEdited, host);
  assert.equal(edited.ok, true, edited.error);
  assert.equal((await run(bot, events.messageDeleted, host)).ok, true);
  assert.deepEqual(calls, [
    ["reply", "messageEdited", "now: fixed at 7"],
    ["deleteMessage", "c1", "m3", { reason: "edited into spam" }],
    ["dm", "u1", "please don't"],
    ["setNickname", "g1", "u1", null, {}],
    ["setNickname", "g1", "u1", "calm", { reason: "x" }],
    ["deleteMessages", "c9", ["m4", "m5"], {}],
    ["send", "c1", "deleted m4,m5 null"],
  ]);
  assert.deepEqual(logs, ["info: dm d1"]);
  // `edits` with either handler, or neither.
  await assert.rejects(bundleBot({ "bot.ts": "export default { messageDeleted() {} };" }, "bot.ts", { pool }), /the messageDeleted handler needs `edits: true` in the manifest/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { edits: true }; export default { message() {} };" }, "bot.ts", { pool }), /manifest.edits: true needs a messageEdited or messageDeleted handler/);
  const one = await bundleBot({ "bot.ts": "export const manifest = { edits: true }; export default { messageEdited() {} };" }, "bot.ts", { pool });
  assert.deepEqual(one.handlers, ["messageEdited"]);
});

test("manifest.hearBots: true or \"camel\", with a message handler; and the bot never sees an event's chain", { skip, timeout: 30_000 }, async () => {
  for (const hearBots of ["true", '"camel"', "false"]) {
    const built = await bundleBot({ "bot.ts": `export const manifest = { hearBots: ${hearBots} }; export default { message() {} };` }, "bot.ts", { pool });
    assert.equal(built.manifest.hearBots, JSON.parse(hearBots));
  }
  await assert.rejects(bundleBot({ "bot.ts": 'export const manifest = { hearBots: "all" }; export default { message() {} };' }, "bot.ts", { pool }), /hearBots/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { hearBots: true }; export default { command() {} };" }, "bot.ts", { pool }), /manifest.hearBots needs a message handler/);
  // Chatting in DMs with the camel app (dmChat) is people's DMs to the message handler: it needs one too.
  for (const dmChat of ["true", "false"]) {
    const built = await bundleBot({ "bot.ts": `export const manifest = { dmChat: ${dmChat} }; export default { message() {} };` }, "bot.ts", { pool });
    assert.equal(built.manifest.dmChat, JSON.parse(dmChat));
  }
  await assert.rejects(bundleBot({ "bot.ts": 'export const manifest = { dmChat: "yes" }; export default { message() {} };' }, "bot.ts", { pool }), /dmChat/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { dmChat: true }; export default { command() {} };" }, "bot.ts", { pool }), /manifest.dmChat needs a message handler/);
  assert.equal((await bundleBot({ "bot.ts": "export const manifest = { dmChat: false }; export default { command() {} };" }, "bot.ts", { pool })).manifest.dmChat, false);
  const bot = await version("export default { agent(event, ctx) { ctx.log(Object.keys(event).sort().join()); } };");
  const outcome = await run(bot, { kind: "agent", bot: "b", at: 0, guild: null, channel: "c1", user: null, agent: { name: "a", key: "k" }, turn: "t", phase: "done", text: "", messages: [], data: {}, delivery: "d", chain: 3 }, fakeHost().host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.doesNotMatch(outcome.logs[0]!.message, /chain|delivery/);
  assert.match(outcome.logs[0]!.message, /agent/);
});

test("server and shared SQL and kv use separate stores and transaction state", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { storage: "server", migrations: ["create table a (id integer)"], sharedMigrations: ["create table b (id integer)"] };
    export default { async message(event, ctx) {
      await ctx.kv.set("value", "server");
      await ctx.shared.kv.set("value", "shared");
      await ctx.sql.transaction(async () => {
        await ctx.kv.set("value", "changed");
        try {
          await ctx.shared.sql.transaction(async () => { await ctx.shared.kv.set("value", "undone"); throw new Error("rollback"); });
        } catch {}
      });
      await ctx.reply((await ctx.kv.get("value")) + ":" + (await ctx.shared.kv.get("value")));
    } };
  `);
  const server = fakeHost(), shared = fakeHost();
  server.host.shared = { sql: shared.host.sql };
  const outcome = await run(bot, events.message, server.host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(server.calls, [["begin"], ["commit"], ["reply", "message", "changed:shared"]]);
  assert.deepEqual(shared.calls, [["begin"], ["rollback"]]);
  server.db.close(); shared.db.close();
});

test("a handler stopped inside a shared transaction rolls it back", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) {
    await ctx.shared.sql.exec("create table n (v integer)");
    await ctx.shared.sql.transaction(async tx => { await tx.exec("insert into n values (1)"); for (;;) {} });
  } };`);
  const server = fakeHost(), shared = fakeHost();
  server.host.shared = { sql: shared.host.sql };
  const outcome = await run(bot, events.message, server.host, { cpuMs: 200 });
  assert.equal(outcome.reason, "cpu");
  assert.deepEqual({ ...shared.db.prepare("select count(*) as n from n").get() }, { n: 0 });
  assert.deepEqual(shared.calls, [["begin"], ["rollback"]]);
  server.db.close(); shared.db.close();
});

test("shared storage aliases the event database on older hosts", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) {
    await ctx.kv.set("value", 42);
    await ctx.reply(String(await ctx.shared.kv.get("value")));
  } };`);
  const { host, db, calls } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [["reply", "message", "42"]]);
  db.close();
});

test("a transaction commits, and rolls back when its function throws", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        await ctx.sql.exec("create table if not exists n (v integer)");
        await ctx.sql.transaction(async tx => { await tx.exec("insert into n values (1)"); });
        try {
          await ctx.sql.transaction(async tx => { await tx.exec("insert into n values (2)"); throw new Error("no"); });
        } catch (error) { ctx.log("caught", error.message); }
        const rows = await ctx.sql.query("select v from n");
        await ctx.reply(rows.map(row => row.v).join());
      },
    };
  `);
  const { host, calls } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [["begin"], ["commit"], ["begin"], ["rollback"], ["reply", "message", "1"]]);
  assert.equal(outcome.logs[0].message, "caught no");
});

test("transactions nest: an inner one's throw undoes only its writes; one started side by side is refused; a handler stopped inside both rolls back both", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = {};
    export default {
      async message(event, ctx) {
        await ctx.sql.exec("create table if not exists n (v integer)");
        await ctx.sql.transaction(async tx => {
          await tx.exec("insert into n values (1)");
          try {
            await ctx.sql.transaction(async inner => { await inner.exec("insert into n values (2)"); throw new Error("inner"); });
          } catch (error) { ctx.log("caught", error.message); }
          await ctx.sql.transaction(async inner => { await inner.exec("insert into n values (3)"); });
        });
        // Side by side: the second is refused at once; the first, awaited, commits.
        const [first, second] = await Promise.allSettled([
          ctx.sql.transaction(async tx => { await tx.exec("insert into n values (4)"); }),
          ctx.sql.transaction(async tx => { await tx.exec("insert into n values (5)"); }),
        ]);
        ctx.log(first.status, second.status, second.reason?.message);
        const rows = await ctx.sql.query("select v from n order by v");
        await ctx.reply(rows.map(row => row.v).join());
      },
      async command(event, ctx) {
        await ctx.sql.exec("create table if not exists n (v integer)");
        await ctx.sql.transaction(async () => ctx.sql.transaction(async tx => { await tx.exec("insert into n values (9)"); for (;;) {} }));
      },
    };
  `);
  const { host, calls } = nesting();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(outcome.logs.map(log => log.message), ["caught inner", "fulfilled rejected ctx.sql.transaction: two started side by side (a Promise.all?): run them one after another, each awaited"]);
  assert.deepEqual(calls.at(-1), ["reply", "message", "1,3,4"]);
  const stopped = nesting();
  assert.equal((await run(bot, events.command, stopped.host, { cpuMs: 200 })).reason, "cpu");
  assert.deepEqual({ ...stopped.db.prepare("select count(*) as n from n").get() }, { n: 0 });
});

/** Savepoints, as the bot's database keeps them (src/storage/workerd-store.ts), each ended by its depth. */
function nesting() {
  const made = fakeHost();
  let depth = 0;
  made.host.sql.begin = async () => { made.db.exec(`savepoint s${depth++}`); return depth; };
  made.host.sql.commit = async (at = depth) => { if (at !== depth) throw new Error("out of order"); made.db.exec(`release s${--depth}`); };
  made.host.sql.rollback = async (at = depth) => { depth = at - 1; made.db.exec(`rollback to s${depth}; release s${depth}`); };
  return made;
}

test("transactions on the bot's real database: a guarded part with a transaction left running fails the event loudly, never losing another part's writes in silence", { skip, timeout: 30_000 }, async () => {
  // As lib/core/guard.ts: each module's part in a transaction, a throw logged and swallowed.
  const guarded = (moduleA: string) => version(`
    export const manifest = {};
    export default {
      async message(event, ctx) {
        await ctx.sql.exec("create table if not exists n (v text primary key not null)");
        const isolated = async fn => { try { await ctx.sql.transaction(fn); } catch (error) { ctx.log("guard caught: " + error.message); } };
        await isolated(async () => { ${moduleA} });
        await isolated(async () => { await ctx.sql.exec("insert into n values ('B')"); });
        await ctx.sql.exec("insert into n values ('after')");
        await ctx.reply("done");
      },
    };`);
  const runOn = async (bot: BotVersion) => {
    const shard = `savepoints-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const client = await pool.client();
    const db = new WorkerdBotDatabase(shard, client);
    try {
      await db.beginEvent();
      const { host } = fakeHost();
      host.sql = db.sql;
      const outcome = await run(bot, events.message, host);
      try {
        if (outcome.ok) await db.commitEvent();
        else db.abortEvent();
      } catch { db.abortEvent(); }
      let kept: unknown[] = [];
      await db.beginEvent();
      try { kept = (await db.query("select v from n order by v", [])).map(row => row.v); } catch { kept = []; } finally { db.abortEvent(); }
      return { outcome, kept };
    } finally { await db.close(); await client.wipeShard(shard).catch(() => {}); }
  };
  // A's own transactions awaited one after another, then it throws: A undone, B and the rest kept.
  const sequential = await runOn(await guarded(`
    await ctx.sql.exec("insert into n values ('A before')");
    await ctx.sql.transaction(async tx => { await tx.exec("insert into n values ('A1')"); });
    throw new Error("A broke");`));
  assert.equal(sequential.outcome.ok, true, sequential.outcome.error);
  assert.deepEqual(sequential.kept, ["B", "after"]);
  // A's two side by side (the review's proof): the second refused, the first left running as A's guard ends. Its
  // savepoint is undone with the guard's; what it does next lands out of order, so the event fails and keeps nothing.
  const sideBySide = await runOn(await guarded(`
    await ctx.sql.exec("insert into n values ('A before')");
    await Promise.all([
      ctx.sql.transaction(async tx => { await tx.exec("insert into n values ('A1')"); }),
      ctx.sql.transaction(async tx => { await tx.query("select 1"); await tx.query("select 2"); await tx.exec("insert into n values ('A2')"); }),
    ]);`));
  assert.equal(sideBySide.outcome.ok, false);
  assert.match(sideBySide.outcome.error!, /a transaction ended out of order \(two ran side by side, or one wasn't awaited\), so this event's writes are undone/);
  assert.deepEqual(sideBySide.kept, []);
});

test("SQL statements reach the host one at a time, in the order the bot made them", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        await ctx.sql.exec("create table n (v integer)");
        await ctx.sql.transaction(tx => Promise.all([1, 2, 3, 4, 5].map(v => tx.exec("insert into n values (?)", v))));
        const [, rows] = await Promise.all([ctx.sql.exec("insert into n values (6)"), ctx.sql.query("select v from n order by rowid")]);
        await ctx.reply(rows.map(row => row.v).join());
      },
    };
  `);
  const { host, calls } = fakeHost();
  // The first statements are the slowest: without serializing, later ones would overtake them, or overlap.
  const exec = host.sql.exec;
  let running = 0, overlapped = false;
  host.sql.exec = async (sql, params) => {
    overlapped ||= running++ > 0;
    await sleep(params[0] === undefined ? 0 : 30 - 5 * Number(params[0]));
    try { return await exec(sql, params); } finally { running--; }
  };
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(overlapped, false);
  assert.deepEqual(calls.at(-1), ["reply", "message", "1,2,3,4,5,6"]);
});

test("an event may make 1,000 ctx calls", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        for (let i = 0; i < 600; i++) await ctx.kv.set("k" + i, i);
        await ctx.reply(String((await ctx.kv.list("k")).length));
        try { for (;;) await ctx.kv.get("k1"); } catch (error) { ctx.log(error.message); }
      },
    };
  `);
  const { host, calls } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [["reply", "message", "600"]]);
  assert.deepEqual(outcome.logs.map(log => log.message), ["Codemode tool call limit exceeded"]);
});

test("a handler stopped mid-transaction is rolled back", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        await ctx.sql.exec("create table n (v integer)");
        await ctx.sql.transaction(async tx => { await tx.exec("insert into n values (1)"); for (;;) {} });
      },
    };
  `);
  const { host, db } = fakeHost();
  const outcome = await run(bot, events.message, host, { cpuMs: 200 });
  assert.equal(outcome.reason, "cpu");
  assert.deepEqual({ ...db.prepare("select count(*) as n from n").get() }, { n: 0 });
});

test("SQL a handler left queued when a limit stopped it never runs; its event ends once the statement running has, then rolls back", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = {};
    export default {
      // The reply lets the statements out of the sandbox before it spins.
      async message(event, ctx) {
        ctx.sql.query("select 'slow'");
        ctx.sql.exec("insert into n values (1)");
        await ctx.reply("on it");
        for (;;) {}
      },
      async command(event, ctx) {
        await ctx.sql.transaction(tx => Promise.all([tx.query("select 'slow'"), tx.exec("insert into n values (2)")]));
      },
    };
  `);
  for (const [event, limits, reason, expected] of [
    [events.message, { cpuMs: 200 }, "cpu", ["query", "query done", "ended"]],
    [events.command, { wallMs: 300 }, "wall", ["begin", "query", "query done", "rollback", "ended"]],
  ] as const) {
    const { host, db } = fakeHost();
    db.exec("create table n (v integer)");
    // The bot's database outlives the event (BotDatabase): a statement run after it would land in the bot's next event.
    const order: string[] = [];
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const { exec, query, begin, rollback } = host.sql;
    host.sql.exec = async (sql, params) => { order.push(sql); return exec(sql, params); };
    host.sql.query = async (sql, params) => { order.push("query"); await released; order.push("query done"); return query(sql, params); };
    host.sql.begin = async () => { order.push("begin"); await begin(); };
    host.sql.rollback = async () => { order.push("rollback"); await rollback(); };
    // The query finishes only once the guest is gone, so the insert behind it is still queued when the handler stops.
    const watched: CodeExecutor = {
      open() {
        const guest = pool.open();
        return {
          get dispatched() { return guest.dispatched; },
          send: message => guest.send(message),
          listen: (onMessage, onClose) => guest.listen(onMessage, onClose),
          end() { guest.end(); setImmediate(release); },
        };
      },
    };
    const outcome = await runEvent({ version: bot, event, host, limits, pool: watched });
    order.push("ended");
    await released;
    await sleep(20);
    assert.equal(outcome.reason, reason, outcome.error);
    assert.deepEqual(order, expected);
    assert.deepEqual({ ...db.prepare("select count(*) as n from n").get() }, { n: 0 });
  }
});

test("kv: get, set, delete and list over the bot's database, with JSON values", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const before = await ctx.kv.get("count");
        await ctx.kv.set("count", (before ?? 0) + 1);
        await ctx.kv.set("user:1", { name: "ada", tags: ["a"] });
        await ctx.kv.set("user:2", "bob");
        await ctx.kv.set("other", true);
        await ctx.kv.delete("user:2");
        await ctx.reply(JSON.stringify({ before: before ?? null, count: await ctx.kv.get("count"), users: await ctx.kv.list("user:"), missing: await ctx.kv.get("nope") ?? null }));
      },
    };
  `);
  const { host, calls, db } = fakeHost();
  assert.equal((await run(bot, events.message, host)).ok, true);
  assert.equal((await run(bot, events.message, host)).ok, true);
  assert.deepEqual(calls.map(call => JSON.parse(call[2] as string)), [
    { before: null, count: 1, users: [{ key: "user:1", value: { name: "ada", tags: ["a"] } }], missing: null },
    { before: 1, count: 2, users: [{ key: "user:1", value: { name: "ada", tags: ["a"] } }], missing: null },
  ]);
  assert.deepEqual({ ...db.prepare("select value from kv where key = 'count'").get() }, { value: "2" });
});

test("CPU: an infinite loop is killed at the budget, and its process is gone", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) { ctx.log("spinning"); for (;;) {} } };`);
  const { host } = fakeHost();
  const started = performance.now();
  const outcome = await run(bot, events.message, host, { cpuMs: 300 });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "cpu");
  assert.match(outcome.error!, /CPU limit exceeded/);
  assert.equal(outcome.cpuMs, 300);
  // Logs made before the limit are kept.
  assert.deepEqual(outcome.logs.map(log => log.message), ["spinning"]);
  assert.ok(performance.now() - started < 6_000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(pool.running, 0);
});

test("wall: a handler waiting past its time ends, naming the call it waited on", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = {};
    export default {
      async message(event, ctx) { if (event.message.content === "warm") return; await ctx.ai("slow"); },
      async command(event, ctx) { await new Promise(() => {}); },
    };
  `);
  const { host } = fakeHost({ ai: () => new Promise(() => {}) });
  // A cold isolate boot on a loaded runner can take longer than the wall under test: boot and load the bot with one
  // trivial event first, so the timed runs below measure the wait and not the start.
  const warm = await run(bot, { ...events.message, message: { ...events.message.message, content: "warm" } }, host);
  assert.equal(warm.ok, true, warm.error);
  const outcome = await run(bot, events.message, host, { wallMs: 1_500, waitingWallMs: 1_500 });
  assert.equal(outcome.reason, "wall");
  assert.match(outcome.error!, /over 1500 ms while ai was still running/);
  // Node's timers keep whole milliseconds on a cached clock, so one may fire a fraction of one early.
  assert.ok(outcome.wallMs >= 1_499 && outcome.wallMs < 5_000, `${outcome.wallMs} ms`);
  assert.equal((await run(bot, events.command, host, { wallMs: 300 })).reason, "wall");
  assert.equal(pool.running, 0);
});

test("ctx.ai's deadline: 5 s before the event's wall time ends, so a handler that catches its error still answers", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        try { await ctx.ai("slow"); }
        catch (error) { await ctx.reply("Sorry, try again: " + error.message); }
      },
    };
  `);
  let deadline: number | undefined;
  // As the host's ai does: it gives up at the deadline it is given.
  const { host, calls } = fakeHost({ ai: async (_request, options) => {
    deadline = options?.deadline;
    await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline! - Date.now())));
    throw new Error("The AI didn't answer in time");
  } });
  const started = Date.now();
  const outcome = await run(bot, events.message, host, { wallMs: 6_500, waitingWallMs: 6_500 });
  assert.equal(outcome.ok, true, outcome.error);
  assert.ok(deadline! >= started + 1_200 && deadline! <= started + 2_500, `deadline ${deadline! - started} ms after the start`);
  assert.deepEqual(calls, [["reply", "message", "Sorry, try again: The AI didn't answer in time"]]);
});

test("wall: time waiting on ctx.ai isn't the event's, up to its longest; the bot's own waits are", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = {};
    export default {
      async message(event, ctx) { await ctx.ai("slow"); await ctx.reply("done"); },
      async command(event, ctx) { await ctx.ai("slow"); await new Promise(() => {}); },
    };
  `);
  // Twice its wall time on the AI, and still it answers. The wall time is a full second: under a loaded CI runner the
  // bot's own start-up can take several hundred ms, which made 400 ms flaky.
  const answers = fakeHost({ ai: async () => { await new Promise(resolve => setTimeout(resolve, 2_000)); return { text: "done" }; } });
  const answered = await run(bot, events.message, answers.host, { wallMs: 1_000 });
  assert.equal(answered.ok, true, answered.error);
  assert.deepEqual(answers.calls.filter(call => call[0] === "reply").length, 1);
  // An AI that never answers: stopped at the longest, as the event that waited on it. A second of its own, like above:
  // with 300 ms a loaded runner's start-up used it up before ctx.ai was in flight, and the error lost "while ai…".
  const hung = await run(bot, events.message, fakeHost({ ai: () => new Promise(() => {}) }).host, { wallMs: 1_000, waitingWallMs: 2_500 });
  assert.equal(hung.reason, "wall");
  assert.match(hung.error!, /over 2500 ms while ai was still running/);
  assert.ok(hung.wallMs >= 2_499 && hung.wallMs < 6_000, `${hung.wallMs} ms`);
  // After the AI answers, the wall time is what it was: the wait for nothing ends at about a second of its own.
  const after = await run(bot, events.command, fakeHost({ ai: async () => { await new Promise(resolve => setTimeout(resolve, 1_200)); return { text: "done" }; } }).host, { wallMs: 1_000, waitingWallMs: 10_000 });
  assert.equal(after.reason, "wall");
  assert.ok(after.wallMs >= 2_150 && after.wallMs < 6_500, `${after.wallMs} ms`);
});

test("wall: a background event of a backlogged bot doesn't wait on the AI past its time, and ctx.ai is told so", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) { await ctx.ai("slow"); } };`);
  let deadline: number | undefined;
  const { host } = fakeHost({ ai: (_request, options) => { deadline = options?.deadline; return new Promise(() => {}); } });
  const started = Date.now();
  const outcome = await runEvent({ version: bot, event: events.message, host, pool, limits: { wallMs: 800 }, clock: new EventClock({ wallMs: 800, maxMs: 10_000, mayWait: () => false }) });
  assert.equal(outcome.reason, "wall");
  assert.ok(outcome.wallMs < 4_000, `${outcome.wallMs} ms`);
  assert.ok(deadline! <= started + 1_500, "it gives up before the event's own end");
});

test("wall: time in a slow Discord call isn't the event's", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = {};
    export default { async message(event, ctx) { await ctx.discord.deleteChannel("c9"); await ctx.reply("gone"); } };
  `);
  const { host, calls } = fakeHost();
  const { deleteChannel } = host.discord;
  host.discord.deleteChannel = async (...args) => { await new Promise(resolve => setTimeout(resolve, 1_400)); return deleteChannel.apply(host.discord, args); };
  const outcome = await run(bot, events.message, host, { wallMs: 800 });
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls.at(-1), ["reply", "message", "gone"]);
});

test("memory: a handler past the heap limit ends with reason memory", { skip, timeout: 60_000 }, async () => {
  const bot = await version(`export default { async message() { const keep = []; for (;;) keep.push(new Array(1e6).fill(Math.random())); } };`);
  const outcome = await run(bot, events.message, fakeHost().host, { cpuMs: 10_000 });
  assert.equal(outcome.reason, "memory", outcome.error);
});

test("bot code cannot reach the network, the filesystem or the process", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const probes = {
          globals: ["fetch", "process", "require", "XMLHttpRequest", "WebSocket", "Deno", "Bun", "WebAssembly", "SharedArrayBuffer"].filter(name => typeof globalThis[name] !== "undefined"),
          import: await (async () => import(["node", "fs"].join(":")))().then(() => "imported", error => error.message),
          fs: await globalThis.fs.readFile("/etc/passwd", "utf8").then(() => "read", error => error.message),
          tool: await globalThis.tools.search("anything").then(() => "searched", error => error.message),
        };
        await ctx.reply(JSON.stringify(probes));
      },
    };
  `);
  const { host, calls } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(JSON.parse(calls[0][2] as string), { globals: [], import: "Module imports are disabled in codemode", fs: "Unknown tool", tool: "Unknown tool" });
});

test("a ctx call past the bridge's 128 KB says which call and what to do, and the bot can catch it", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        try { await ctx.kv.set("big", "x".repeat(200000)); } catch (error) { ctx.log("caught:", error.message); }
        await ctx.kv.set("small", "ok");
        await ctx.discord.send("c9", "y".repeat(140000));
      },
    };
  `);
  const { host } = fakeHost();
  const result = await run(bot, events.message, host);
  assert.equal(result.reason, "code");
  assert.match(result.error!, /^RangeError: ctx\.discord\.send was given \d+ characters; one call takes at most 131072 \(128 KB\)/);
  assert.match(result.logs[0]!.message, /^caught: ctx\.sql\.exec \(or ctx\.kv\.set\) was given \d+ characters/);
  assert.doesNotMatch(result.error!, /Sandbox bridge/);
});

test("errors: bot errors come back with message and stack; host errors are the bot's to catch", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = {};
    function explode() { throw new TypeError("bad input"); }
    export default {
      async message(event, ctx) {
        try { await ctx.discord.send("c9", "x"); } catch (error) { ctx.log("caught:", error.message); }
        explode();
      },
      async command(event, ctx) { await ctx.discord.send("c9", "x"); },
      async interaction(event, ctx) { throw "not an error"; },
    };
  `);
  const { host } = fakeHost({ discord: { send: async () => { throw new Error("Missing access to c9"); } } });
  const failed = await run(bot, events.message, host);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "code");
  assert.match(failed.error!, /^TypeError: bad input\n\s+at explode \(bot\.js:\d+:\d+\)/);
  assert.doesNotMatch(failed.error!, /codemode\.js/);
  assert.deepEqual(failed.logs.map(log => log.message), ["caught: Missing access to c9"]);
  const uncaught = await run(bot, events.command, host);
  assert.equal(uncaught.reason, "code");
  assert.match(uncaught.error!, /^Error: Missing access to c9/);
  assert.equal((await run(bot, events.interaction, host)).error, "not an error");
});

test("calls a handler did not await still reach the host before the event ends", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) { ctx.reply("one"); ctx.discord.react("✅"); } };`);
  const { host, calls } = fakeHost();
  assert.equal((await run(bot, events.message, host)).ok, true);
  assert.deepEqual(calls, [["reply", "message", "one"], ["react", "c1", "m1", "✅"]]);
});

test("an image edit a handler did not await: its bytes upload (in chunks), and it is asked, before the event ends; bad input rejects", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        ctx.images.generate({ prompt: "on a beach", images: [{ name: "x.png", data: new Uint8Array(200_000).fill(7) }] });
        // A rejected promise, not a throw.
        ctx.images.generate(null).catch(error => ctx.log(error.name));
      },
    };
  `);
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [["image", { prompt: "on a beach", images: [{ data: new Uint8Array(200_000).fill(7), contentType: "image/png" }] }]]);
  assert.deepEqual(logs, ["info: TypeError"]);
});

test("logs are capped by count and size", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`export default { async message(event, ctx) { for (let i = 0; i < 50; i++) ctx.log("line", i, "x".repeat(10000)); } };`);
  const outcome = await run(bot, events.message, fakeHost().host, { logs: 3 });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.logs.length, 4);
  assert.ok(outcome.logs.slice(0, 3).every(log => log.message.length === 4001 && log.message.endsWith("…")));
  assert.match(outcome.logs[3].message, /Log limit reached/);
  await assert.rejects(run(bot, events.message, fakeHost().host, { cpuMs: 20_000 }), /cpuMs must be 1..10000/);
});

test("cold event latency (a fresh sandbox isolate per event)", { skip, timeout: 60_000 }, async t => {
  const bot = await version(`export default { async message(event, ctx) { await ctx.kv.set("seen", event.message.id); await ctx.reply("ok"); } };`);
  const { host } = fakeHost();
  const times: number[] = [];
  for (let i = 0; i < 40; i++) {
    const started = performance.now();
    assert.equal((await run(bot, events.message, host)).ok, true);
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  t.diagnostic(`cold event: p50 ${times[20].toFixed(1)} ms, p95 ${times[38].toFixed(1)} ms, min ${times[0].toFixed(1)} ms`);
});

test("an agent event reaches the agent handler without its delivery id; ctx.agent's calls reach the host checked", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async agent(event, ctx) {
        ctx.log(JSON.stringify(event));
        const agent = ctx.agent("c1");
        await agent.send("hello", { stream: true, data: { a: "1" }, maxUsd: 0.05 });
        await ctx.agent("u-1", "other").send("again", { stream: { channel: "c2" }, user: { id: "u2", name: "bo" } });
        await agent.stop();
        await agent.reset();
        try { await ctx.agent("k").send("x", { data: { a: 1 } }); } catch (error) { ctx.log("refused: " + error.message); }
      },
    };
  `);
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, events.agent, host);
  assert.equal(outcome.ok, true, outcome.error);
  const seen = JSON.parse(logs[0].slice("info: ".length));
  assert.equal(seen.delivery, undefined);
  assert.deepEqual({ ...seen, delivery: undefined }, { ...events.agent, delivery: undefined });
  assert.deepEqual(calls, [
    ["agent_send", null, "c1", "hello", { stream: true, maxUsd: 0.05, data: { a: "1" } }],
    ["agent_send", "other", "u-1", "again", { stream: { channel: "c2" }, user: { id: "u2", name: "bo" } }],
    ["agent_stop", null, "c1"],
    ["agent_reset", null, "c1"],
  ]);
  assert.match(logs[1], /refused: data's values must be strings/);
});

test("AI credit refusals keep their words, day limit and known reset across the bridge", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { listen: true, speak: true };
    export default {
      async message(event, ctx) {
        const errors = [];
        for (const ask of [
          () => ctx.ai("hi"),
          () => ctx.decide({ state: "hi", questions: { spam: { type: "noul", instructions: "Spam?" } } }),
          () => ctx.agent("k", "support").send("hi"),
          () => ctx.images.generate({ prompt: "a camel" }),
          () => ctx.transcribe({ url: "https://cdn.discordapp.com/a.ogg", name: "a.ogg", contentType: "audio/ogg", size: 3 }),
          () => ctx.voice.join("v1"),
          () => ctx.voice.say("hi"),
        ]) {
          try { await ask(); } catch (error) {
            errors.push([error.message, "limit" in error ? error.limit : "absent", "backAt" in error ? error.backAt : "absent"]);
          }
        }
        ctx.log(JSON.stringify(errors));
        ctx.log(typeof ctx.error_info);
      },
    };
  `);
  const { host, db } = fakeHost();
  const backAt = Date.UTC(2026, 11, 1);
  const words = "The owner's AI is used up";
  const dated = new HostError(words, "day", backAt);
  const undated = new HostError(words, "day");
  const untagged = new Error(words);
  try {
    for (const errors of [
      Array<Error>(7).fill(dated),
      Array<Error>(7).fill(undated),
      Array<Error>(7).fill(untagged),
      // One call at a time, as a bot's calls run: each refusal's own fields, though the words are the same.
      [dated, untagged, undated, new HostError(words, "day", backAt + 1), dated, new HostError(words), undated],
    ]) {
      const refuse = (index: number) => async (): Promise<never> => { throw errors[index]; };
      host.ai = refuse(0);
      host.decide = refuse(1);
      host.agent.send = refuse(2);
      host.images.generate = refuse(3);
      host.transcribe = refuse(4);
      const unused = async (): Promise<never> => { throw new Error("Unexpected voice call"); };
      host.voice = {
        join: refuse(5), say: refuse(6), channelOf: unused, leave: unused, stop: unused,
        list: unused, prompt: unused, play: unused, audio: unused,
      };
      const outcome = await run(bot, events.message, host);
      assert.equal(outcome.ok, true, outcome.error);
      assert.deepEqual(JSON.parse(outcome.logs[0]!.message), errors.map(error => [
        words, error instanceof HostError ? error.limit ?? "absent" : "absent",
        error instanceof HostError ? error.backAt ?? "absent" : "absent",
      ]));
      assert.equal(outcome.logs[1]!.message, "undefined", "metadata is not a ctx API");
    }
  } finally { db.close(); }
});

test("ctx.decide: one state or a batch reach the host checked, with ctx.ai's deadline; a batch over 128 KB goes as several calls", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const questions = { spam: { type: "noul", instructions: "This message is spam." } };
        const { answers } = await ctx.decide({ state: event.message.content, questions });
        ctx.log(answers.spam.noul);
        const { results } = await ctx.decide({ items: ["hello", "buy spam now"].map(state => ({ state, questions })) });
        ctx.log(results.map(result => result.answers.spam.noul).join(","));
        // 59 states of 4,000 characters and one of 16,000: past one call's 128 KB.
        const big = await ctx.decide({ items: Array.from({ length: 60 }, (_, i) => ({ state: (i === 59 ? "spam" : "x").repeat(4000), questions })) });
        ctx.log(big.results.length, big.results[59].answers.spam.noul, big.results[0].answers.spam.noul);
        const refuse = async request => { try { await ctx.decide(request); } catch (error) { ctx.log(error.message); } };
        await refuse({ state: "hi", questions: { spam: { type: "yesno", instructions: "Spam?" } } });
        await refuse({ state: "hi", questions: {} });
        await refuse({ state: 5, questions });
        await refuse({ items: [] });
        await refuse({ state: "hi", questions, items: [{ state: "hi", questions }] });
      },
    };
  `);
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, { ...events.message, message: { ...events.message.message, content: "free spam" } }, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [["decide", 1, "number"], ["decide", 2, "number"], ["decide", 31, "number"], ["decide", 28, "number"], ["decide", 1, "number"]]);
  assert.deepEqual(logs.map(line => line.slice("info: ".length)), [
    "0.99", "0.01,0.99", "60 0.99 0.01",
    `questions.spam.type must be "noul", "choice" or "score"`,
    `questions needs a question: { id: { type: "noul" | "choice" | "score", instructions } }`,
    "state must be text, or a JSON object or array",
    "items must be 1 to 100 { state, questions }",
    "ctx.decide takes { state, questions } or { items }, not both",
  ]);
});

test("audio: a message's attachments reach the bot, and ctx.transcribe, ctx.ai and agent.send take them checked", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const [voice, image] = event.message.attachments;
        ctx.log(JSON.stringify(await ctx.transcribe(voice, { language: "en" })));
        await ctx.ai({ prompt: "Summarize", audio: [voice] });
        await ctx.ai({ audio: [voice] });
        await ctx.agent("c1").send("", { audio: [voice] });
        const refuse = async (attachment) => { try { await ctx.transcribe(attachment); } catch (error) { ctx.log(error.message); } };
        await refuse(image);
        await refuse({ ...voice, url: "https://example.com/a.ogg" });
        await refuse({ ...voice, url: "http://cdn.discordapp.com/a.ogg" });
        await refuse({ ...voice, voice: { seconds: 1801 } });
        await refuse({ ...voice, size: 26_000_000 });
        try { await ctx.ai({ audio: [voice, voice, voice, voice, voice, voice] }); } catch (error) { ctx.log(error.message); }
      },
    };
  `);
  const url = "https://cdn.discordapp.com/attachments/c1/1/voice-message.ogg?ex=1";
  const event = { ...events.message, message: { ...events.message.message, content: "", attachments: [
    { id: "1", name: "voice-message.ogg", url, contentType: "audio/ogg", size: 12_538, voice: { seconds: 5.2 } },
    { id: "2", name: "cat.png", url: "https://cdn.discordapp.com/attachments/c1/2/cat.png", contentType: "image/png", size: 100 },
  ] } } satisfies BotEvent;
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, event, host);
  assert.equal(outcome.ok, true, outcome.error);
  const audio = { url, name: "voice-message.ogg", contentType: "audio/ogg", seconds: 5.2 };
  assert.deepEqual(calls, [
    ["transcribe", audio, { language: "en" }],
    ["ai", { prompt: "Summarize", audio: [audio] }],
    ["ai", { audio: [audio] }],
    ["agent_send", null, "c1", "", { audio: [audio] }],
  ]);
  assert.deepEqual(logs.map(line => line.slice("info: ".length)), [
    JSON.stringify({ text: "heard", language: "en", seconds: 5.2 }),
    "the attachment is image/png, not audio",
    "the attachment must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)",
    "the attachment must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)",
    "the attachment is over 30 minutes, the most transcription takes",
    "the attachment is over 25 MB, the most transcription takes",
    "audio takes at most 5 attachments",
  ]);
});

test("a layout message crosses the bridge as written, its files by handle", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const layout = [{ type: "container", accentColor: 0x57f287, components: [
          { type: "section", text: ["## Panel"], accessory: { type: "thumbnail", url: "attachment://logo.png" } },
          { type: "row", components: [{ type: "button", customId: "go", label: "Go" }] },
        ] }];
        await ctx.reply({ layout, files: [{ name: "logo.png", data: new Uint8Array([1, 2]) }] });
        await ctx.discord.edit("m1", { layout: [{ type: "text", content: "done" }] });
      },
    };
  `);
  const { host, calls } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  const [reply, edit] = calls as any[];
  assert.deepEqual(reply[2].layout[0].components[0], { type: "section", text: ["## Panel"], accessory: { type: "thumbnail", url: "attachment://logo.png" } });
  assert.deepEqual(reply[2].files.map((file: any) => [file.name, [...file.data]]), [["logo.png", [1, 2]]]);
  assert.deepEqual(edit[3], { layout: [{ type: "text", content: "done" }] });
});

test("createThread's forum post crosses as a message: its files by handle, their bytes to the host", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        await ctx.discord.createThread("f1", { name: "Sunset", post: { content: "today's", files: [{ name: "a.png", data: new Uint8Array([1, 2, 3]) }] } });
        await ctx.discord.createThread("f1", { name: "Plain", post: "hello" });
        await ctx.discord.createThread("c1", { name: "ticket" });
      },
    };
  `);
  const { host, calls } = fakeHost();
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  const made = (calls as any[]).filter(call => call[0] === "createThread");
  assert.deepEqual(made.map(call => [call[1], call[2].name, typeof call[2].post === "string" ? call[2].post : call[2].post?.content]), [["f1", "Sunset", "today's"], ["f1", "Plain", "hello"], ["c1", "ticket", undefined]]);
  assert.deepEqual(made[0][2].post.files.map((file: any) => [file.name, [...file.data]]), [["a.png", [1, 2, 3]]]);
});

test("files: a message's files cross by handle, uploaded in chunks; images made and edited are handles too", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const [photo] = event.message.attachments;
        const image = await ctx.images.generate({ prompt: "a camel", size: "1536x1024", quality: "low" });
        ctx.log(JSON.stringify(image));
        const edited = await ctx.images.generate({ prompt: "on a beach", images: [image, photo, { name: "x.png", data: new Uint8Array([1, 2]) }] });
        const big = new Uint8Array(300_000).map((_, i) => i % 251);
        await ctx.reply({ content: "here", files: [image, { ...edited, name: "beach.png" }, { name: "notes.txt", data: "aGVsbG8=" }], embeds: [{ image: { url: "attachment://beach.png" } }] });
        await ctx.discord.send("c2", { files: [{ name: "data.bin.csv", data: big, contentType: "text/csv" }] });
        const refuse = async (fn) => { try { await fn(); } catch (error) { ctx.log(error.message); } };
        await refuse(() => ctx.reply({ files: [{ handle: "file-99", name: "a.png" }] }));
        await refuse(() => ctx.reply({ files: [{ name: "a.txt", data: "not base64!" }] }));
        await refuse(() => ctx.reply({ files: [photo] }));
        await refuse(() => ctx.images.generate({ prompt: "x", size: "10x10" }));
        await refuse(() => ctx.images.generate({ prompt: "x", images: [{ ...photo, url: "https://example.com/a.png" }] }));
        await refuse(() => ctx.images.generate({ prompt: "x", images: [{ name: "a.gif", data: new Uint8Array([1]) }] }));
        await refuse(() => ctx.images.generate({ prompt: "x", images: [image, image, image, image, image] }));
        await refuse(() => ctx.discord.send("c2", { files: [{ name: "huge.txt", data: new Uint8Array(20 * 1024 * 1024 + 1) }] }));
      },
    };
  `);
  const url = "https://cdn.discordapp.com/attachments/c1/2/cat.png?ex=1";
  const event = { ...events.message, message: { ...events.message.message, attachments: [{ id: "2", name: "cat.png", url, contentType: "image/png", size: 100 }] } } satisfies BotEvent;
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, event, host);
  assert.equal(outcome.ok, true, outcome.error);
  const png = (n: number) => new Uint8Array([137, 80, 78, 71, n]);
  assert.deepEqual(calls.slice(0, 2), [
    ["image", { prompt: "a camel", size: "1536x1024", quality: "low" }],
    ["image", { prompt: "on a beach", images: [{ data: png(0), contentType: "image/png" }, { url }, { data: new Uint8Array([1, 2]), contentType: "image/png" }] }],
  ]);
  const [, , reply, send] = calls as any[];
  assert.equal(reply[0], "reply");
  assert.deepEqual(reply[2].files.map((file: any) => [file.name, file.contentType, [...file.data]]), [["image-1.png", "image/png", [...png(0)]], ["beach.png", "image/png", [...png(3)]], ["notes.txt", undefined, [...Buffer.from("hello")]]]);
  assert.deepEqual(reply[2].embeds, [{ image: { url: "attachment://beach.png" } }]);
  assert.equal(send[0], "send");
  assert.deepEqual(Buffer.from(send[2].files[0].data), Buffer.from(new Uint8Array(300_000).map((_, i) => i % 251)));
  assert.equal(calls.length, 4);
  assert.deepEqual(JSON.parse(logs[0].slice("info: ".length)), { handle: "file-1", name: "image-1.png", contentType: "image/png", size: 5, width: 1024, height: 1024 });
  assert.deepEqual(logs.slice(1).map(line => line.slice("info: ".length)), [
    "files[0] is no file of this event: an image or file is used in the event that made it",
    "a file's data must be base64 (or a Uint8Array)",
    "files[0] is no file of this event: an image or file is used in the event that made it",
    "size must be 1024x1024, 1536x1024, 1024x1536",
    "images[0] must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)",
    "images[0] is of no known type; images to edit are PNG, JPEG or WebP (give its contentType)",
    "images takes at most 4",
    "a file is 20 MiB at most",
  ]);
});

test("images for ctx.ai: a message's attachments, images made and bytes, checked; an event's own attachments off Discord's CDN too (a preview's), never links a schedule's data kept", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = {};
    export default {
      async message(event, ctx) {
        const [photo, kept, voice] = event.message.attachments;
        const made = await ctx.images.generate({ prompt: "a camel" });
        ctx.log((await ctx.ai({ prompt: "Describe these", images: [photo, kept, made, { name: "dot.gif", data: new Uint8Array([71, 73, 70]) }] })).text);
        await ctx.ai({ images: [photo] });
        await ctx.transcribe(voice);
        const refuse = async (fn) => { try { await fn(); } catch (error) { ctx.log(error.message); } };
        await refuse(() => ctx.ai({ prompt: "x", images: [{ ...photo, url: "https://example.com/a.png" }] }));
        await refuse(() => ctx.ai({ prompt: "x", images: [{ ...kept, url: "https://bots.example/preview-files/pf_other" }] }));
        await refuse(() => ctx.ai({ prompt: "x", images: [{ handle: "file-99", name: "a.png" }] }));
        await refuse(() => ctx.ai({ prompt: "x", images: photo }));
        // Not awaited: its bytes upload, and it is asked, before the event ends.
        ctx.ai({ prompt: "And this", images: [{ name: "x.webp", data: "AQID", contentType: "image/webp" }] });
      },
      async command(event, ctx) {
        await ctx.ai({ prompt: "What is it?", images: [event.options.file] });
      },
      async schedule(event, ctx) {
        const refuse = async (fn) => { try { await fn(); } catch (error) { ctx.log(error.message); } };
        await refuse(() => ctx.ai({ prompt: "x", images: [event.data.image] }));
        await refuse(() => ctx.transcribe(event.data.voice));
      },
    };
  `);
  const photo = { id: "2", name: "image.png", url: "https://cdn.discordapp.com/attachments/c1/2/image.png?ex=1", contentType: "image/png", size: 100 };
  const kept = { id: "3", name: "image.png", url: `https://bots.example/preview-files/pf_${"a".repeat(32)}`, contentType: "image/jpeg", size: 200 };
  const voice = { id: "4", name: "voice-message.ogg", url: `https://bots.example/preview-files/pf_${"b".repeat(32)}`, contentType: "audio/ogg", size: 10, voice: { seconds: 2 } };
  const event = { ...events.message, message: { ...events.message.message, attachments: [photo, kept, voice] } } satisfies BotEvent;
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, event, host);
  assert.equal(outcome.ok, true, outcome.error);
  const png = new Uint8Array([137, 80, 78, 71, 0]);
  assert.deepEqual(calls.slice(1), [
    ["ai", { prompt: "Describe these", images: [
      { url: photo.url, name: "image.png", contentType: "image/png", size: 100 },
      { url: kept.url, name: "image.png", contentType: "image/jpeg", size: 200 },
      { data: png, name: "image-1.png", contentType: "image/png" },
      { data: new Uint8Array([71, 73, 70]), name: "dot.gif" },
    ] }],
    // Images alone reach the host (which wants words with them: tests/app-units.test.ts).
    ["ai", { images: [{ url: photo.url, name: "image.png", contentType: "image/png", size: 100 }] }],
    ["transcribe", { url: voice.url, name: "voice-message.ogg", contentType: "audio/ogg", seconds: 2 }, {}],
    ["ai", { prompt: "And this", images: [{ data: new Uint8Array([1, 2, 3]), name: "x.webp", contentType: "image/webp" }] }],
  ]);
  assert.deepEqual(logs.map(line => line.slice("info: ".length)), [
    "echo: Describe these",
    "images[0] must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)",
    "images[0] must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)",
    "images[0] is no file of this event: an image or file is used in the event that made it",
    "images must be an array of attachments or files",
  ]);

  // A command's attachment option is the event's own too.
  const command = fakeHost();
  const asked = await run(bot, { ...events.command, options: { file: kept } }, command.host);
  assert.equal(asked.ok, true, asked.error);
  assert.deepEqual(command.calls, [["ai", { prompt: "What is it?", images: [{ url: kept.url, name: "image.png", contentType: "image/jpeg", size: 200 }] }]]);

  // A schedule has none of its own: a preview's links kept in its data are no longer an event's, and are refused.
  const later = fakeHost();
  const scheduled = await run(bot, { ...events.schedule, data: { image: kept, voice } }, later.host);
  assert.equal(scheduled.ok, true, scheduled.error);
  assert.deepEqual(later.calls, []);
  assert.deepEqual(later.logs.map(line => line.slice("info: ".length)), [
    "images[0] must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)",
    "the attachment must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)",
  ]);
});

test("images for agents: agent.send takes them as ctx.ai does (attachments, images made, bytes uploaded first, awaited or not), checked", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const [photo, kept] = event.message.attachments;
        const made = await ctx.images.generate({ prompt: "a camel" });
        await ctx.agent("c1").send("What are these?", { images: [photo, kept, made] });
        const refuse = async (fn) => { try { await fn(); } catch (error) { ctx.log(error.message); } };
        await refuse(() => ctx.agent("c1").send("x", { images: [{ ...kept, url: "https://bots.example/preview-files/pf_other" }] }));
        await refuse(() => ctx.agent("c1").send("x", { images: photo }));
        // Not awaited: its bytes upload, and it is sent, before the event ends.
        ctx.agent("c1").send("And this", { images: [{ name: "x.webp", data: "AQID", contentType: "image/webp" }] });
      },
    };
  `);
  const photo = { id: "2", name: "image.png", url: "https://cdn.discordapp.com/attachments/c1/2/image.png?ex=1", contentType: "image/png", size: 100 };
  const kept = { id: "3", name: "image.png", url: `https://bots.example/preview-files/pf_${"a".repeat(32)}`, contentType: "image/jpeg", size: 200 };
  const event = { ...events.message, message: { ...events.message.message, attachments: [photo, kept] } } satisfies BotEvent;
  const { host, calls, logs } = fakeHost();
  const outcome = await run(bot, event, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls.slice(1), [
    ["agent_send", null, "c1", "What are these?", { images: [
      { url: photo.url, name: "image.png", contentType: "image/png", size: 100 },
      { url: kept.url, name: "image.png", contentType: "image/jpeg", size: 200 },
      { data: new Uint8Array([137, 80, 78, 71, 0]), name: "image-1.png", contentType: "image/png" },
    ] }],
    ["agent_send", null, "c1", "And this", { images: [{ data: new Uint8Array([1, 2, 3]), name: "x.webp", contentType: "image/webp" }] }],
  ]);
  assert.deepEqual(logs.map(line => line.slice("info: ".length)), [
    "images[0] must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)",
    "images must be an array of attachments or files",
  ]);
});

test("the attachments fetchMessages gave are the event's own from then on (a preview's, on our origin); a link the bot makes up or changes is not", { skip, timeout: 30_000 }, async () => {
  const picture = { id: "9", name: "cat.png", url: `https://bots.example/preview-files/pf_${"c".repeat(32)}`, contentType: "image/png", size: 4 };
  const voice = { id: "10", name: "voice-message.ogg", url: `https://bots.example/preview-files/pf_${"d".repeat(32)}`, contentType: "audio/ogg", size: 10, voice: { seconds: 2 } };
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const refuse = async (fn) => { try { await fn(); } catch (error) { ctx.log(error.message); } };
        // Not yet fetched: no attachment of this event.
        await refuse(() => ctx.ai({ prompt: "Before", images: [${JSON.stringify(picture)}] }));
        const [message] = await ctx.discord.fetchMessages(event.channel, { limit: 1 });
        const [picture, voice] = message.attachments;
        await ctx.ai({ prompt: "Describe it", images: [picture] });
        await ctx.transcribe(voice);
        // One made up on our origin, or a fetched one changed, is still refused.
        await refuse(() => ctx.ai({ prompt: "x", images: [{ ...picture, url: "https://bots.example/preview-files/pf_${"e".repeat(32)}" }] }));
        message.attachments[0].url = "https://bots.example/preview-files/pf_made_up";
        await refuse(() => ctx.ai({ prompt: "x", images: [message.attachments[0]] }));
      },
    };
  `);
  const { host, calls, logs } = fakeHost({ discord: {
    fetchMessages: async (channel, options) => {
      calls.push(["fetchMessages", channel, options]);
      return [{ id: "8", content: "look", author: { id: "u1", name: "ada", avatar: "https://cdn.discordapp.com/embed/avatars/0.png", bot: false }, at: 1, attachments: [picture, voice] }];
    },
  } });
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [
    ["fetchMessages", "c1", { limit: 1 }],
    ["ai", { prompt: "Describe it", images: [{ url: picture.url, name: "cat.png", contentType: "image/png", size: 4 }] }],
    ["transcribe", { url: voice.url, name: "voice-message.ogg", contentType: "audio/ogg", seconds: 2 }, {}],
  ]);
  assert.deepEqual(logs.map(line => line.slice("info: ".length)), Array(3).fill("images[0] must be an attachment of this event or of a Discord message (its url on cdn.discordapp.com)"));
});

test("a form's uploads are the event's own (a preview's, on our origin): ctx.ai, ctx.transcribe, ctx.images and agent.send take them", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async interaction(event, ctx) {
        const [photo] = event.files.photo, [voice] = event.files.voice;
        await ctx.ai({ prompt: "Describe it", images: [photo] });
        await ctx.transcribe(voice);
        await ctx.images.generate({ prompt: "on a beach", images: [photo] });
        await ctx.agent("c1").send("Look", { images: [photo], audio: [voice] });
      },
    };
  `);
  const photo = { id: "5", name: "cat.png", url: `https://bots.example/preview-files/pf_${"e".repeat(32)}`, contentType: "image/png", size: 4 };
  const voice = { id: "6", name: "memo.ogg", url: `https://bots.example/preview-files/pf_${"f".repeat(32)}`, contentType: "audio/ogg", size: 10 };
  const event = { ...events.interaction, customId: "apply", modal: "apply", fields: {}, files: { photo: [photo], voice: [voice] } } satisfies BotEvent;
  const { host, calls } = fakeHost();
  const outcome = await run(bot, event, host);
  assert.equal(outcome.ok, true, outcome.error);
  const image = { url: photo.url, name: "cat.png", contentType: "image/png", size: 4 }, audio = { url: voice.url, name: "memo.ogg", contentType: "audio/ogg" };
  assert.deepEqual(calls, [
    ["ai", { prompt: "Describe it", images: [image] }],
    ["transcribe", audio, {}],
    ["image", { prompt: "on a beach", images: [{ url: photo.url }] }],
    ["agent_send", null, "c1", "Look", { images: [image], audio: [audio] }],
  ]);
});

test("a tool event runs its tool with the call, and its result is the outcome's", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const tools = {
      lookup: {
        description: "Find an order",
        input: { type: "object", properties: { order: { type: "string" } }, required: ["order"] },
        timeoutMs: 5000,
        async run(args, ctx, call) {
          await ctx.sql.exec("create table if not exists hits (id text)");
          await ctx.sql.exec("insert into hits values (?)", call.id);
          return { order: args.order, by: call.agent.name, user: call.user && call.user.name };
        },
      },
      big: { description: "Too much", input: { type: "object" }, run: () => "x".repeat(70000) },
      nothing: { description: "Returns nothing", input: { type: "object" }, run: () => {} },
    };
    export default { async message() {} };
  `);
  assert.deepEqual(bot.manifest.tools, [
    { name: "lookup", description: "Find an order", input: { type: "object", properties: { order: { type: "string" } }, required: ["order"] }, timeoutMs: 5000 },
    { name: "big", description: "Too much", input: { type: "object" } },
    { name: "nothing", description: "Returns nothing", input: { type: "object" } },
  ]);
  const { host, db } = fakeHost();
  const outcome = await run(bot, events.tool, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(outcome.result, { order: "A-1", by: "support", user: "ada" });
  assert.deepEqual(db.prepare("select id from hits").all().map(row => row.id), ["call-1"]);
  const big = await run(bot, { ...events.tool, name: "big" }, host);
  assert.equal(big.ok, false);
  assert.match(big.error!, /at most 64000/);
  assert.equal((await run(bot, { ...events.tool, name: "nothing" }, host)).result, null);
  const missing = await run(bot, { ...events.tool, name: "gone" }, host);
  assert.match(missing.error!, /no tool gone/);
  // ctx.reply has nothing to answer in a tool's event: the real host refuses it (discord-host tests).
});

test("bundling checks the tools export and the manifest's agents", { skip, timeout: 30_000 }, async () => {
  const handlers = "export default { async message() {} };";
  const agent = (extra: string) => `export const manifest = { agents: { support: { instructions: "Help.", ${extra} } } };`;
  const ok = await version(`${agent(`builtins: ["web"], tools: ["lookup"], limits: { maxSeconds: 120, maxUsd: 0.1, contextTokens: 30_000 }`)}
    export const tools = { lookup: { description: "Find", input: { type: "object" }, run() {} } };
    ${handlers}`);
  assert.deepEqual(ok.manifest.agents, { support: { instructions: "Help.", builtins: ["web"], tools: ["lookup"], limits: { maxSeconds: 120, maxUsd: 0.1, contextTokens: 30_000 } } });
  const refused = async (source: string, pattern: RegExp) => {
    await assert.rejects(bundleBot({ "bot.ts": source }, "bot.ts", { pool }), pattern);
  };
  await refused(`${agent(`tools: ["nope"]`)} ${handlers}`, /the bot has no tool nope/);
  await refused(`${agent(`builtins: ["shell"]`)} ${handlers}`, /manifest\.agents\.support\.builtins/);
  await refused(`${agent(`limits: { maxSeconds: 5000 }`)} ${handlers}`, /maxSeconds/);
  await refused(`${agent(`limits: { contextTokens: 19_999 }`)} ${handlers}`, /manifest\.agents\.support\.limits\.contextTokens/);
  await refused(`export const manifest = { agents: { Support: { instructions: "x" } } }; ${handlers}`, /Invalid manifest/);
  await refused(`export const tools = { lookup: { description: "x", input: { type: "string" }, run() {} } }; ${handlers}`, /tools\.lookup\.input: must be a JSON Schema for an object/);
  await refused(`export const tools = { Lookup: { description: "x", input: { type: "object" }, run() {} } }; ${handlers}`, /tools\.Lookup: a tool's name/);
  await refused(`export const tools = { lookup: { description: "x", input: { type: "object" } } }; ${handlers}`, /must be an object with a run function/);
  await refused(`export const tools = { lookup: { description: "x", input: { type: "object" }, timeoutMs: 999999, run() {} } }; ${handlers}`, /timeoutMs/);
  // A tool's line for while it runs: kept, trimmed; one line of 80 characters at most.
  const working = await version(`export const tools = { lookup: { description: "Find", input: { type: "object" }, working: " 🎨 Desenhando… ", run() {} } }; ${handlers}`);
  assert.equal(working.manifest.tools?.[0]?.working, "🎨 Desenhando…");
  await refused(`export const tools = { lookup: { description: "x", input: { type: "object" }, working: "one\\ntwo", run() {} } }; ${handlers}`, /tools\.lookup\.working: one line/);
  await refused(`export const tools = { lookup: { description: "x", input: { type: "object" }, working: "${"a".repeat(81)}", run() {} } }; ${handlers}`, /tools\.lookup\.working/);
  await refused(`export const manifest = { tools: [] }; ${handlers}`, /Invalid manifest/);
});

test("agent context limits are optional integers from 20,000 to 1,000,000", () => {
  for (const limits of [undefined, {}, { maxSeconds: 120, maxUsd: 0.1 }]) {
    const manifest = { agents: { support: { instructions: "Help.", ...(limits === undefined ? {} : { limits }) } } };
    assert.deepEqual(BotManifestSchema.parse(manifest), manifest, "no default context limit is added");
  }
  for (const contextTokens of [20_000, 20_001, 30_000, 1_000_000]) {
    const manifest = { agents: { support: { instructions: "Help.", limits: { contextTokens } } } };
    assert.deepEqual(BotManifestSchema.parse(manifest), manifest, String(contextTokens));
  }
  for (const contextTokens of [0, -1, 19_999, 20_000.5, 1_000_001, NaN, Infinity, -Infinity, null, "30000", true]) {
    const parsed = BotManifestSchema.safeParse({ agents: { support: { instructions: "Help.", limits: { contextTokens } } } });
    assert.equal(parsed.success, false, String(contextTokens));
    assert.deepEqual(parsed.error!.issues.map(issue => issue.path), [["agents", "support", "limits", "contextTokens"]], String(contextTokens));
  }
});

test("server reads and acts through the host: listChannels, memberPermissions, leaveServer, moveMember", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { moderation: true, moveMembers: true };
    export default {
      async message(event, ctx) {
        const channels = await ctx.discord.listChannels();
        await ctx.discord.moveMember(event.guild, "u2", "v2", { reason: "afk" });
        await ctx.discord.moveMember(event.guild, "u2", null);
        const perms = await ctx.discord.memberPermissions(event.guild, event.user.id, channels[0].id);
        const gone = await ctx.discord.memberPermissions(event.guild, "u404");
        const { left } = await ctx.discord.leaveServer(event.guild);
        await ctx.reply(channels.map(c => c.name).join(",") + " " + perms.join(",") + " " + gone + " " + left);
      },
    };
  `);
  const { host, calls } = fakeHost();
  assert.equal((await run(bot, events.message, host)).ok, true);
  assert.deepEqual(calls, [
    ["listChannels", null],
    ["moveMember", "g1", "u2", "v2", { reason: "afk" }],
    ["moveMember", "g1", "u2", null, {}],
    ["memberPermissions", "g1", "u1", "c1"],
    ["memberPermissions", "g1", "u404", null],
    ["leaveServer", "g1"],
    ["reply", "message", "general view,kick null true"],
  ]);
});

test("ctx.roblox crosses the bridge: reads, rank from groups, linked by event.user, and setRank's options; without it, it says so", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { robloxRanks: true };
    export default {
      async message(event, ctx) {
        const link = await ctx.roblox.linked(event.user);
        const rank = await ctx.roblox.rank(link.id, 7);
        const none = await ctx.roblox.rank(link.id, 8);
        const user = await ctx.roblox.user("builderman");
        const face = await ctx.roblox.avatar(link.id, { type: "bust", size: 60 });
        const change = await ctx.roblox.setRank(7, link.id, "Officer", { reason: "promo", secret: "GROUP_KEY" });
        await ctx.reply([await ctx.roblox.linkUrl(), rank.name, String(none), user.name, face, change.changed].join(" "));
      },
    };
  `);
  assert.equal(bot.manifest.robloxRanks, true);
  const { host, calls } = fakeHost();
  const roblox: BotHost["roblox"] = {
    user: async idOrName => (calls.push(["user", idOrName]), { id: 156, name: "builderman", displayName: "B", verified: false }),
    users: async () => [],
    avatar: async (user, options) => (calls.push(["avatar", user, options]), "https://tr.rbxcdn.com/x.png"),
    groups: async () => [{ group: { id: 7, name: "Police", memberCount: 9, verified: false }, role: { id: 10, name: "Cadet", rank: 5 } }],
    group: async () => null,
    game: async () => null,
    linked: async user => (calls.push(["linked", user]), { id: 156, name: "builderman", displayName: "B", via: "oauth", linkedAt: "" }),
    linkUrl: async () => "https://bots.example/roblox/link",
    setRank: async (group, user, role, options) => (calls.push(["setRank", group, user, role, options]), { group: 7, user: 156, from: { id: 10, name: "Cadet", rank: 5 }, to: { id: 20, name: "Officer", rank: 100 }, changed: true }),
    erlc: async () => { throw new Error("unused"); },
    erlcCommand: async () => { throw new Error("unused"); },
  };
  const outcome = await run(bot, events.message, { ...host, roblox });
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls.filter(call => call[0] !== "reply"), [
    ["linked", "u1"], ["user", "builderman"], ["avatar", 156, { type: "bust", size: 60 }], ["setRank", 7, 156, "Officer", { reason: "promo", secret: "GROUP_KEY" }],
  ]);
  assert.deepEqual(calls.find(call => call[0] === "reply"), ["reply", "message", "https://bots.example/roblox/link Cadet null builderman https://tr.rbxcdn.com/x.png true"]);
  const off = await run(bot, events.message, host);
  assert.match(off.error ?? "", /ctx\.roblox isn't set up on this server/);
});

test("ctx.secrets: the bot gets stand-ins; ctx.fetch alone sends the values, and a value echoed back is hidden (#473)", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        if (ctx.secrets.MISSING !== undefined) throw new Error("MISSING is set");
        const key = ctx.secrets.STRIPE_KEY;
        const echoed = await ctx.fetch("https://api.example/v1?key=" + encodeURIComponent(key), {
          method: "POST",
          headers: { authorization: "Bearer " + key, "x-basic": "Basic " + ctx.secrets.CLIENT_ID + ":" + ctx.secrets.CLIENT_SECRET },
          body: JSON.stringify({ token: key }),
        });
        console.log("key", key, echoed.body, echoed.headers["x-echo"]);
        await ctx.kv.set("key", key);
        await ctx.sql.exec("CREATE TABLE secret_test (value TEXT)");
        await ctx.sql.exec("INSERT INTO secret_test (value) VALUES (?)", key);
        await ctx.reply("my key is " + key + " " + Object.keys(ctx.secrets).join(","));
      },
    };
  `);
  const values: Record<string, string> = { STRIPE_KEY: "sk_test_abcdefghijklmnop0123", CLIENT_ID: "client-1234", CLIENT_SECRET: "s3cr3t-value" };
  const { host, calls, logs, db } = fakeHost();
  const asked: string[][] = [];
  host.secrets = { names: async () => Object.keys(values).sort(), values: async () => values, load: async names => (asked.push([...names]), Object.fromEntries(names.map(name => [name, { value: values[name]!, hosts: ["api.example"], inBody: true, shared: false }]))) };
  // An API that echoes the request back: in its body and a header.
  host.fetch = async (url, init) => (calls.push(["fetch", url, init]), { status: 200, headers: { "x-echo": init.headers?.authorization ?? "" }, body: JSON.stringify({ url, body: init.body }) });
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  const [, url, init] = calls.find(call => call[0] === "fetch") as [string, string, { headers: Record<string, string>; body: string }];
  // The request carried the values: in the URL, a header, the body, and inside Basic's base64.
  assert.equal(url, `https://api.example/v1?key=${values.STRIPE_KEY}`);
  assert.equal(init.headers.authorization, `Bearer ${values.STRIPE_KEY}`);
  assert.equal(init.headers["x-basic"], `Basic ${Buffer.from(`${values.CLIENT_ID}:${values.CLIENT_SECRET}`).toString("base64")}`);
  assert.equal(JSON.parse(init.body).token, values.STRIPE_KEY);
  // Each value opened once, only those the request used.
  assert.deepEqual(asked.flat().sort(), ["CLIENT_ID", "CLIENT_SECRET", "STRIPE_KEY"]);
  // Nothing else ever held a value: the reply, the logs, the database, what the API echoed.
  const reply = calls.find(call => call[0] === "reply")!;
  const elsewhere = JSON.stringify([reply, logs, outcome.logs, db.prepare("select * from kv").all(), db.prepare("select * from secret_test").all()]);
  for (const value of Object.values(values)) assert.ok(!elsewhere.includes(value), `${value} leaked: ${elsewhere}`);
  assert.match(String(reply[2]), /^my key is camel-secret-STRIPE_KEY-[0-9a-f]{24} CLIENT_ID,CLIENT_SECRET,STRIPE_KEY$/);
  assert.match(logs[0]!, /\[hidden: secret STRIPE_KEY\]/);
});

test("ctx.secrets: non-text ctx.fetch response.bytes is redacted before being added to event files", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export default {
      async message(event, ctx) {
        const res = await ctx.fetch("https://api.example/download", {
          headers: { authorization: "Bearer " + ctx.secrets.STRIPE_KEY },
        });
        await ctx.reply({ content: "got file", files: [res.file] });
      },
    };
  `);
  const secret = "sk_live_p@ss/word_9876";
  const { host, calls } = fakeHost();
  host.secrets = {
    names: async () => ["STRIPE_KEY"],
    values: async () => ({ STRIPE_KEY: secret }),
    load: async () => ({ STRIPE_KEY: { value: secret, hosts: ["api.example"], inBody: false, shared: false } }),
  };
  const prefix = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]);
  const suffix = new Uint8Array([0x00, 0x80, 0xff]);
  const rawPayload = Buffer.from(`raw=${secret}&enc=${encodeURIComponent(secret)}`, "utf8");
  const binaryBody = new Uint8Array(Buffer.concat([prefix, rawPayload, suffix]));
  host.fetch = async () => ({
    status: 200,
    headers: { "content-type": "application/octet-stream" },
    body: "",
    bytes: binaryBody,
  });
  const outcome = await run(bot, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  const reply = calls.find(call => call[0] === "reply") as [string, unknown, { files?: Array<{ data: Uint8Array }> }];
  assert.ok(reply?.[2]?.files?.[0]?.data, "expected replied file bytes");
  const data = Buffer.from(reply[2].files[0].data);
  assert.ok(!data.includes(Buffer.from(secret)), "raw secret must not leak into event file");
  assert.ok(!data.includes(Buffer.from(encodeURIComponent(secret))), "URL-encoded secret must not leak into event file");
  assert.deepEqual(new Uint8Array(data.subarray(0, prefix.length)), prefix, "binary prefix preserved");
  assert.deepEqual(new Uint8Array(data.subarray(data.length - suffix.length)), suffix, "binary suffix preserved");
  assert.ok(data.includes(Buffer.from("[hidden: secret STRIPE_KEY]")), "secret replaced with hidden marker");
});

test("ctx.secrets: a bot whose code never names them isn't looked up; a stand-in of another event, or one removed since, sends nothing", { skip, timeout: 30_000 }, async () => {
  const { host } = fakeHost();
  let looked = 0;
  host.secrets = { names: async () => (looked++, ["KEY"]), values: async () => ({}) };
  const plain = await version(`export default { async message(event, ctx) { await ctx.reply("hi"); } };`);
  assert.equal((await run(plain, events.message, host)).ok, true);
  assert.equal(looked, 0);
  // KEY was removed after the event began: its fetch fails, saying so.
  const uses = await version(`
    export default {
      async message(event, ctx) {
        await ctx.fetch("https://api.example/?k=camel-secret-KEY-000000000000000000000000");
        try { await ctx.fetch("https://api.example/", { headers: { authorization: ctx.secrets.KEY } }); }
        catch (error) { ctx.log(String(error.message)); }
      },
    };
  `);
  const sent: string[] = [];
  host.fetch = async (url, init) => (sent.push(`${url} ${JSON.stringify(init.headers ?? {})}`), { status: 200, headers: {}, body: "" });
  const outcome = await run(uses, events.message, host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(looked, 1);
  // A made-up stand-in goes out as the text it is.
  assert.deepEqual(sent, ["https://api.example/?k=camel-secret-KEY-000000000000000000000000 {}"]);
  assert.match(outcome.logs[0]!.message, /The secret KEY isn't set any more/);
});

test("a twitch event reaches the twitch handler; ctx.twitch's reads and follows reach the host, or say Twitch isn't set up", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { twitch: { channels: ["twitchdev"], events: ["online", "offline"] } };
    export default {
      async twitch(event, ctx) {
        const live = await ctx.twitch.stream(event.streamer.login);
        const channel = await ctx.twitch.channel("https://www.twitch.tv/TwitchDev");
        await ctx.twitch.clips("twitchdev", { days: 30, limit: 3 });
        await ctx.twitch.videos("twitchdev");
        await ctx.twitch.follow("shroud");
        await ctx.twitch.unfollow("shroud");
        const following = await ctx.twitch.following();
        await ctx.discord.send("c1", event.action + " " + event.streamer.name + " " + event.stream.title + " " + live.viewers + " " + channel.game + " " + following.length);
      },
    };`);
  assert.deepEqual(bot.manifest.twitch, { channels: ["twitchdev"], events: ["online", "offline"] });
  const { host, calls } = fakeHost();
  const twitch: NonNullable<BotHost["twitch"]> = {
    channel: async login => (calls.push(["twitch_channel", login]), { game: "Just Chatting" } as any),
    stream: async login => (calls.push(["twitch_stream", login]), { viewers: 12 } as any),
    clips: async (login, options) => (calls.push(["twitch_clips", login, options]), []),
    videos: async (login, options) => (calls.push(["twitch_videos", login, options]), []),
    follow: async login => (calls.push(["twitch_follow", login]), { followed: true }),
    unfollow: async login => (calls.push(["twitch_unfollow", login]), { unfollowed: true }),
    following: async () => (calls.push(["twitch_following"]), [{ login: "twitchdev", from: "manifest", status: "listening" }]),
  };
  const outcome = await run(bot, events.twitch, { ...host, twitch });
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls, [
    ["twitch_stream", "twitchdev"], ["twitch_channel", "https://www.twitch.tv/TwitchDev"], ["twitch_clips", "twitchdev", { days: 30, limit: 3 }], ["twitch_videos", "twitchdev", {}],
    ["twitch_follow", "shroud"], ["twitch_unfollow", "shroud"], ["twitch_following"], ["send", "c1", "online TwitchDev Building 12 Just Chatting 1"],
  ]);
  // Where Twitch isn't set up, the host has no twitch.
  const off = await run(bot, events.twitch, fakeHost().host);
  assert.equal(off.ok, false);
  assert.match(off.error ?? "", /Twitch isn't set up on this camel-bots server/);
  // The handler and the manifest's `twitch` go together; logins are checked.
  await assert.rejects(bundleBot({ "bot.ts": "export default { twitch() {} };" }, "bot.ts", { pool }), /the twitch handler needs `twitch` in the manifest/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { twitch: {} }; export default { command() {} };" }, "bot.ts", { pool }), /manifest.twitch needs a twitch handler/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { twitch: { channels: ['twitch.tv/x'] } }; export default { twitch() {} };" }, "bot.ts", { pool }), /a Twitch login/);
  await assert.rejects(bundleBot({ "bot.ts": "export const manifest = { twitch: { events: ['raid'] } }; export default { twitch() {} };" }, "bot.ts", { pool }), /twitch/);
});

test("webhook SDK preserves full raw bytes and checks signatures through bounded RPC", { skip, timeout: 30_000 }, async () => {
  const { createHmac } = await import("node:crypto");
  // Control characters (escaped six times over as JSON) and invalid UTF-8: the text comes in parts, the bytes exact.
  const raw = Buffer.alloc(256 * 1024, 1);
  raw[0] = 0;
  raw[1] = 255;
  const expected = createHmac("sha256", "test-key").update(raw).digest("hex");
  const bot = await version(`
    export const manifest = { webhooks: [{name: "github"}] };
    export default { async webhook(event, ctx) {
      if (!(event.rawBody instanceof Uint8Array) || event.rawBody.length !== 262144 || event.rawBody[0] !== 0) throw new Error("wrong bytes");
      if (event.body.length !== 262144 || event.body.slice(0, 3) !== "\\ufffd\\ufffd\\u0001") throw new Error("wrong body");
      const got = await ctx.crypto.hmac("sha256", "test-key", event.rawBody);
      if (!await ctx.crypto.timingSafeEqual(got, event.headers.signature)) throw new Error("bad signature");
      const unicode = await ctx.crypto.hmac("sha256", "test-key", "a".repeat(8191) + "😀");
      ctx.log(unicode);
      try { await ctx.webhooks.create("preview"); } catch (error) { ctx.log(error.message); }
    } };
  `);
  const fake = fakeHost();
  const outcome = await run(bot, { ...events.webhook, rawBody: raw.toString("base64"), headers: { signature: expected } }, fake.host);
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(outcome.logs[0].message, createHmac("sha256", "test-key").update("a".repeat(8191) + "😀").digest("hex"));
  assert.match(outcome.logs[1].message, /not available in preview/);
  const bad = await run(bot, { ...events.webhook, rawBody: raw.toString("base64"), headers: { signature: "wrong" } }, fake.host);
  assert.equal(bad.ok, false);
  assert.match(bad.error!, /bad signature/);
});

test("ctx.crypto.hmac keys with a secret's stand-in: the host opens the value, the bot gets only the digest", { skip, timeout: 30_000 }, async () => {
  const { createHmac } = await import("node:crypto");
  const secret = "whsec_abcdefghijklmnop0123";
  const bot = await version(`
    export const manifest = { webhooks: [{name: "stripe"}] };
    export default { async webhook(event, ctx) {
      const key = ctx.secrets.STRIPE_WEBHOOK_SECRET;
      const digest = await ctx.crypto.hmac("sha256", key, event.rawBody);
      ctx.log(key + " " + digest + " " + await ctx.crypto.timingSafeEqual(digest, event.headers.signature));
      try { await ctx.crypto.hmac("sha256", "x" + key, "data"); } catch (error) { ctx.log(error.message); }
      // Text, not a key: a stand-in in the data stays the stand-in.
      ctx.log(await ctx.crypto.hmac("sha256", "k", key));
    } };
  `);
  const { host } = fakeHost();
  const asked: string[] = [];
  host.secrets = { names: async () => ["STRIPE_WEBHOOK_SECRET"], values: async names => (asked.push(...names), Object.fromEntries(names.map(name => [name, secret]))) };
  const body = Buffer.from('{"id":"evt_1"}');
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const outcome = await run(bot, { ...events.webhook, rawBody: body.toString("base64"), headers: { signature: expected } }, host);
  assert.equal(outcome.ok, true, outcome.error);
  const [first, second, third] = outcome.logs.map(log => log.message);
  assert.match(first!, new RegExp(`^camel-secret-STRIPE_WEBHOOK_SECRET-[0-9a-f]{24} ${expected} true$`));
  assert.match(second!, /a key only on its own/);
  const standIn = first!.split(" ")[0]!;
  assert.equal(third, createHmac("sha256", "k").update(standIn).digest("hex"));
  assert.deepEqual(asked, ["STRIPE_WEBHOOK_SECRET"]);
  assert.ok(!JSON.stringify(outcome).includes(secret));
});

test("ctx.roblox.erlc crosses the bridge one part at a time; joinLogs keeps joins and leaves; an erlc event runs its handler", { skip, timeout: 30_000 }, async () => {
  const bot = await version(`
    export const manifest = { erlc: { secret: "TAMPA_KEY", events: ["join", "leave"] }, erlcCommands: true };
    export default {
      async message(event, ctx) {
        const server = ctx.roblox.erlc();
        const [info, players, joins, kills] = await Promise.all([server.server(), server.players(), server.joinLogs(), server.killLogs()]);
        const answer = await ctx.roblox.erlc("OTHER_KEY").command(":h hello", { reason: "shift" });
        await ctx.reply([info.name, players.length, joins.map(entry => entry.type).join("+"), kills.length, answer.message].join(" "));
      },
      async erlc(event, ctx) {
        await ctx.discord.send("c1", event.server.name + ": " + event.entries.map(entry => entry.type + " " + entry.player.name).join(", "));
      },
    };
  `);
  assert.deepEqual(bot.manifest.erlc, { secret: "TAMPA_KEY", events: ["join", "leave"] });
  const { host, calls } = fakeHost();
  const snapshot = {
    id: "srv1", server: { name: "Tampa RP", ownerId: 1, coOwnerIds: [], players: 1, maxPlayers: 40, joinKey: "t", accountVerification: "Disabled", teamBalance: false },
    players: [{ name: "Ana", id: 10, team: "Police", permission: "Normal", callsign: null, wantedStars: 0, location: null }], queue: [], staff: { admins: [], mods: [], helpers: [] }, vehicles: [],
    logs: [{ type: "join" as const, at: 1, player: { name: "Ana", id: 10 } }, { type: "kill" as const, at: 2, killer: { name: "Ana", id: 10 }, killed: { name: "Ben", id: 11 } }, { type: "leave" as const, at: 3, player: { name: "Ben", id: 11 } }],
  };
  const roblox = {
    erlc: async (secret: string | null) => (calls.push(["erlc", secret]), snapshot),
    erlcCommand: async (secret: string | null, command: string, options: unknown) => (calls.push(["erlcCommand", secret, command, options]), { message: "Success" }),
  } as unknown as BotHost["roblox"];
  const outcome = await run(bot, events.message, { ...host, roblox });
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(calls.find(call => call[0] === "reply"), ["reply", "message", "Tampa RP 1 join+leave 1 Success"]);
  assert.deepEqual(calls.filter(call => call[0] === "erlcCommand"), [["erlcCommand", "OTHER_KEY", ":h hello", { reason: "shift" }]]);
  assert.ok(calls.filter(call => call[0] === "erlc").every(call => call[1] === null));
  const heard = await run(bot, events.erlc, host);
  assert.equal(heard.ok, true, heard.error);
  assert.deepEqual(calls.at(-1), ["send", "c1", "Tampa RP: join Ana"]);
});

test("ctx.games.status crosses the sandbox bridge", { skip }, async () => {
  const bot = await version(`
    import type { Bot, Games, GameStatus } from "camel-bots";
    export const manifest = {};
    export default { async message(event, ctx) {
      const games: Games = ctx.games;
      const result: GameStatus = await games.status({ kind: "minecraft", host: "play.example.com" });
      await ctx.reply(result.online ? result.motd + ": " + result.players.online : "offline");
    } } satisfies Bot;
  `);
  const { host, db } = fakeHost();
  try {
    const recorded: any[] = [];
    host.games = { status: async input => { recorded.push(input); return { online: true, motd: "Hello", players: { online: 2, max: 10 }, latencyMs: 12 }; } };
    const discord = new RecordingDiscordHost(events.message as any);
    host.discord = discord;
    const result = await run(bot, events.message as MessageEvent, host);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(recorded, [{ kind: "minecraft", host: "play.example.com" }]);
    assert.match(JSON.stringify(discord.actions), /Hello: 2/);
  } finally { db.close(); }
});

test("feed handler, manifest and ctx.feeds cross the sandbox bridge", { skip }, async () => {
  const url = "https://example.com/feed";
  const bot = await version(`
    export const manifest = { feeds: [{ url: "${url}", name: "news" }] };
    export default { async feed(event, ctx) {
      await ctx.feeds.watch(event.feed.url, "latest");
      await ctx.feeds.list(); await ctx.feeds.read(event.feed.url); await ctx.feeds.unwatch(event.feed.url);
      await ctx.discord.send("c1", event.item.title);
    } };
  `);
  const { host, calls } = fakeHost();
  host.feeds = {
    watch: async (...args) => { calls.push(["watch", ...args]); },
    unwatch: async (...args) => { calls.push(["unwatch", ...args]); },
    list: async () => { calls.push(["list"]); return [{ url }]; },
    read: async (...args) => { calls.push(["read", ...args]); return [events.feed.item]; },
  };
  assert.deepEqual(bot.manifest.feeds, [{ url, name: "news" }]);
  assert.equal((await run(bot, events.feed, host)).ok, true);
  assert.deepEqual(calls.slice(0,4), [["watch", url, "latest"], ["list"], ["read", url], ["unwatch", url]]);
  await assert.rejects(version(`export const manifest = { feeds: [{ url: "${url}" }] }; export default { command() {} };`), /feed handler/);
});

test("configuration is a frozen snapshot per event; change handlers see their own committed revision", { skip }, async () => {
  const { host } = fakeHost();
  let count = 3, reads = 0;
  host.config = async () => { reads++; return { count }; };
  host.ai = async () => { count = 8; return { text: "changed externally" }; };
  const built = await bundleBot({ "bot.ts": `
    export const manifest = { config: { count: { type: "number", label: "Count", default: 2 } } };
    export default {
      async message(e, ctx) {
        if (!Object.isFrozen(ctx.config)) throw new Error("mutable config");
        const before = ctx.config.count;
        await ctx.ai("wait");
        if (ctx.config.count !== before) throw new Error("changed mid-event");
        ctx.log(ctx.config.count);
      },
      configChanged(e, ctx) {
        if (ctx.config.count !== e.newValues.count) throw new Error("wrong revision");
        ctx.log(e.oldValues.count, ctx.config.count, e.user.id);
        throw new Error("handler failed after settings committed");
      }
    };
  ` }, "bot.ts", { pool });
  const version = { ...built, bot: "b1", version: 1, createdAt: 0 };
  assert.ok(built.handlers.includes("configChanged"));
  const first = await runEvent({ version, event: events.message, host, pool });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.match(first.logs[0]!.message, /3/);
  assert.equal(reads, 1);
  const second = await runEvent({ version, event: events.message, host, pool });
  assert.equal(second.ok, true);
  assert.match(second.logs[0]!.message, /8/);
  const change = await runEvent({ version, event: { ...events.configChanged, oldValues: { count: 2 }, newValues: { count: 4 } }, host, pool });
  assert.equal(change.ok, false);
  assert.match(change.error!, /handler failed after settings committed/);
  assert.match(change.logs[0]!.message, /2.*4.*u1/);
  assert.equal(reads, 2, "notifications use their own new snapshot");
  delete host.config;
  const defaults = await runEvent({ version, event: events.message, host, pool });
  assert.equal(defaults.ok, true);
  assert.match(defaults.logs[0]!.message, /2/);
});

test("configuration notifications expose guild revisions and normalize notifications queued by the previous runtime", { skip }, async () => {
  const { host } = fakeHost();
  host.config = async () => { throw new Error("a notification must not read newer settings"); };
  const built = await bundleBot({ "bot.ts": `
    export default {
      configChanged(event, ctx) {
        if (!Object.isFrozen(ctx.config)) throw new Error("mutable config");
        ctx.log(JSON.stringify({ scope: event.scope, baseRevision: event.baseRevision, guild: event.guild, value: ctx.config.count }));
      }
    };
  ` }, "bot.ts", { pool });
  const version = { ...built, bot: "b1", version: 1, createdAt: 0 };
  const guildEvent: BotEvent = { ...events.configChanged, guild: "g1", scope: "guild", baseRevision: 7, revision: 2, newValues: { count: 4 } };
  const guild = await runEvent({ version, event: guildEvent, host, pool });
  assert.equal(guild.ok, true, JSON.stringify(guild));
  assert.deepEqual(JSON.parse(guild.logs[0]!.message), { scope: "guild", baseRevision: 7, guild: "g1", value: 4 });
  const { scope: _scope, baseRevision: _baseRevision, ...legacy } = { ...events.configChanged, revision: 8, newValues: { count: 3 } };
  // Old inbox JSON predates these required type fields and reaches the runtime without TypeScript validation.
  const previous = await runEvent({ version, event: legacy as unknown as BotEvent, host, pool });
  assert.equal(previous.ok, true, JSON.stringify(previous));
  assert.deepEqual(JSON.parse(previous.logs[0]!.message), { scope: "bot", baseRevision: 8, guild: null, value: 3 });
});
