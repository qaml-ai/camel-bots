import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, MessageEvent, ScheduleEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, createLimiter } from "../src/discord/host.ts";
import { checkFiles } from "../src/discord/files.ts";
import { notAddedChannel } from "../src/discord/manage.ts";
import { DiscordApiError, DiscordRest } from "../src/discord/rest.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { resetDiscordGuard } from "../src/discord/invalid-requests.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const BOUND = "200000000000000001";
const EVENT_CHANNEL = "200000000000000002";
const ELSEWHERE = "200000000000000003";

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url });
const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "mochi1", name: "mochi" });
await directory.upsertBot({ id: "rex1", name: "rex" });
await directory.bind("mochi1", GUILD, [BOUND]);
await directory.bind("rex1", GUILD, [BOUND]);
beforeEach(() => {
  fake.requests.length = 0;
  fake.handler = () => undefined;
  // A test's refusals aren't the next test's (invalid-requests.ts remembers them for the same request).
  resetDiscordGuard();
});

const messageEvent = (bot = "mochi1"): MessageEvent => ({
  kind: "message",
  bot,
  guild: GUILD,
  channel: EVENT_CHANNEL,
  user: { id: "300000000000000001", name: "Ana" },
  at: Date.now(),
  message: { id: snowflake(), content: "mochi hi", mentionsBot: true },
});
const host = (event: BotEvent, options: { limiter?: SendLimiter; maxActionsPerEvent?: number } = {}) =>
  new DiscordBotHost({ rest, applicationId: APP, directory, limiter: options.limiter ?? new SendLimiter(), event, maxActionsPerEvent: options.maxActionsPerEvent });
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);

test("replying to a message references it and records the bot as its sender", async () => {
  const event = messageEvent();
  const { id } = await host(event).reply(event, { content: "hi @everyone", embeds: [{ title: "t" }] });
  const [req] = fake.requests;
  assert.equal(`${req!.method} ${req!.path}`, `POST /channels/${EVENT_CHANNEL}/messages`);
  assert.deepEqual(req!.body.message_reference, { message_id: event.message.id, fail_if_not_exists: false });
  assert.deepEqual(req!.body.allowed_mentions, { parse: ["users"], replied_user: true });
  assert.equal(req!.headers.authorization, "Bot t");
  assert.equal(await directory.sentBy(EVENT_CHANNEL, id!), "mochi1");
});

test("a delivered event's messages carry an enforced nonce: the same on a retry of the event, and not without a delivery", async () => {
  const event = { ...messageEvent(), delivery: "shared:MESSAGE_CREATE:1" };
  for (let run = 0; run < 2; run++) {
    const h = host(event);
    await h.reply(event, "one");
    await h.send(BOUND, "two");
  }
  const nonces = fake.requests.map(req => [req.body.nonce, req.body.enforce_nonce]);
  assert.equal(nonces.length, 4);
  assert.deepEqual(nonces.slice(2), nonces.slice(0, 2), "a retry's handler gets the same nonces");
  assert.notEqual(nonces[0]![0], nonces[1]![0], "each message its own");
  assert.ok(nonces.every(([nonce, enforce]) => typeof nonce === "string" && nonce.length <= 25 && enforce === true));
  // Another bot's (all share the shared app's user) differs; an event without a delivery has none.
  await host({ ...event, bot: "rex1" }).reply({ ...event, bot: "rex1" }, "one");
  assert.notEqual(fake.requests[4]!.body.nonce, nonces[0]![0]);
  const plain = messageEvent();
  await host(plain).reply(plain, "one");
  assert.equal(fake.requests[5]!.body.nonce, undefined);
  assert.equal(fake.requests[5]!.body.enforce_nonce, undefined);
});

