// Gateway sessions handed off between processes, and claims that run each gateway message once
// (src/discord/gateway-state.ts), against the fake gateway; PgGatewayState against a real Postgres when there is one.
import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { EDGE_INTENTS } from "../src/discord/api.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { Gateway, gatewayHandler } from "../src/discord/gateway.ts";
import { MemoryGatewayState, PgGatewayState } from "../src/discord/gateway-state.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeGateway, FakeRest, snowflake, until } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const fakeRest = await new FakeRest().start();
let gw: FakeGateway;
const gateways: Gateway[] = [];
after(() => fakeRest.stop());
beforeEach(async () => {
  gw = await new FakeGateway().start();
  fakeRest.handler = (r) =>
    r.path === "/gateway/bot" ? { body: { url: gw.url, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 1000, max_concurrency: 1 } } }
    : r.path === "/users/@me" ? { body: { id: "999000000000000001", username: "camel", bot: true } }
    : undefined;
});
afterEach(async () => {
  for (const g of gateways.splice(0)) g.stop();
  await gw.stop();
});

const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";

/** A process's gateway: its shard 0 of 1, with the shared state and the bot's message handler. */
function node(state: MemoryGatewayState, directory: MemoryBotDirectory, events: MessageEvent[]) {
  const gateway = new Gateway({
    token: "gw-token", intents: EDGE_INTENTS, rest: new DiscordRest({ token: "gw-token", baseUrl: fakeRest.url }),
    identifyIntervalMs: 10, reconnectBaseMs: 20, sessions: state, sessionKey: "shared",
  });
  gateways.push(gateway);
  const types: string[] = [];
  gateway.on("dispatch", (t: string) => types.push(t));
  gateway.on("dispatch", gatewayHandler({
    directory,
    dispatch: (e) => void events.push(e as MessageEvent),
    self: () => new DiscordRest({ token: "gw-token", baseUrl: fakeRest.url }).get<{ id: string }>("/users/@me").then((u) => u.id),
    claim: (key) => state.claim(`shared:${key}`),
  }));
  return { gateway, types, ready: gateway.start() };
}

async function boundDirectory() {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi1", name: "mochi" });
  await directory.bind("mochi1", GUILD, [CHANNEL]);
  return directory;
}

const message = (content: string) => ({ id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: { id: "300000000000000001", username: "ana" }, content });

test("handoff closes resumably and saves the session; the next process resumes it and gets what was sent in between", async () => {
  const state = new MemoryGatewayState();
  const directory = await boundDirectory();
  const events: MessageEvent[] = [];
  const a = node(state, directory, events);
  await a.ready;
  await gw.until(() => a.types.includes("READY"));
  const session = [...gw.sessions.keys()][0]!;

  gw.broadcast("MESSAGE_CREATE", message("before"));
  await until(() => events.length === 1);
  await a.gateway.handoff();
  await gw.until(() => gw.connections[0]!.closeCode !== undefined);
  assert.equal(gw.connections[0]!.closeCode, 4000, "a resumable close, not 1000");
  assert.equal(state.sessions.get("shared/0/1")?.sessionId, session);

  gw.broadcast("MESSAGE_CREATE", message("while away"));
  const b = node(state, directory, events);
  await b.ready;
  await gw.until(() => b.types.includes("RESUMED"));
  const resume = gw.connections[1]!.received.find((p) => p.op === 6);
  assert.equal(resume?.d.session_id, session);
  assert.ok(!gw.connections[1]!.received.some((p) => p.op === 2), "resumed, not identified");
  assert.ok(!b.types.includes("READY"));
  // A resumed session has no READY to name the app's user: the handler asked GET /users/@me.
  await until(() => events.length === 2);
  assert.deepEqual(events.map((e) => e.message.content), ["before", "while away"]);
  assert.equal(state.sessions.size, 0, "a saved session is taken once");
});

test("a session resumed from another process is given this process's presence: it may have changed during the handoff (#517)", async () => {
  const state = new MemoryGatewayState();
  const rest = new DiscordRest({ token: "gw-token", baseUrl: fakeRest.url });
  const a = new Gateway({ token: "gw-token", intents: EDGE_INTENTS, rest, identifyIntervalMs: 10, reconnectBaseMs: 20, sessions: state, sessionKey: "app", presence: { activity: null, status: "online" } });
  gateways.push(a);
  await a.start();
  await until(() => a.live);
  await a.handoff();
  // Its owner set dnd while the app was handed over: the next process reads it, and resumes the session.
  const b = new Gateway({ token: "gw-token", intents: EDGE_INTENTS, rest, identifyIntervalMs: 10, reconnectBaseMs: 20, sessions: state, sessionKey: "app", presence: { status: "dnd", activity: "Napping" } });
  gateways.push(b);
  await b.start();
  await gw.until(() => gw.connections[1]?.received.some((p) => p.op === 3) ?? false);
  const sent = gw.connections[1]!.received;
  assert.ok(sent.some((p) => p.op === 6) && !sent.some((p) => p.op === 2), "resumed, not identified");
  assert.deepEqual(sent.find((p) => p.op === 3)!.d, { since: null, status: "dnd", afk: false, activities: [{ name: "Custom Status", type: 4, state: "Napping" }] });
});

