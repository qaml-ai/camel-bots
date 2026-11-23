// The shared camel app's gateway asks for Message Content and Server Members only while the app's flags say Discord
// lets it have them, and a 4014 (Discord took one away: past its 10,000-user privileged-intent review line, unapproved)
// reconnects without it rather than leaving every shared bot deaf (src/app/node.ts, sharedIntents in
// src/discord/apps.ts). Real Postgres; Discord faked at its HTTP and gateway boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { EDGE_INTENTS, Intents } from "../src/discord/api.ts";
import { AppFlags, sharedIntents, withoutRefusedIntent } from "../src/discord/apps.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeGateway, FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
// Voice states and audit log entries too: neither is privileged, so neither is ever dropped.
const BASE = Intents.GUILDS | Intents.GUILD_MESSAGES | Intents.DIRECT_MESSAGES | Intents.GUILD_MESSAGE_REACTIONS | Intents.GUILD_VOICE_STATES | Intents.GUILD_MODERATION;

test("sharedIntents: the camel app's own flags; unread flags ask for the edge's", () => {
  assert.equal(sharedIntents(null), EDGE_INTENTS);
  assert.equal(sharedIntents(0), BASE, "no privileged intent the app doesn't have");
  assert.equal(sharedIntents(AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED), BASE | Intents.MESSAGE_CONTENT);
  assert.equal(sharedIntents(AppFlags.GATEWAY_MESSAGE_CONTENT), BASE | Intents.MESSAGE_CONTENT, "approved by Discord's review");
  assert.equal(sharedIntents(AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_GUILD_MEMBERS), BASE | Intents.MESSAGE_CONTENT | Intents.GUILD_MEMBERS);
});

test("withoutRefusedIntent: Server Members first, then Message Content, then nothing more", () => {
  const all = BASE | Intents.MESSAGE_CONTENT | Intents.GUILD_MEMBERS;
  assert.equal(withoutRefusedIntent(all), BASE | Intents.MESSAGE_CONTENT);
  assert.equal(withoutRefusedIntent(BASE | Intents.MESSAGE_CONTENT), BASE);
  assert.equal(withoutRefusedIntent(BASE), BASE);
});

test("a 4014 on the shared gateway reconnects without the intent Discord took away", { timeout: 60_000 }, async () => {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  // Intent refusal is independent of heartbeat recovery. A stalled runner must not
  // add IDENTIFYs between the explicit 4014 closes below.
  gateway.heartbeatInterval = 3_600_000;
  let flags: number | null = AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED | AppFlags.GATEWAY_GUILD_MEMBERS_LIMITED;
  rest.handler = (req) => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } };
    if (req.method === "GET" && req.path === "/users/@me") return { body: { id: "999000000000000001", username: "camel", bot: true } };
    if (req.method === "GET" && req.path === "/applications/@me") return flags === null ? { status: 500, body: {} } : { body: { id: APP, flags } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop()]);
  });
  const keys = ed25519();
  node = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: { totalShards: 1 } },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
  });
  /** The intents of each IDENTIFY, in order. */
  const identified = () => gateway.connections.flatMap((c) => c.received.filter((p) => p.op === 2).map((p) => p.d.intents as number));
  const refuse = async (count: number) => {
    await gateway.until(() => identified().length >= count, 15_000);
    gateway.connections.at(-1)!.ws.close(4014, "Disallowed intent(s).");
  };

  await gateway.until(() => identified().length === 1, 15_000);
  assert.equal(identified()[0], BASE | Intents.MESSAGE_CONTENT | Intents.GUILD_MEMBERS, "both, while the flags allow them");

  // Discord removes Server Members; its flags still show Message Content. Identifies are spaced 5 s apart.
  flags = AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED;
  await refuse(1);
  await gateway.until(() => identified().length === 2, 20_000);
  assert.equal(identified()[1], BASE | Intents.MESSAGE_CONTENT);

  // Then Message Content, with the flags unreadable: it drops the one it would have asked for, and keeps the rest.
  flags = null;
  await refuse(2);
  await gateway.until(() => identified().length === 3, 20_000);
  assert.equal(identified()[2], BASE, "mentions, DMs, reactions and servers still arrive");

  const fatal = await node.db.query("select detail from ops_events where kind = 'gateway_fatal' order by id");
  assert.deepEqual(fatal.rows.map((r) => r.detail.code), [4014, 4014]);
});