test("files go up as multipart: files[n] and their attachments in payload_json; an edit's replace the message's", async () => {
  const event = messageEvent();
  const png = new Uint8Array([137, 80, 78, 71]);
  const h = host(event);
  await h.reply(event, { content: "look", files: [{ name: "cat.png", data: png }, { name: "notes.txt", data: Buffer.from("hi"), contentType: "text/plain" }], embeds: [{ image: { url: "attachment://cat.png" } }] });
  const [req] = fake.requests;
  assert.match(String(req!.headers["content-type"]), /^multipart\/form-data; boundary=/);
  assert.deepEqual(req!.body.attachments, [{ id: 0, filename: "cat.png" }, { id: 1, filename: "notes.txt" }]);
  assert.deepEqual(req!.body.embeds, [{ image: { url: "attachment://cat.png" } }]);
  assert.equal(req!.body.files, undefined);
  assert.deepEqual(req!.files!.map(file => [file.field, file.name, file.type, [...file.data]]), [["files[0]", "cat.png", "image/png", [...png]], ["files[1]", "notes.txt", "text/plain", [...Buffer.from("hi")]]]);

  const { id } = await h.send(BOUND, { files: [{ name: "a.png", data: png }] });
  await h.edit(BOUND, id, { content: "new", files: [{ name: "b.png", data: png }] });
  const edit = fake.requests.at(-1)!;
  assert.equal(`${edit.method} ${edit.path}`, `PATCH /channels/${BOUND}/messages/${id}`);
  assert.deepEqual([edit.body.attachments, edit.files!.map(file => file.name)], [[{ id: 0, filename: "b.png" }], ["b.png"]]);
  await h.edit(BOUND, id, "text only");
  assert.equal(fake.requests.at(-1)!.files, undefined);

  // Checked before anything is sent.
  fake.requests.length = 0;
  const bad = async (files: unknown, pattern: RegExp, embeds?: unknown) => assert.rejects(h.send(BOUND, { files, ...(embeds ? { embeds } : {}) } as never), refused(pattern));
  await bad(Array.from({ length: 11 }, (_, i) => ({ name: `${i}.png`, data: png })), /files has 11 items; the limit is 10/);
  await bad([{ name: "a.png", data: png }, { name: "a.png", data: png }], /used twice/);
  await bad([{ name: "../a.png", data: png }], /files\[0\]\.name must be/);
  await bad([{ name: "run.exe", data: png }], /a \.exe file; files are png/);
  for (const name of ["setup.bat", "a.zip", "page.html", "x.js"]) await bad([{ name, data: png }], /file; files are png/);
  // Text and data files people paste into a game or config (#291): by extension, or with their own type.
  assert.deepEqual(checkFiles([
    { name: "Sword.rbxmx", data: png }, { name: "Sword2.rbxmx", data: png, contentType: "application/xml" }, { name: "init.lua", data: png },
    { name: "config.yml", data: png }, { name: "clip.webm", data: png },
  ]).map(file => file.contentType), ["application/x-roblox-rbxmx", "application/xml", "text/x-lua", "application/yaml", "video/webm"]);
  await bad([{ name: "a.png", data: png, contentType: "text/html" }], /is text\/html/);
  await bad([{ name: "a.png", data: new Uint8Array() }], /is empty/);
  await bad([{ name: "a.png", data: new Uint8Array(20 * 1024 * 1024 + 1) }], /the limit is 20 MiB a file/);
  assert.equal(checkFiles([{ name: "a.png", data: new Uint8Array(15 * 1024 * 1024) }])[0]!.data.byteLength, 15 * 1024 * 1024, "over the old 10 MiB, under Discord's 20");
  await bad([1, 2, 3].map(i => ({ name: `${i}.png`, data: new Uint8Array(9 * 1024 * 1024) })), /over 24 MiB in all/);
  await bad([{ name: "a.png", data: png }], /names no file of this message/, [{ image: { url: "attachment://b.png" } }]);
  await assert.rejects(h.send(BOUND, { embeds: [{ thumbnail: { url: "attachment://a.png" } }] }), refused(/names no file/));
  assert.equal(fake.requests.length, 0);
});

test("reply only answers the event being handled", async () => {
  const event = messageEvent();
  const forged = { ...messageEvent("rex1") };
  await assert.rejects(host(event).reply(forged, "x"), refused(/event being handled/));
  await assert.rejects(host(event).reply({ ...event, kind: "command" } as unknown as BotEvent, "x"), refused(/event being handled/));
  const schedule: ScheduleEvent = { kind: "schedule", bot: "mochi1", name: "tick", guild: null, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() };
  await assert.rejects(host(schedule).reply(schedule, "x"), refused(/nothing to reply to/));
  assert.equal(fake.requests.length, 0);
});

