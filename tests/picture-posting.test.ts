import assert from "node:assert/strict";
import { test } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { PICTURE_READ_WARNING, PICTURE_SERVER_WARNING } from "../src/discord/pictures.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import type { MessageEvent } from "../src/types.ts";

const G = "100000000000000001", H = "100000000000000002", C = "200000000000000001", D = "200000000000000002";
const U = "300000000000000001", APP = "500000000000000001", ID = "600000000000000001";
const picture = "pic_" + "a".repeat(26);
const message = { content: "Hello", embeds: [{ image: { url: picture } }] };
const event = (): MessageEvent => ({ kind: "message", bot: "pictures", guild: G, channel: C, at: 1, delivery: "picture-test-event",
  user: { id: U, name: "Owner" }, message: { id: ID, content: "hi", mentionsBot: false } });

async function fixture(options: { maxActions?: number; rate?: number; unknown?: boolean; forums?: boolean } = {}) {
  const directory = new MemoryBotDirectory(), writes: any[] = [], gets: string[] = [], reads: any[] = [], warnings: string[] = [];
  await directory.upsertBot({ id: "pictures", name: "pictures" });
  await directory.bind("pictures", G, [C]); await directory.bind("pictures", H, [D]);
  await directory.recordSent("pictures", C, ID, 0); await directory.recordSent("pictures", D, ID, 0);
  if (options.unknown) directory.channelGuild = async () => null;
  const rest = {
    within() { return this; }, checkDm: async () => {},
    async get(path: string) {
      gets.push(path);
      if (path === "/users/@me") return { id: APP };
      if (path.includes("/members/")) return { user: { id: U, username: "Owner" }, roles: [] };
      if (options.forums && path === `/channels/${C}`) return { id: C, type: 15, guild_id: G };
      if (options.forums && path === `/channels/${D}`) return { id: D, type: 16, guild_id: H };
      throw new Error(`Unexpected Discord lookup: ${path}`);
    },
    async post(path: string, options: any) { writes.push({ path, ...options }); return { id: path === "/users/@me/channels" ? D : ID }; },
    async patch(path: string, options: any) { writes.push({ path, ...options }); return { id: ID }; },
  };
  const pictures = { read: async (scope: any, id: unknown) => {
    reads.push({ scope, id }); return { row: { format: "jpg" }, bytes: new Uint8Array([255, 216, 255, 217]) } as any;
  } };
  const e = event(), threads = new ThreadMap();
  const host = new DiscordBotHost({ event: e, rest: rest as any, directory, applicationId: APP, ownApp: true,
    limiter: new SendLimiter({ limit: options.rate ?? 100 }), maxActionsPerEvent: options.maxActions,
    capabilities: { messages: true, channels: options.forums }, pictures, threads, log: line => warnings.push(line) });
  return { host, e, pictures, directory, threads, reads, writes, gets, warnings };
}

test("live sends and edits omit cross-server or unknown targets without new Discord lookups", async () => {
  for (const unknown of [false, true]) {
    const w = await fixture({ unknown });
    await w.host.send(D, message); await w.host.edit(D, ID, message);
    assert.equal(w.reads.length, 0);
    assert.equal(w.writes.length, 2);
    assert.ok(w.writes.every(write => !write.files && !write.body.embeds?.length));
    assert.deepEqual(w.warnings, [PICTURE_SERVER_WARNING, PICTURE_SERVER_WARNING]);
    assert.deepEqual(w.gets, []);
  }
});

test("live replies, edits, sends and DMs keep the event's server; cached thread parents need no lookup", async () => {
  const w = await fixture();
  await w.host.reply(w.e, message); await w.host.send(C, message); await w.host.edit(C, ID, message);
  await w.host.dm(U, message, { guild: H });
  const thread = "200000000000000003";
  w.threads.observe("THREAD_CREATE", { id: thread, type: 11, parent_id: C });
  await w.host.send(thread, message);
  assert.equal(w.reads.length, 5);
  assert.ok(w.reads.every(read => read.scope.guild === G && !read.scope.preview));
  assert.ok(w.writes.filter(write => write.path.includes("/messages")).every(write => write.files?.length === 1));
  assert.ok(w.gets.every(path => path.includes("/members/") || path === "/users/@me"));
});

