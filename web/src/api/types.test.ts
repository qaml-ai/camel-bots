import { expect, it } from "vitest";
import { botPageSummarySchema, viewedAs } from "./pages";
import { activitySchema, ApiError, botSchema, checkSchema, emailCodeSentSchema, helpSentSchema, logSchema, opsHealthSchema, previewRunSchema, publicBotSchema, publicBotTextSchema, publicLinkSchema, serverIdentitySchema, versionSchema } from "./types";

// Payloads shaped as the server's openapi.json describes them.

it("reads health from Node and Cloudflare Workers", () => {
  const at = "2026-11-28T00:00:00.000Z";
  const summary = {
    open_findings: 2, camelrun_spent_usd: null, camelrun_cap_usd: null, guilds: 10,
    gateway_closed_24h: 1, gateway_stalled_24h: 0, gateway_fatal_24h: 0, last_deploy: { sha: "abc1234", at },
  };
  const node = { rows: [{ node: "node-1", live: true, bots: 0, sha: "abc1234", started_at: at, gateway: null }], summary };
  expect(opsHealthSchema.parse(node)).toEqual(node);
  const worker = { rows: [], summary: {
    ...summary, runtime: "cloudflare-workers", nodes: "none: production is one Cloudflare Worker, so there are no node rows",
    gateway_closed_24h: null, gateway_stalled_24h: null, gateway_fatal_24h: null, last_deploy: { version: "worker-version-id", at },
  } };
  expect(opsHealthSchema.parse(worker)).toEqual(worker);
  expect(opsHealthSchema.parse({ ...worker, summary: { ...worker.summary, last_deploy: null } }).summary.last_deploy).toBeNull();
});

it("reads owner texts without facts and ready-made texts from older nodes", () => {
  const text = { code: "demo", kind: "privacy", text: "Owner words", updatedAt: "2026-11-10T00:00:00Z",
    bot: { name: "mochi", avatarEmoji: null, avatarColor: null, picture: null, about: null, commands: [], asks: [] } };
  expect(publicBotTextSchema.parse(text).facts).toBeUndefined();
  const facts = { storage: "server", sharedData: false, messages: "all", dms: false,
    history: true, members: false, presence: false, listen: false, recordVoice: false };
  expect(publicBotTextSchema.parse({ ...text, text: null, facts }).facts).toEqual(facts);
  expect(publicBotTextSchema.parse({ ...text, text: null, facts: { ...facts, ownApp: false, reactions: true, edits: true, voice: true } }).facts)
    .toMatchObject({ reactions: true, edits: true, voice: true });
});

it("reads public pages from older nodes without page metadata or ownApp", () => {
  const oldLink = { on: false, url: null, available: true, canTurnOn: false, why: "own_app", servers: 0 };
  expect(publicLinkSchema.parse(oldLink).page).toBeUndefined();
  const oldBot = { code: "demo", addUrl: "/b/demo/add", bot: { name: "mochi", avatarEmoji: "🎲", avatarColor: null, picture: null, about: null, commands: [], asks: [] } };
  expect(publicBotSchema.parse(oldBot).ownApp).toBeUndefined();
  expect(publicBotSchema.parse({ ...oldBot, ownApp: true }).ownApp).toBe(true);
  const page = { url: "https://bots.example/b/demo", ownApp: true, portalUrl: "https://discord.com/developers/applications/1/information",
    terms: { url: "https://bots.example/b/demo/terms", edited: false, updatedAt: "2026-11-10T20:00:00Z" },
    privacy: { url: "https://bots.example/b/demo/privacy", edited: true, updatedAt: "2026-11-10T21:00:00Z" } };
  expect(publicLinkSchema.parse({ ...oldLink, page }).page).toEqual(page);
});

it("reads a bot: ISO times to ms, unnamed guilds and channels filled in", () => {
  const bot = botSchema.parse({
    id: "b0123", name: "mochi", description: "Rolls dice", avatarEmoji: "🎲", status: "live", releasedVersion: 2,
    bindings: [{ guildId: "900000000000000001", guildName: null, channelId: "910000000000000001", channelName: "general", camelInstalled: true }],
    updatedAt: "2026-10-07T12:00:00.000Z", draftChanged: true, lastActivityAt: null,
  });
  expect(bot.updatedAt).toBe(Date.parse("2026-10-07T12:00:00.000Z"));
  expect(bot.bindings[0].guildName).toBe("your server");
  expect(bot.draftChanged).toBe(true);
  // An older server sends no camelInstalled: the bot still reads (a deploy runs both for a while).
  const older = botSchema.parse({ ...bot, updatedAt: "2026-10-07T12:00:00.000Z", bindings: [{ guildId: "900000000000000001", guildName: null, channelId: "910000000000000001", channelName: "general" }] });
  expect(older.bindings[0].camelInstalled).toBeUndefined();
});

it("keeps the manifest's commands it can read and skips the rest", () => {
  const check = checkSchema.parse({ ok: true, problems: [], manifest: { commands: [{ name: "roll", description: "Roll", options: [{ name: "sides", description: "n", type: "integer" }] }, { nope: 1 }], schedules: [] } });
  expect(check.manifest?.commands).toEqual([{ name: "roll", description: "Roll", options: [{ name: "sides", description: "n", type: "integer" }] }]);
});