test("send: bound channels and the event's channel only", async () => {
  const h = host(messageEvent());
  await h.send(BOUND, "to my channel");
  await h.send(EVENT_CHANNEL, "here");
  await assert.rejects(h.send(ELSEWHERE, "nope"), refused(/channels it is added to/));
  await assert.rejects(h.send("../../users/@me" as string, "nope"), refused(/channel id/));
  const schedule: ScheduleEvent = { kind: "schedule", bot: "mochi1", name: "tick", guild: null, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() };
  await host(schedule).send(BOUND, "scheduled");
  assert.deepEqual(fake.requests.filter((r) => r.method === "POST").map((r) => r.path), [`/channels/${BOUND}/messages`, `/channels/${EVENT_CHANNEL}/messages`, `/channels/${BOUND}/messages`]);
});

test("a channel the bot isn't added to is refused by id, and by name only in a server the bot is in", async () => {
  const OTHER_GUILD = "100000000000000009";
  let guild = GUILD;
  fake.handler = (req) => (req.method === "GET" && req.path === `/channels/${ELSEWHERE}` ? { body: { id: ELSEWHERE, type: 0, guild_id: guild, name: "verify-logs" } } : undefined);
  const said = async () => {
    const error = await host(messageEvent()).send(ELSEWHERE, "log").then(() => null, (e: unknown) => e);
    assert.ok(error instanceof HostError);
    return error.message;
  };
  const named = await said();
  assert.match(named, new RegExp(`isn't added to channel ${ELSEWHERE} \\(#verify-logs\\): it can only use the channels it is added to`));
  assert.deepEqual(notAddedChannel(`Error: ${named}`), { channel: ELSEWHERE, name: "verify-logs" });
  // Another owner's server, which the shared app also sees: its channel's name stays out of the error.
  guild = OTHER_GUILD;
  const unnamed = await said();
  assert.doesNotMatch(unnamed, /verify-logs/);
  assert.deepEqual(notAddedChannel(unnamed), { channel: ELSEWHERE, name: null });
  // Out of sight of the app: the id alone.
  fake.handler = (req) => (req.method === "GET" ? { status: 403, body: { code: 50001, message: "Missing Access" } } : undefined);
  assert.deepEqual(notAddedChannel(await said()), { channel: ELSEWHERE, name: null });
  assert.equal(notAddedChannel("Error: boom"), null);
  assert.equal(notAddedChannel(null), null);
});

test("an interaction in a channel the bot isn't added to: its reply, follow-up, component edit and sends there all work", async () => {
  const UNBOUND = "200000000000000099";
  const message = snowflake();
  const event: BotEvent = {
    kind: "interaction", bot: "mochi1", guild: GUILD, channel: UNBOUND, user: { id: "300000000000000001", name: "Ana" }, at: Date.now(),
    interaction: { id: snowflake(), token: "tok" }, customId: "verify", message: { id: message },
  };
  const h = host(event);
  await h.edit(UNBOUND, message, "Verified");
  await h.reply(event, { content: "You're verified", ephemeral: true });
  await h.send(UNBOUND, "welcome");
  await h.react(UNBOUND, message, "✅");
  assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path.split("?")[0]}`), [
    `PATCH /webhooks/${APP}/tok/messages/@original`, `POST /webhooks/${APP}/tok`, `POST /channels/${UNBOUND}/messages`,
    `PUT /channels/${UNBOUND}/messages/${message}/reactions/${encodeURIComponent("✅")}/@me`,
  ]);
});

test("send with ephemeral: in a command's own channel, its private reply; in any other channel, refused before anything is sent", async () => {
  const logs: string[] = [];
  const event: BotEvent = { kind: "command", bot: "mochi1", guild: GUILD, channel: EVENT_CHANNEL, user: { id: "300000000000000001", name: "Ana" }, at: Date.now(), name: "secret", options: {}, interaction: { id: snowflake(), token: "tok" } };
  const h = new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter(), event, log: (message, level) => logs.push(`${level}: ${message}`) });
  await assert.rejects(h.send(BOUND, { content: "the code is 42", ephemeral: true }), refused(/ephemeral is only for replies to commands and interactions: a message posted in a channel is seen by everyone there/));
  assert.equal(fake.requests.length, 0);
  const { id } = await h.send(EVENT_CHANNEL, { content: "the code is 42", ephemeral: true });
  assert.ok(id);
  // A public deferral: its "thinking…" goes, and the answer follows privately (as ctx.reply's would).
  assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path}`), [`DELETE /webhooks/${APP}/tok/messages/@original`, `POST /webhooks/${APP}/tok`]);
  assert.equal(fake.requests[1]!.body.flags & 64, 64);
  assert.equal(fake.requests[1]!.body.content, "the code is 42");
  assert.deepEqual(logs, ["warn: ctx.discord.send: the ephemeral message in the command's own channel went as its private reply (ctx.reply sends one)"]);
});