test("send/reply/edit/dm and ephemeral DMs check rate and action room before reading pictures", async () => {
  for (const options of [{ maxActions: 0 }, { rate: 0 }]) {
    for (const operation of ["send", "reply", "edit", "dm", "ephemeral"] as const) {
      const w = await fixture(options);
      const call = operation === "send" ? () => w.host.send(C, message)
        : operation === "reply" ? () => w.host.reply(w.e, message)
        : operation === "edit" ? () => w.host.edit(C, ID, message)
        : operation === "dm" ? () => w.host.dm(U, message)
        : () => w.host.send(C, { ...message, ephemeral: true });
      await assert.rejects(call);
      assert.equal(w.reads.length, 0, operation);
      assert.equal(w.writes.length, 0, operation);
    }
  }
});

test("one event's picture budget survives parallel sends and is shared by reply, edit and dm", async () => {
  takeLimitHits();
  const w = await fixture();
  await Promise.all(Array.from({ length: 10 }, () => w.host.send(C, message)));
  assert.equal(new Set(w.writes.map(write => write.body.nonce)).size, 10, "picture reads cannot reorder nonce capture");
  await w.host.reply(w.e, message); await w.host.edit(C, ID, message); await w.host.dm(U, message);
  assert.equal(w.reads.length, 10);
  assert.equal(w.writes.filter(write => write.files?.length).length, 10);
  assert.equal(w.warnings.filter(warning => warning === PICTURE_READ_WARNING).length, 3);
  assert.ok(takeLimitHits().some(hit => hit.limit === "pictures_event_reads" && hit.value === 10 && hit.n === 3));
});

test("previews omit unknown targets and share ten reads across sends, edits, replies and DMs", async () => {
  const w = await fixture(), warnings: string[] = [];
  const host = new RecordingDiscordHost(w.e, { manifest: { messages: true }, pictures: w.pictures,
    sent: async () => true, warn: line => warnings.push(line) });
  await host.send(D, message); await host.edit(D, ID, message);
  assert.equal(w.reads.length, 0);
  assert.deepEqual(warnings, [PICTURE_SERVER_WARNING, PICTURE_SERVER_WARNING]);
  await Promise.all(Array.from({ length: 10 }, () => host.send(C, message)));
  await host.reply(w.e, message); await host.edit(C, ID, message); await host.dm(U, message);
  assert.equal(w.reads.length, 10);
  assert.ok(w.reads.every(read => read.scope.guild === G && read.scope.preview));
  assert.equal(warnings.filter(warning => warning === PICTURE_READ_WARNING).length, 3);
});

