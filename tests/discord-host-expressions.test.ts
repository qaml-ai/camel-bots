// ctx.discord's pins, emojis, stickers and scheduled events (src/discord/host.ts, expressions.ts, scheduled-events.ts):
// their manifest opt-ins and the permissions servers are asked for, the bot's own channels and servers only, an
// image's type read from its bytes, once per key across a retried handler, what the bot made against what it didn't
// (the moderation breaker counts deleting the latter), against Discord faked at its HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { Permissions } from "../src/discord/api.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, createLimiter } from "../src/discord/host.ts";
import { BOT_PERMISSIONS, botPermissions, permissionNames } from "../src/discord/install.ts";
import type { BreakerLimits } from "../src/discord/breaker.ts";
import { stickersOf } from "../src/discord/messages.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const BOUND = "200000000000000001";
const ELSEWHERE = "200000000000000009";
const VOICE = "200000000000000002";
const TEXT = "200000000000000003";
const ANA = "300000000000000001";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const GIF = new Uint8Array([...Buffer.from("GIF89a"), 1, 0, 1, 0]);

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });

/** What the fake Discord holds: the server's emojis, stickers and scheduled events. */
let emojis: Map<string, { id: string; name: string; animated?: boolean; roles?: string[] }>;
let stickers: Map<string, { id: string; name: string; tags: string; description: string; format_type: number }>;
let events: Map<string, Record<string, any>>;
const missing = (code: number, message: string) => ({ status: 404, body: { code, message } });

beforeEach(() => {
  fake.requests.length = 0;
  emojis = new Map([["600000000000000001", { id: "600000000000000001", name: "theirs" }]]);
  stickers = new Map([["610000000000000001", { id: "610000000000000001", name: "their sticker", tags: "x", description: "", format_type: 1 }]]);
  events = new Map([["620000000000000001", { id: "620000000000000001", guild_id: GUILD, name: "Theirs", scheduled_start_time: "2030-01-01T00:00:00.000Z", status: 1, entity_type: 3, entity_metadata: { location: "Park" }, scheduled_end_time: "2030-01-01T01:00:00.000Z" }]]);
  fake.handler = (req) => {
    const path = req.path.split("?")[0]!;
    if (req.method === "GET" && path === "/users/@me") return { body: { id: "500000000000000009", username: "camel", bot: true } };
    if (/^\/channels\/\d+\/messages\/pins\/\d+$/.test(path)) return { status: 204 };
    if (/^\/channels\/\d+\/messages\/pins$/.test(path)) {
      return { body: { has_more: false, items: [{ pinned_at: "2026-10-01T00:00:00.000Z", message: { id: "700000000000000001", channel_id: BOUND, content: "rules", author: { id: ANA, username: "ana" }, timestamp: "2026-09-30T00:00:00.000Z" } }] } };
    }
    if (path === `/channels/${VOICE}`) return { body: { id: VOICE, type: 2, guild_id: GUILD } };
    if (path === `/channels/${TEXT}`) return { body: { id: TEXT, type: 0, guild_id: GUILD } };
    const collection = (name: string, map: Map<string, any>, code: number, make: (req: RecordedRequest, id: string) => any) => {
      if (path === `/guilds/${GUILD}/${name}`) {
        if (req.method === "GET") return { body: [...map.values()] };
        const id = fake.nextId();
        map.set(id, make(req, id));
        return { body: map.get(id) };
      }
      const m = new RegExp(`^/guilds/\\d+/${name}/(\\d+)$`).exec(path);
      if (!m) return undefined;
      const found = map.get(m[1]!);
      if (!found || !path.startsWith(`/guilds/${GUILD}/`)) return missing(code, "Unknown");
      if (req.method === "DELETE") { map.delete(m[1]!); return { status: 204 }; }
      if (req.method === "PATCH") Object.assign(found, req.body);
      return { body: found };
    };
    return collection("emojis", emojis, 10014, (r, id) => ({ id, name: r.body.name, animated: String(r.body.image).startsWith("data:image/gif"), roles: r.body.roles ?? [] }))
      ?? collection("stickers", stickers, 10060, (r, id) => ({ id, name: r.fields!.name, tags: r.fields!.tags, description: r.fields!.description, format_type: r.files![0]!.type === "image/gif" ? 4 : 1 }))
      ?? collection("scheduled-events", events, 10070, (r, id) => ({ id, guild_id: GUILD, ...r.body }));
  };
});