test("edit: a bot can only edit its own messages, even in a shared channel", async () => {
  const mochi = host(messageEvent("mochi1"));
  const rex = host(messageEvent("rex1"));
  const { id } = await mochi.send(BOUND, "mine");
  await mochi.edit(BOUND, id, { content: "edited", ephemeral: false });
  // A card made for a private reply, edited later: the flag is ignored, not refused.
  await mochi.edit(BOUND, id, { content: "edited again", ephemeral: true });
  await assert.rejects(rex.edit(BOUND, id, "hijack"), refused(/own messages/));
  await assert.rejects(mochi.edit(BOUND, snowflake(), "unknown"), refused(/own messages/));
  await assert.rejects(mochi.edit(BOUND, "1; drop", "x"), refused(/message id/));
  assert.deepEqual(
    fake.requests.map((r) => `${r.method} ${r.path}`),
    [`POST /channels/${BOUND}/messages`, `PATCH /channels/${BOUND}/messages/${id}`, `PATCH /channels/${BOUND}/messages/${id}`],
  );
  assert.equal(fake.requests[1]!.body.flags, undefined);
  assert.equal(fake.requests[2]!.body.flags, undefined);
});

test("delete: a bot can only delete its own messages; one already gone is done; a component's goes through its interaction", async () => {
  const mochi = host(messageEvent("mochi1"));
  const rex = host(messageEvent("rex1"));
  const { id } = await mochi.send(BOUND, "mine");
  await assert.rejects(rex.delete(BOUND, id), refused(/only delete its own messages/));
  await assert.rejects(mochi.delete(BOUND, snowflake()), refused(/only delete its own messages/));
  await assert.rejects(mochi.delete(BOUND, "1; drop"), refused(/message id/));
  await assert.rejects(mochi.delete(ELSEWHERE, id), refused(/channels it is added to/));
  await mochi.delete(BOUND, id);
  fake.handler = (req) => (req.method === "DELETE" ? { status: 404, body: { code: 10008, message: "Unknown Message" } } : undefined);
  await mochi.delete(BOUND, id);
  fake.handler = (req) => (req.method === "DELETE" ? { status: 403, body: { code: 50001, message: "Missing Access" } } : undefined);
  await assert.rejects(mochi.delete(BOUND, id), /Missing Access/);
  assert.deepEqual(fake.requests.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`),
    [`POST /channels/${BOUND}/messages`, ...Array(3).fill(`DELETE /channels/${BOUND}/messages/${id}`)]);

  fake.requests.length = 0;
  fake.handler = () => undefined;
  const message = snowflake();
  const event: BotEvent = {
    kind: "interaction", bot: "mochi1", guild: GUILD, channel: EVENT_CHANNEL, user: { id: "300000000000000001", name: "Ana" }, at: Date.now(),
    interaction: { id: snowflake(), token: "tok" }, customId: "remove", message: { id: message },
  };
  await host(event).delete(EVENT_CHANNEL, message);
  assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path}`), [`DELETE /webhooks/${APP}/tok/messages/@original`]);
  // Each counts as a Discord action against the per-event cap.
  await assert.rejects(host(event, { maxActionsPerEvent: 0 }).delete(EVENT_CHANNEL, message), refused(/at most 0 Discord actions/));
});