test("a stale saved session is not resumed: the shard identifies", async () => {
  const state = new MemoryGatewayState();
  await state.save("shared", 0, 1, { sessionId: "session-old", seq: 5, resumeUrl: `${gw.url}/resume` });
  state.sessions.get("shared/0/1")!.savedAt -= 10 * 60_000;
  const b = node(state, await boundDirectory(), []);
  await b.ready;
  await gw.until(() => b.types.includes("READY"));
  assert.ok(gw.connections[0]!.received.some((p) => p.op === 2));
  assert.ok(!gw.connections[0]!.received.some((p) => p.op === 6));
});

test("a saved session Discord no longer knows (invalid session) falls back to identify", async () => {
  const state = new MemoryGatewayState();
  await state.save("shared", 0, 1, { sessionId: "session-unknown", seq: 5, resumeUrl: `${gw.url}/resume` });
  const b = node(state, await boundDirectory(), []);
  await b.ready;
  await gw.until(() => b.types.includes("READY"), 8000);
  assert.ok(gw.connections[0]!.received.some((p) => p.op === 6), "tried to resume first");
  assert.ok(gw.connections.some((c) => c.received.some((p) => p.op === 2)), "then identified");
});

test("a claimed message is not dispatched again (replays, overlapping sessions)", async () => {
  const state = new MemoryGatewayState();
  const events: MessageEvent[] = [];
  const handle = gatewayHandler({ directory: await boundDirectory(), dispatch: (e) => void events.push(e as MessageEvent), claim: (key) => state.claim(`shared:${key}`) });
  await handle("READY", { user: { id: "999000000000000001" } });
  const m = message("once");
  await handle("MESSAGE_CREATE", m);
  await handle("MESSAGE_CREATE", m);
  assert.equal(events.length, 1);
  assert.ok(state.claimed.has(`shared:MESSAGE_CREATE:${m.id}`));
  // Messages no bot takes are not claimed.
  await handle("MESSAGE_CREATE", { ...message("elsewhere"), channel_id: "200000000000000999", guild_id: "100000000000000999" });
  assert.equal(state.claimed.size, 1);
});

test("a simulated deploy loses and doubles nothing: overlap (start-before-stop), then a stop-first handoff", async () => {
  const state = new MemoryGatewayState();
  const directory = await boundDirectory();
  const events: MessageEvent[] = [];
  const sent: string[] = [];
  const send = (content: string) => {
    sent.push(content);
    gw.broadcast("MESSAGE_CREATE", message(content));
  };

  // Old task.
  const a = node(state, directory, events);
  await a.ready;
  await gw.until(() => a.types.includes("READY"));
  send("1 old only");

  // New task starts before the old one stops: nothing saved yet, so it identifies a second session; both receive.
  const b = node(state, directory, events);
  await b.ready;
  await gw.until(() => b.types.includes("READY"));
  send("2 both running");
  send("3 both running");
  // Both sessions have received them (so without claims both would run them).
  await until(() => a.types.filter((t) => t === "MESSAGE_CREATE").length === 3 && b.types.filter((t) => t === "MESSAGE_CREATE").length === 2);

  // The old one drains: hands off (no one resumes it now) and stops.
  await a.gateway.handoff();
  send("4 new only");

  // Then a stop-first deploy of the new one: it hands off, a message arrives while no process is connected, and the
  // next process resumes.
  await until(() => events.filter((e) => e.message.content === "4 new only").length === 1);
  await b.gateway.handoff();
  send("5 between processes");
  const c = node(state, directory, events);
  await c.ready;
  await gw.until(() => c.types.includes("RESUMED"));
  send("6 after");

  await until(() => new Set(events.map((e) => e.message.content)).size === sent.length, 5000);
  await new Promise((r) => setTimeout(r, 200));
  const counts = new Map<string, number>();
  for (const e of events) counts.set(e.message.content, (counts.get(e.message.content) ?? 0) + 1);
  assert.deepEqual([...counts].sort(), sent.map((s) => [s, 1]).sort(), "every message exactly once");
});

const pg = await testDatabase();
after(() => pg?.close());

test("PgGatewayState: a saved session is taken once and only while fresh; claims are first-wins", { skip: !pg && "no TEST_DATABASE_URL" }, async () => {
  const state = new PgGatewayState(pg!.db);
  await state.save("shared", 0, 1, { sessionId: "s1", seq: 7, resumeUrl: "wss://resume" });
  await state.save("shared", 0, 1, { sessionId: "s2", seq: 9, resumeUrl: "wss://resume2" });
  assert.deepEqual(await state.take("shared", 0, 1, 60_000), { sessionId: "s2", seq: 9, resumeUrl: "wss://resume2" });
  assert.equal(await state.take("shared", 0, 1, 60_000), null, "taken once");
  await state.save("shared", 0, 1, { sessionId: "s3", seq: 1, resumeUrl: "wss://r" });
  await pg!.db.query("update discord_gateway_sessions set saved_at = now() - interval '5 minutes'");
  assert.equal(await state.take("shared", 0, 1, 120_000), null, "stale");

  assert.equal(await state.claim("shared:MESSAGE_CREATE:1"), true);
  assert.equal(await state.claim("shared:MESSAGE_CREATE:1"), false);
  assert.deepEqual(await Promise.all([state.claim("k2"), state.claim("k2"), state.claim("k2")]).then((r) => r.filter(Boolean).length), 1);
  await pg!.db.query("update discord_gateway_events set claimed_at = now() - interval '2 days' where key = 'k2'");
  await state.prune(24 * 3600_000);
  assert.equal(await state.claim("k2"), true, "pruned");
});