const png = { name: "card.png", data: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" };
const card = { ...png, guild: G };
const embeds = [{ image: { url: "attachment://card.png" } }];

test("live replies, sends, edits and DMs from the card's server keep its bytes", async () => {
  const w = await fixture(), post = { files: [card], embeds };
  await w.host.reply(w.e, { files: [card] });
  await w.host.send(C, post);
  await w.host.edit(C, ID, post);
  await w.host.dm(U, post, { guild: H });
  await w.host.send(C, { ...post, ephemeral: true });
  const messages = w.writes.filter(write => write.path.includes("/messages"));
  assert.deepEqual(messages.map(write => write.path), [
    `/channels/${C}/messages`, `/channels/${C}/messages`, `/channels/${C}/messages/${ID}`,
    `/channels/${D}/messages`, `/channels/${D}/messages`,
  ]);
  for (const write of messages) assert.deepEqual(write.files, [png]);
  for (const write of messages.slice(1)) assert.deepEqual(write.body.embeds, embeds);
  assert.ok(!w.warnings.includes(PICTURE_SERVER_WARNING));
  assert.deepEqual(w.reads, []);
});

test("live sends, edits and DMs drop cards from another server and still post", async () => {
  const w = await fixture(), other = { files: [{ ...card, guild: H }] };
  await w.host.send(D, { files: [card] });
  await w.host.edit(D, ID, { files: [card], embeds, content: "Caption" });
  await w.host.send(C, { ...other, embeds });
  await w.host.dm(U, other, { guild: H });
  await w.host.send(C, { ...other, ephemeral: true });
  const messages = w.writes.filter(write => write.path.includes("/messages"));
  assert.deepEqual(messages.map(write => write.body.content), [
    PICTURE_SERVER_WARNING, "Caption", PICTURE_SERVER_WARNING, PICTURE_SERVER_WARNING, PICTURE_SERVER_WARNING,
  ]);
  assert.ok(messages.every(write => !write.files && !write.body.attachments && !write.body.embeds?.length));
  assert.deepEqual(w.warnings.filter(w => w === PICTURE_SERVER_WARNING), Array(5).fill(PICTURE_SERVER_WARNING));
  assert.deepEqual(w.reads, []);
});

test("a forum or media post checks its parent channel before attaching the card", async () => {
  const w = await fixture({ forums: true }), post = { files: [card], embeds };
  await w.host.createThread(C, { name: "Here", post });
  await w.host.createThread(D, { name: "There", post });
  assert.deepEqual(w.writes.map(write => [write.path, write.files, write.body.message.embeds, write.body.message.content]), [
    [`/channels/${C}/threads`, [png], embeds, undefined], [`/channels/${D}/threads`, undefined, [], PICTURE_SERVER_WARNING],
  ]);
  assert.equal(w.warnings.filter(warning => warning === PICTURE_SERVER_WARNING).length, 1);
  assert.deepEqual(w.reads, []);
});

test("ordinary files and text still post across servers without looking up the picture's target", async t => {
  const w = await fixture();
  const lookup = t.mock.method(w.directory, "channelGuild");
  await w.host.send(D, { files: [png], embeds });
  await w.host.send(D, "Hello");
  assert.deepEqual(w.writes.map(write => [write.path, write.files, write.body.embeds, write.body.content]), [
    [`/channels/${D}/messages`, [png], embeds, undefined], [`/channels/${D}/messages`, undefined, undefined, "Hello"],
  ]);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual([w.gets, w.reads, w.warnings], [[], [], []]);
});

test("previews keep the server's card on replies, sends, edits, DMs and ephemeral DMs", async () => {
  const w = await fixture(), host = new RecordingDiscordHost(w.e, { manifest: { messages: true }, sent: async () => true,
    pictures: w.pictures, warn: line => w.warnings.push(line) });
  const post = { files: [card], embeds };
  await host.reply(w.e, { files: [card] });
  await host.send(C, post);
  await host.edit(C, ID, post);
  await host.dm(U, post, { guild: H });
  await host.send(C, { ...post, ephemeral: true });
  assert.deepEqual(host.actions.map(action => action.type), ["reply", "send", "edit", "discord", "discord"]);
  const kept: unknown[] = [];
  await host.keep(async file => { kept.push(file); return "preview-url"; });
  assert.deepEqual(kept, Array(5).fill(png));
  assert.ok(!w.warnings.includes(PICTURE_SERVER_WARNING));
  assert.deepEqual(w.reads, []);
});

test("previews omit a bound file on unknown channels and when the event's server differs", async () => {
  const w = await fixture(), host = new RecordingDiscordHost(w.e, { manifest: { messages: true }, sent: async () => true,
    pictures: w.pictures, warn: line => w.warnings.push(line) });
  const other = { files: [{ ...card, guild: H }] };
  await host.send(D, { files: [card] });
  await host.edit(D, ID, { files: [card], embeds, content: "Caption" });
  await host.send(C, { ...other, embeds });
  await host.dm(U, other, { guild: H });
  await host.send(C, { ...other, ephemeral: true });
  const messages = host.actions.flatMap(action => "message" in action ? [action.message] : []);
  assert.deepEqual(messages, [{ content: PICTURE_SERVER_WARNING }, { content: "Caption" }, { content: PICTURE_SERVER_WARNING }]);
  assert.deepEqual(w.warnings.filter(w => w === PICTURE_SERVER_WARNING), Array(5).fill(PICTURE_SERVER_WARNING));
  const kept: unknown[] = [];
  await host.keep(async file => { kept.push(file); return "preview-url"; });
  assert.deepEqual(kept, []);
  assert.deepEqual(w.reads, []);
});

test("previews keep ordinary text and unbound files on other channels", async () => {
  const w = await fixture(), host = new RecordingDiscordHost(w.e, { pictures: w.pictures, warn: line => w.warnings.push(line) });
  await host.send(D, { files: [png], embeds });
  await host.send(D, "Hello");
  assert.deepEqual(host.actions.flatMap(action => action.type === "send" ? [action.message] : []), [
    { files: [{ name: png.name, contentType: png.contentType, size: png.data.length }], embeds }, { content: "Hello" },
  ]);
  assert.deepEqual([w.reads, w.warnings], [[], []]);
});