test("react: unicode and custom emoji are encoded into the path", async () => {
  const h = host(messageEvent());
  const target = snowflake();
  await h.react(EVENT_CHANNEL, target, "👍");
  await h.react(EVENT_CHANNEL, target, "<:party:123456789012345678>");
  await assert.rejects(h.react(EVENT_CHANNEL, target, ".."), HostError);
  await assert.rejects(h.react(ELSEWHERE, target, "👍"), refused(/channels it is added to/));
  assert.deepEqual(
    fake.requests.filter((r) => r.method === "PUT").map((r) => r.path),
    [`/channels/${EVENT_CHANNEL}/messages/${target}/reactions/%F0%9F%91%8D/@me`, `/channels/${EVENT_CHANNEL}/messages/${target}/reactions/party%3A123456789012345678/@me`],
  );
});

test("invalid messages are refused before any request", async () => {
  const h = host(messageEvent());
  await assert.rejects(h.send(BOUND, "x".repeat(10_001)), refused(/invalid message: content is 10001/));
  await assert.rejects(h.send(BOUND, { content: "x".repeat(2001), embeds: [{ title: "t" }] }), refused(/invalid message: content is 2001/));
  await assert.rejects(h.send(BOUND, { components: [{ type: "row", components: [{ type: "button", label: "x", url: "http://x.test" }] }] }), refused(/https/));
  assert.equal(fake.requests.length, 0);
});

test("per-event and per-bot caps", async () => {
  const capped = host(messageEvent(), { maxActionsPerEvent: 2 });
  await capped.send(BOUND, "1");
  await capped.send(BOUND, "2");
  await assert.rejects(capped.send(BOUND, "3"), refused(/at most 2 Discord actions per event/));

  const limiter = new SendLimiter({ limit: 3, windowMs: 300 });
  for (let i = 0; i < 3; i++) await host(messageEvent(), { limiter }).send(BOUND, `${i}`);
  await assert.rejects(host(messageEvent(), { limiter }).send(BOUND, "4"), refused(/slow down/));
  // Another bot has its own budget.
  await host(messageEvent("rex1"), { limiter }).send(BOUND, "rex");
  await new Promise((r) => setTimeout(r, 320));
  await host(messageEvent(), { limiter }).send(BOUND, "after the window");
});

test("the default event cap allows 200 actions and refuses the next before Discord", async () => {
  const h = host(messageEvent(), { limiter: new SendLimiter({ limit: 1000 }) });
  for (let i = 0; i < 200; i++) await h.send(BOUND, `${i}`);
  assert.equal(fake.requests.length, 200);
  await assert.rejects(h.send(BOUND, "over the cap"), refused(/at most 200 Discord actions per event/));
  assert.equal(fake.requests.length, 200);
});

test("default rates remain bounded, isolated by bot, and recover at the window boundary", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const actions = new SendLimiter();
  const creates = createLimiter();
  for (let i = 0; i < 200; i++) actions.take("mochi1");
  assert.throws(() => actions.take("mochi1"), refused(/200 Discord actions per 10 s/));
  actions.take("rex1");
  for (let i = 0; i < 100; i++) creates.take("mochi1");
  await assert.rejects(creates.wait("mochi1", 0), refused(/100 threads, channels and roles per 20 s/));
  creates.take("rex1");
  t.mock.timers.tick(9_999);
  assert.throws(() => actions.take("mochi1"), refused(/slow down/));
  t.mock.timers.tick(1);
  actions.take("mochi1");
  await assert.rejects(creates.wait("mochi1", 0), refused(/slow down/));
  t.mock.timers.tick(10_000);
  await creates.wait("mochi1", 0);
});

test("Discord errors reach the bot as errors (no silent drops)", async () => {
  fake.handler = () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } });
  await assert.rejects(host(messageEvent()).send(BOUND, "x"), /Missing Permissions/);
});

