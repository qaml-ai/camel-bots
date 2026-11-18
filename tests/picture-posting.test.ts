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

async function fixture(options: { maxActions?: number; rate?: number; unknown?: boolean } = {}) {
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
    capabilities: { messages: true }, pictures, threads, log: line => warnings.push(line) });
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