const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "ex1", name: "ex" });
await directory.bind("ex1", GUILD, [BOUND]);

const messageEvent = (fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot: "ex1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "!go", mentionsBot: true }, ...fields,
});
type Capabilities = Partial<Record<"pins" | "history" | "manageExpressions" | "scheduledEvents" | "manageEvents", boolean>>;
const host = (capabilities: Capabilities, options: { event?: MessageEvent; breaker?: BreakerLimits; logs?: string[] } = {}) => new DiscordBotHost({
  rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: options.event ?? messageEvent(), maxActionsPerEvent: 100,
  capabilities, createLimiter: createLimiter(), moderationLimiter: new SendLimiter({ limit: 1000, windowMs: 60_000 }), threads: new ThreadMap(),
  ...(options.breaker ? { breaker: options.breaker } : {}), ...(options.logs ? { log: (message: string) => options.logs!.push(message) } : {}),
});
const refused = (pattern: RegExp) => (error: unknown) => error instanceof HostError && pattern.test(error.message);

test("pin and unpin take any message in the bot's channels with `pins` (Pin Messages); listPins reads them", async () => {
  const logs: string[] = [];
  await host({ pins: true }, { logs }).pin(BOUND, "700000000000000001", { reason: "rules" });
  await host({ pins: true }).unpin(BOUND, "700000000000000001", {});
  const [pinned, unpinned] = fake.requests.filter((r) => r.path.includes("/pins/"));
  assert.deepEqual([pinned?.method, pinned?.path, decodeURIComponent(String(pinned?.headers["x-audit-log-reason"]))], ["PUT", `/channels/${BOUND}/messages/pins/700000000000000001`, "camel bot ex (ex1): rules"]);
  assert.equal(unpinned?.method, "DELETE");
  assert.deepEqual(logs, [`pinned message 700000000000000001 in channel ${BOUND} (reason: rules)`]);
  await assert.rejects(host({}).pin(BOUND, "700000000000000001", {}), refused(/pin needs `pins: true` in the bot's manifest/));
  await assert.rejects(host({ pins: true }).pin(ELSEWHERE, "700000000000000001", {}), refused(/isn't added to channel/));
  const pins = await host({ history: true }).listPins(BOUND, { before: Date.parse("2026-10-02T00:00:00Z") });
  assert.deepEqual(pins.map((p) => [p.id, p.content, p.pinnedAt]), [["700000000000000001", "rules", Date.parse("2026-10-01T00:00:00Z")]]);
  assert.match(fake.find("GET", /\/messages\/pins\?/)[0]!.path, /limit=50&before=2026-10-02T00%3A00%3A00.000Z$/);
  assert.equal(botPermissions({ pins: true }), BOT_PERMISSIONS | Permissions.PIN_MESSAGES);
  assert.deepEqual(permissionNames(botPermissions({ pins: true }) & ~BOT_PERMISSIONS), ["Pin Messages"]);
});

test("createEmoji makes a server emoji once per key from an image's bytes; listEmojis says which are the bot's", async () => {
  const event = messageEvent({ delivery: snowflake() });
  const made = await host({ manageExpressions: true }, { event }).createEmoji({ name: "party_cat", image: { data: GIF }, roles: ["400000000000000001"] });
  assert.deepEqual([made.name, made.animated, made.mention, made.mine], ["party_cat", true, `<a:party_cat:${made.id}>`, true]);
  const post = fake.find("POST", `/guilds/${GUILD}/emojis`)[0]!;
  assert.deepEqual(post.body, { name: "party_cat", image: `data:image/gif;base64,${Buffer.from(GIF).toString("base64")}`, roles: ["400000000000000001"] });
  // A retried event's same create gets the first one's.
  assert.equal((await host({ manageExpressions: true }, { event }).createEmoji({ name: "party_cat", image: { data: GIF } })).id, made.id);
  assert.equal(fake.find("POST", `/guilds/${GUILD}/emojis`).length, 1);
  const listed = await host({}).listEmojis(null);
  assert.deepEqual(listed.map((e) => [e.name, e.mine]), [["theirs", false], ["party_cat", true]]);
  // Its type is its bytes', not its name's; Discord's size limit, before Discord is asked.
  await assert.rejects(host({ manageExpressions: true }).createEmoji({ name: "x1", image: { data: new Uint8Array([1, 2, 3, 4]), contentType: "image/png" } }), refused(/an emoji is a PNG, JPEG, GIF or WebP/));
  await assert.rejects(host({ manageExpressions: true }).createEmoji({ name: "big", image: { data: new Uint8Array([...PNG, ...new Uint8Array(300 * 1024)]) } }), refused(/Discord takes an emoji of 256 KiB at most/));
  await assert.rejects(host({ manageExpressions: true }).createEmoji({ name: "no spaces", image: { data: PNG } }), refused(/name must be 2-32 letters/));
  await assert.rejects(host({}).createEmoji({ name: "nope", image: { data: PNG } }), refused(/createEmoji needs `manageExpressions: true`/));
  assert.equal(botPermissions({ manageExpressions: true }), BOT_PERMISSIONS | Permissions.CREATE_GUILD_EXPRESSIONS | Permissions.MANAGE_GUILD_EXPRESSIONS);
});

test("createSticker sends Discord's form; deleteSticker of its own isn't counted", async () => {
  const made = await host({ manageExpressions: true }).createSticker({ name: "wave", tags: "👋", description: "hello there", image: { data: PNG } });
  const post = fake.find("POST", `/guilds/${GUILD}/stickers`)[0]!;
  assert.deepEqual(post.fields, { name: "wave", tags: "👋", description: "hello there" });
  assert.deepEqual(post.files!.map((f) => [f.field, f.name, f.type, f.data.length]), [["file", "sticker.png", "image/png", PNG.length]]);
  assert.deepEqual([made.name, made.format, made.url, made.mine], ["wave", "png", `https://media.discordapp.net/stickers/${made.id}.png`, true]);
  await host({ manageExpressions: true }).deleteSticker(made.id, {});
  assert.equal(stickers.has(made.id), false);
  assert.deepEqual([...directory.actions.get("ex1")!.values()].filter((a) => a.target === made.id).map((a) => a.action), ["deleteSticker"]);
  await assert.rejects(host({ manageExpressions: true }).createSticker({ name: "w", tags: "x", image: { data: PNG } }), refused(/name must be 2-30 characters/));
  await assert.rejects(host({ manageExpressions: true }).createSticker({ name: "jpeg", tags: "x", image: { data: new Uint8Array([0xff, 0xd8, 0xff, 0]) } }), refused(/a sticker is a PNG, APNG or GIF/));
});

test("the moderation breaker counts emojis and stickers deleted that the bot didn't make", async () => {
  await directory.upsertBot({ id: "ex2", name: "wiper" });
  await directory.bind("ex2", GUILD, [BOUND]);
  const breaker: BreakerLimits = { windowMin: 10, cooloffMin: 30, max: { members: 20, channels: 5, roles: 5, expressions: 2, events: 5, messages: 500, joins: 50, voice: 60, ranks: 60, erlc: 20 } };
  const h = () => host({ manageExpressions: true }, { event: messageEvent({ bot: "ex2", delivery: snowflake() }), breaker });
  // Its own: never counted.
  for (let n = 0; n < 3; n++) await h().deleteEmoji((await h().createEmoji({ name: `own_${n}`, image: { data: PNG } })).mention, {});
  for (const id of ["600000000000000002", "600000000000000003", "600000000000000004"]) emojis.set(id, { id, name: `e${id.slice(-1)}` });
  await h().deleteEmoji("<:theirs:600000000000000001>", { reason: "cleanup" });
  await h().deleteSticker("610000000000000001", {});
  await assert.rejects(h().deleteEmoji("600000000000000002", {}), refused(/^camel bots stopped this bot's .*deletes of emojis and stickers.*: more than 2 emojis and stickers deleted in 10 minutes/));
  assert.ok(emojis.has("600000000000000002"));
  assert.deepEqual([(await directory.breaker("ex2"))?.kind, (await directory.breaker("ex2"))?.count], ["expressions", 3]);
  await assert.rejects(h().deleteEmoji("609999999999999999", {}), refused(/deleteEmoji takes an emoji of a server the bot is added to/));
});

test("scheduled events: made in a voice channel or at a location, the bot's own changed with `scheduledEvents`, anyone's with `manageEvents`", async () => {
  await directory.upsertBot({ id: "ev1", name: "events" });
  await directory.bind("ev1", GUILD, [BOUND]);
  const breaker: BreakerLimits = { windowMin: 10, cooloffMin: 30, max: { members: 20, channels: 5, roles: 5, expressions: 10, events: 1, messages: 500, joins: 50, voice: 60, ranks: 60, erlc: 20 } };
  const h = (capabilities: Capabilities) => host(capabilities, { event: messageEvent({ bot: "ev1", delivery: snowflake() }), breaker });
  const start = Date.parse("2030-06-01T18:00:00Z");
  const voice = await h({ scheduledEvents: true }).createScheduledEvent({ name: "Game night", start, channel: VOICE, description: "Bring snacks" });
  assert.deepEqual(fake.find("POST", `/guilds/${GUILD}/scheduled-events`)[0]!.body, {
    name: "Game night", description: "Bring snacks", scheduled_start_time: "2030-06-01T18:00:00.000Z", entity_type: 2, channel_id: VOICE, privacy_level: 2,
  });
  assert.deepEqual([voice.channel, voice.status, voice.mine, voice.url], [VOICE, "scheduled", true, `https://discord.com/events/${GUILD}/${voice.id}`]);
  // At a location without an end: an hour long, as Discord asks for an end there.
  const room = await h({ scheduledEvents: true }).createScheduledEvent({ name: "Room 2 booking", start, location: "Room 2" });
  assert.deepEqual([room.location, room.end], ["Room 2", start + 3_600_000]);
  await assert.rejects(h({ scheduledEvents: true }).createScheduledEvent({ name: "x", start, channel: TEXT }), refused(/a voice or stage channel/));
  await assert.rejects(h({ scheduledEvents: true }).createScheduledEvent({ name: "x", start: Date.now() - 1000, location: "y" }), refused(/start must be in the future/));
  await assert.rejects(h({}).createScheduledEvent({ name: "x", start, location: "y" }), refused(/needs `scheduledEvents: true` or `manageEvents: true`/));

  const started = await h({ scheduledEvents: true }).editScheduledEvent(room.id, { status: "active", name: "Room 2 (now)" });
  assert.deepEqual([started.status, started.name], ["active", "Room 2 (now)"]);
  assert.deepEqual(fake.find("PATCH", `/guilds/${GUILD}/scheduled-events/${room.id}`)[0]!.body, { name: "Room 2 (now)", status: 2 });
  // Someone else's: only with manageEvents.
  await assert.rejects(h({ scheduledEvents: true }).editScheduledEvent("620000000000000001", { name: "Mine now" }), refused(/takes a scheduled event the bot made .* `manageEvents: true`/));
  const moved = await h({ manageEvents: true }).editScheduledEvent("620000000000000001", { channel: VOICE });
  assert.deepEqual([moved.channel, moved.mine], [VOICE, false]);
  const listed = await h({}).listScheduledEvents(null);
  assert.deepEqual(listed.map((e) => [e.name, e.mine]), [["Theirs", false], ["Game night", true], ["Room 2 (now)", true]]);

  // Deleting its own isn't counted; deleting others' is, past the limit.
  await h({ scheduledEvents: true }).deleteScheduledEvent(voice.id);
  await h({ scheduledEvents: true }).deleteScheduledEvent(room.id);
  events.set("620000000000000002", { ...events.get("620000000000000001"), id: "620000000000000002" });
  await h({ manageEvents: true }).deleteScheduledEvent("620000000000000001");
  await assert.rejects(h({ manageEvents: true }).deleteScheduledEvent("620000000000000002"), refused(/deletes of scheduled events.*more than 1 scheduled events deleted/));
  assert.ok(events.has("620000000000000002"));
  assert.equal(botPermissions({ scheduledEvents: true }), BOT_PERMISSIONS | Permissions.CREATE_EVENTS);
  assert.equal(botPermissions({ manageEvents: true }), BOT_PERMISSIONS | Permissions.CREATE_EVENTS | Permissions.MANAGE_EVENTS);
});

test("a message's stickers: each with its image on Discord's CDN, none for a Lottie one", () => {
  assert.deepEqual(stickersOf({ sticker_items: [{ id: "630000000000000001", name: "hi", format_type: 4 }, { id: "630000000000000002", name: "lottie", format_type: 3 }] }), [
    { id: "630000000000000001", name: "hi", format: "gif", url: "https://media.discordapp.net/stickers/630000000000000001.gif" },
    { id: "630000000000000002", name: "lottie", format: "lottie", url: null },
  ]);
});