test("acted: set by a send, a reply or a reaction once Discord took it; not by a read, a refusal or a failed call", async () => {
  const event = messageEvent();
  const make = (e: BotEvent = event) => new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter(), event: e, capabilities: { history: true } });
  fake.handler = req => (req.method === "GET" && req.path.startsWith(`/channels/${BOUND}/messages`) ? { body: [] } : undefined);

  // Reads, and calls refused before Discord is asked, change nothing anyone sees.
  const reader = make();
  assert.equal(reader.acted, false);
  assert.deepEqual(await reader.fetchMessages(BOUND, { limit: 5 }), []);
  await assert.rejects(reader.send(ELSEWHERE, "x"), HostError);
  await assert.rejects(reader.react(BOUND, snowflake(), ""), HostError);
  assert.equal(reader.acted, false);

  // Nor does a call Discord refuses.
  fake.handler = () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } });
  const failed = make();
  await assert.rejects(failed.reply(event, "hi"), /Missing Permissions/);
  assert.equal(failed.acted, false);
  fake.handler = () => undefined;
  // The same reply would be refused at once for 30 s (invalid-requests.ts): past it.
  resetDiscordGuard();

  const replier = make();
  await replier.reply(event, "hi");
  assert.equal(replier.acted, true);
  const sender = make();
  const { id: sent } = await sender.send(BOUND, "hello");
  assert.equal(sender.acted, true);
  // A delete of what is already gone is no doing of this run's.
  fake.handler = () => ({ status: 404, body: { code: 10008, message: "Unknown Message" } });
  const late = make();
  await late.delete(BOUND, sent);
  assert.equal(late.acted, false);
  fake.handler = () => undefined;
  const deleter = make();
  await deleter.delete(BOUND, sent);
  assert.equal(deleter.acted, true);
  const reactor = make();
  await reactor.react(BOUND, event.message.id, "👍");
  assert.equal(reactor.acted, true);
  // Clearing a "thinking…" the handler never answered is the host's doing, not the bot's.
  const command: BotEvent = { kind: "command", bot: "mochi1", guild: GUILD, channel: EVENT_CHANNEL, user: event.user, at: Date.now(), name: "roll", options: {}, interaction: { id: snowflake(), token: "tok" } };
  const silent = make(command);
  await silent.finalize({ ok: true });
  assert.equal(silent.acted, false);
});

test("a layout message: sent with IS_COMPONENTS_V2 and its files; an edit keeps the flag and clears content; a content edit Discord refuses says why", async () => {
  const V2 = 1 << 15;
  const h = host(messageEvent());
  const png = new Uint8Array([137, 80, 78, 71]);
  const { id } = await h.send(BOUND, { layout: [{ type: "gallery", items: [{ url: "attachment://cat.png" }] }], files: [{ name: "cat.png", data: png }] });
  const [sent] = fake.requests;
  assert.equal(sent!.body.flags, V2);
  assert.equal(sent!.body.content, undefined);
  assert.deepEqual(sent!.body.components, [{ type: 12, items: [{ media: { url: "attachment://cat.png" } }] }]);
  assert.deepEqual(sent!.files!.map(file => file.name), ["cat.png"]);

  // #405: no files on an edit means keep the existing attachments, including their layout references.
  await h.edit(BOUND, id, { layout: [{ type: "gallery", items: [{ url: "attachment://cat.png", description: "Kept" }] }] });
  const kept = fake.requests.at(-1)!;
  assert.deepEqual(kept.body.components, [{ type: 12, items: [{ media: { url: "attachment://cat.png" }, description: "Kept" }] }]);
  assert.equal(kept.body.attachments, undefined);
  assert.equal(kept.files, undefined);
  await assert.rejects(h.edit(BOUND, id, { layout: [{ type: "gallery", items: [{ url: "attachment://cat.png" }] }], files: [{ name: "new.png", data: png }] }), refused(/names no file/));

  await h.edit(BOUND, id, { layout: [{ type: "text", content: "now text" }] });
  const edit = fake.requests.at(-1)!;
  assert.equal(`${edit.method} ${edit.path}`, `PATCH /channels/${BOUND}/messages/${id}`);
  assert.deepEqual([edit.body.flags, edit.body.content, edit.body.embeds, edit.body.components], [V2, null, [], [{ type: 10, content: "now text" }]]);

  fake.handler = (req) => (req.method === "PATCH" ? { status: 400, body: { code: 50035, message: "Invalid Form Body" } } : undefined);
  await assert.rejects(h.edit(BOUND, id, "plain again"), refused(/Invalid Form Body.*edit it with `layout` too/));
  await assert.rejects(h.edit(BOUND, id, { layout: [{ type: "text", content: "x" }] }), (e: unknown) => !(e instanceof HostError) && /Invalid Form Body/.test(String(e)));
  // Checked before anything is sent.
  fake.requests.length = 0;
  await assert.rejects(h.send(BOUND, { layout: [{ type: "text", content: "x" }], content: "both" } as never), refused(/invalid message: a layout message has no content/));
  assert.equal(fake.requests.length, 0);
});