it("shows preview messages it can't draw as a note instead of failing", () => {
  const result = previewRunSchema.parse({
    seq: 1, rev: 2, at: 0, actor: "person", kind: "run", code: "saved", clientId: null, request: { kind: "message", content: "hi", messageId: "1", mentionsBot: true },
    outcome: { ok: true, wallMs: 12, logs: [] }, costUsd: 0,
    actions: [{ type: "reply", message: { content: "hi", embeds: [{ title: "t" }] } }, { type: "send", message: { poll: { question: "?" }, components: "weird" } }, { type: "react", emoji: "👋" }],
  });
  expect(result.actions?.[0].message).toEqual({ content: "hi", embeds: [{ title: "t" }] });
  expect(result.actions?.[1].message?.content).toMatch(/can't show/);
  expect(result.actions?.[2].message).toBeUndefined();
  // Still running: no outcome or actions yet.
  expect(previewRunSchema.parse({ seq: 2, rev: 3, at: 0, actor: "builder", kind: "run", code: "draft", clientId: null, request: { kind: "command", command: "roll" }, outcome: null, actions: null, costUsd: 0 }).outcome).toBeNull();
});

it("reads a server's look from an API older or newer than the page (a deploy runs both for a while)", () => {
  const server = {
    guildId: "900000000000000001", guildName: "Cozy Corner", identity: null, others: [], reason: "none", identityAddedAt: null,
    why: "camelBot's own look: no bot here has one yet", notShown: null, state: "partial", error: "About me updated here, name not yet.", appliedAt: null, retryAt: null,
    grantUrl: "https://discord.com/oauth2/authorize?client_id=1",
  };
  expect(serverIdentitySchema.parse(server).state).toBe("partial");
  // An older API: no grantUrl. A newer one: a state this page doesn't know reads as pending, with the API's words.
  const { grantUrl: _, ...older } = server;
  expect(serverIdentitySchema.parse({ ...older, state: "applied" }).grantUrl).toBeUndefined();
  expect(serverIdentitySchema.parse({ ...server, state: "something_new" })).toMatchObject({ state: "pending", error: "About me updated here, name not yet." });
});

it("reads a bot's list of pages from a node older than this page (a deploy runs both for a while)", () => {
  // Today's node says who each page is for and its change id. The node before sent the id and the title alone.
  const now = [{ id: "index", title: "Leaderboard", access: "member", sourceHash: "abc" }, { id: "index", title: "Settings", access: "guildAdmin", sourceHash: "def", generated: true }];
  expect(botPageSummarySchema.array().parse(now)).toEqual(now);
  const older = [{ id: "index", title: "Leaderboard" }, { id: "tickets", title: "Tickets" }];
  expect(botPageSummarySchema.array().parse(older)).toEqual(older);
  // Something else in their place is still refused.
  expect(botPageSummarySchema.safeParse({ id: "index", title: "Leaderboard", access: "everyone" }).success).toBe(false);
});

it("leaves `as` out for the owner's own view: the one rule for what is sent and what the cache keeps", () => {
  expect([viewedAs(), viewedAs("owner"), viewedAs("admin"), viewedAs("member")]).toEqual([undefined, undefined, "admin", "member"]);
});

it("reads versions, events and logs", () => {
  expect(versionSchema.parse({ version: 3, createdAt: "2026-10-07T12:00:00Z", released: true, manifest: { commands: ["roll"], schedules: [] } }).createdAt).toBeTypeOf("number");
  const event = activitySchema.parse({ id: "7", version: 3, kind: "command", ok: false, reason: "code", error: "TypeError: x", wallMs: 20, cpuMs: 3, at: "2026-10-07T12:00:00Z", name: "roll", user: { id: "1", name: "kit" }, channelName: null });
  expect(event.name).toBe("roll");
  // Whether the bot ignored it; an older API leaves it out, which stays unknown.
  expect(event.ignored).toBeUndefined();
  expect(activitySchema.parse({ id: "8", kind: "message", ok: true, wallMs: 3, at: "2026-10-07T12:00:00Z", name: null, user: null, channelName: null, ignored: true }).ignored).toBe(true);
  expect(logSchema.parse({ id: "1", eventId: "7", level: "debug", message: "m", at: "2026-10-07T12:00:00Z" }).level).toBe("info");
});

it("reads a code on its way and a help request sent, and keeps a 429's wait", () => {
  expect(emailCodeSentSchema.parse({ address: "pat@example.com", expiresInSeconds: 900, resendInSeconds: 60 }).resendInSeconds).toBe(60);
  expect(helpSentSchema.parse({ id: "HR-7KQ2", replyEmail: null, created: true })).toEqual({ id: "HR-7KQ2", replyEmail: null, created: true });
  expect(new ApiError(429, "code_cooldown", "You can ask for another code in 42 s.", 42).retryAfter).toBe(42);
  expect(new ApiError(400, "code_wrong", "That code isn't right.").retryAfter).toBeUndefined();
});

it("API errors parse and preserve creator profiles without losing fallback text", () => {
  const profile = { platform: "youtube", handle: "Sky_Clips", url: "https://www.youtube.com/@Sky_Clips" };
  const error = new ApiError(409, "video_new_profile", "Add this profile.", undefined, { ...profile, key: "ignored" });
  expect(error.profile).toEqual(profile);
  expect(error.message).toBe("Add this profile.");
  expect(new ApiError(409, "profile_taken", "Taken.", undefined, { ...profile, platform: "unknown" }).profile).toBeUndefined();
  expect(new ApiError(409, "video_new_profile", "Older server.").profile).toBeUndefined();
});