test("a reply through an interaction's webhook Discord never knew is reported with the interaction's age and each try's time, then fails", async () => {
  const reported: Array<Record<string, unknown>> = [];
  const made = Date.now() - 400;
  const command: BotEvent = {
    kind: "command", bot: "mochi1", guild: GUILD, channel: EVENT_CHANNEL, user: { id: "300000000000000001", name: "Ana" }, at: made, name: "daily", options: {},
    interaction: { id: String(((BigInt(made) - 1420070400000n) << 22n) + 1n), token: "tok-secret" },
  };
  const h = new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter(), event: command, report: line => reported.push(line) });
  fake.handler = () => ({ status: 404, body: { code: 10015, message: "Unknown Webhook" } });
  await assert.rejects(h.reply(command, "already claimed"), (e: unknown) => e instanceof DiscordApiError && e.code === 10015 && e.attempts.length === 4);
  assert.equal(fake.requests.length, 4);
  assert.equal(reported.length, 1);
  const [line] = reported;
  assert.equal(line!.type, "interaction_unknown_webhook");
  assert.equal(line!.call, "reply");
  assert.equal(line!.interaction, command.interaction.id);
  assert.equal(line!.name, "daily");
  assert.ok((line!.ageMs as number) >= 400 && (line!.ageMs as number) < 1500, `ageMs ${line!.ageMs}`);
  const attempts = line!.attempts as number[];
  assert.equal(attempts.length, 4);
  assert.ok(attempts[3]! - attempts[0]! >= 1750, "250, 500 and 1000 ms apart");
  assert.equal(JSON.stringify(line).includes("tok-secret"), false, "never the token");

  // Discord catching up within the tries: answered, nothing reported. Another error: not reported either.
  reported.length = 0;
  let n = 0;
  fake.handler = () => (n++ < 1 ? { status: 404, body: { code: 10015, message: "Unknown Webhook" } } : { body: { id: "900000000000000001" } });
  const again = new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter(), event: command, report: line => reported.push(line) });
  await again.reply(command, "already claimed");
  fake.handler = () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } });
  await assert.rejects(again.reply(command, "more"), DiscordApiError);
  assert.deepEqual(reported, []);
});

test("finalize reports an interaction's webhook Discord never knew", async () => {
  const reported: Array<Record<string, unknown>> = [];
  const command: BotEvent = {
    kind: "command", bot: "mochi1", guild: GUILD, channel: EVENT_CHANNEL, user: { id: "300000000000000001", name: "Ana" }, at: Date.now(), name: "daily", options: {},
    interaction: { id: snowflake(), token: "tok" },
  };
  fake.handler = () => ({ status: 404, body: { code: 10015, message: "Unknown Webhook" } });
  const h = new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter(), event: command, report: line => reported.push(line) });
  await assert.rejects(h.finalize({ ok: false }), DiscordApiError);
  assert.equal(reported.length, 1);
  assert.equal(reported[0]!.call, "finalize");
});


test("a Discord call that would wait on a rate limit into the event's last 5 s fails at once, so the handler can still answer", async () => {
  fake.handler = () => ({ headers: { "x-ratelimit-bucket": "send", "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "3" }, body: { id: snowflake() } });
  const own = new DiscordRest({ token: "t", baseUrl: fake.url });
  const event = messageEvent();
  // 6 s left: waits may end 1 s from now.
  const h = new DiscordBotHost({ rest: own, applicationId: APP, directory, limiter: new SendLimiter(), event, deadline: Date.now() + 6_000 });
  await h.send(BOUND, "first");
  const t0 = Date.now();
  await assert.rejects(h.send(BOUND, "second"), (e: unknown) => /rate limited for \d+ ms: not waited for, as the event would end first/.test((e as Error).message));
  assert.ok(Date.now() - t0 < 500, "failed at once");
  assert.equal(fake.requests.filter(r => r.method === "POST").length, 1);
  // Time enough: it waits for the reset, as before.
  const roomy = new DiscordBotHost({ rest: own, applicationId: APP, directory, limiter: new SendLimiter(), event, deadline: Date.now() + 30_000 });
  await roomy.send(BOUND, "third");
  assert.equal(fake.requests.filter(r => r.method === "POST").length, 2);
});
