// How the Workers control plane routes gateway dispatches (cloudflare-worker/src/worker-node.ts handleGatewayDispatch),
// against the Node gateway it replaced (src/discord/gateway.ts, app-gateways.ts): a bot bound to a channel hears its
// threads (the isolate's ThreadMap, fed by THREAD_* and looked up over REST, with an own app's own token), a mention of
// a bot's role addresses it (BotRoles), and an event without an id of its own is keyed by its gateway session as well as
// its sequence number, which Discord starts again at 1 in every new session.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, BotManifest, MessageEvent } from "../src/types.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import {
  WorkerAesTokenVault,
  gatewayDedupKey,
  handleWorkerRequest,
  type WorkerEnv,
} from "../cloudflare-worker/src/worker-node.ts";
import type { GatewayDispatchEnvelope } from "../cloudflare-worker/src/gateway-do.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
after(() => pg?.close());
const fake = await new FakeRest().start();
after(() => fake.stop());
beforeEach(() => {
  fake.requests.length = 0;
  fake.handler = () => undefined;
});

/** The shared camel app (its bot user has the application's id). */
const CAMEL = "500000000000000001";
const GUILD = "100000000000000001";
const BOUND = "200000000000000001";
const OTHER = "200000000000000002";
const ROLE = "600000000000000001";
/** An own app's bot, in a server of its own. */
const OWN_APP = "700000000000000001";
const OWN_GUILD = "100000000000000002";
const OWN_BOUND = "200000000000000011";
const ANA = { id: "300000000000000001", username: "ana" };
const KEY = "11".repeat(32);

const env: WorkerEnv = {
  INTERNAL_SECRET: "gw-routing",
  DISCORD_APPLICATION_ID: CAMEL,
  DISCORD_TOKEN: "camel-token",
  DISCORD_API_BASE: fake.url,
  TOKEN_ENCRYPTION_KEY: KEY,
};

const events: BotEvent[] = [];
let seq = 1;

/** One forwarded gateway dispatch, as the gateway Durable Objects post it. */
async function dispatch(envelope: Partial<GatewayDispatchEnvelope> & Pick<GatewayDispatchEnvelope, "type" | "data">): Promise<{ dedupKey: string; routedEvents: number }> {
  const res = await handleWorkerRequest(
    new Request("https://bots.camelai.com/_internal/gateway/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "gw-routing" },
      body: JSON.stringify({ source: "shared", shardId: 0, totalShards: 1, receivedAt: Date.now(), meta: { session: "sess-1", seq: seq++ }, ...envelope }),
    }),
    env,
    undefined,
    { db: pg!.db, onDispatchEvent: async (event) => void events.push(event) },
  );
  assert.equal(res.status, 200);
  return (await res.json()) as { dedupKey: string; routedEvents: number };
}

const message = (channel: string, content: string, extra: Record<string, unknown> = {}) => ({
  id: snowflake(), channel_id: channel, guild_id: GUILD, author: ANA, content, mentions: [], mention_roles: [], ...extra,
});

let ready: Promise<void> | undefined;
/** mochi, on camelBot, bound to BOUND (hearing reactions); and an own app's bot bound to OWN_BOUND. */
function setUp(): Promise<void> {
  return ready ??= (async () => {
    const directory = new PgBotDirectory(pg!.db);
    await directory.upsertBot({ id: "mochi1", name: "mochi" });
    await directory.setManifest("mochi1", { reactions: true, edits: true } as BotManifest);
    await directory.bind("mochi1", GUILD, [BOUND]);
    await pg!.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA.id]);
    const sealed = await new WorkerAesTokenVault(KEY).seal(OWN_APP, "own-app-token");
    await pg!.db.query(
      "insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Own', 'k', $3, 'ready')",
      [OWN_APP, ANA.id, sealed],
    );
    await directory.upsertBot({ id: "own1", name: "owny" });
    await directory.setApp("own1", OWN_APP);
    await directory.bind("own1", OWN_GUILD, [OWN_BOUND]);
  })();
}

const heard = (bot: string) => events.filter((event): event is MessageEvent => event.bot === bot && event.kind === "message");

test("a camelBot bot hears messages in threads under its channel: from THREAD_CREATE, else looked up once", { skip }, async () => {
  await setUp();
  events.length = 0;
  const thread = "250000000000000001";
  await dispatch({ type: "THREAD_CREATE", data: { id: thread, type: 11, parent_id: BOUND, guild_id: GUILD } });
  await dispatch({ type: "MESSAGE_CREATE", data: message(thread, "in a thread") });
  assert.deepEqual(heard("mochi1").map((event) => [event.channel, event.parent]), [[thread, BOUND]]);
  assert.equal(fake.requests.length, 0, "the thread's parent came with THREAD_CREATE");

  // A thread from before (no THREAD_CREATE here): Discord is asked once, with camelBot's token, and it is remembered.
  const older = "250000000000000002";
  fake.handler = (request) => request.path === `/channels/${older}` ? { body: { id: older, type: 11, parent_id: BOUND, guild_id: GUILD } } : undefined;
  await dispatch({ type: "MESSAGE_CREATE", data: message(older, "an older thread") });
  await dispatch({ type: "MESSAGE_REACTION_ADD", data: { user_id: ANA.id, channel_id: older, message_id: snowflake(), guild_id: GUILD, message_author_id: ANA.id, emoji: { name: "🔥" } } });
  assert.deepEqual(heard("mochi1").map((event) => event.channel), [thread, older]);
  assert.deepEqual(events.filter((event) => event.kind === "reaction").map((event) => [event.bot, event.channel]), [["mochi1", older]]);
  assert.deepEqual(fake.requests.map((request) => `${request.method} ${request.path} ${request.headers.authorization}`), [`GET /channels/${older} Bot camel-token`]);

  // A message in a channel that isn't bound, nor a thread of one, still reaches no one.
  await dispatch({ type: "CHANNEL_CREATE", data: { id: OTHER, type: 0, guild_id: GUILD } });
  await dispatch({ type: "MESSAGE_CREATE", data: message(OTHER, "elsewhere") });
  assert.equal(heard("mochi1").length, 2);
});

test("a new session's GUILD_CREATE teaches the open threads, so their messages need no lookup", { skip }, async () => {
  await setUp();
  events.length = 0;
  const open = "250000000000000004";
  await dispatch({
    type: "GUILD_CREATE",
    // As the gateway Durable Object forwards it (trimGatewayEnvelope): channels and open threads, cut.
    data: { id: GUILD, name: "Camel HQ", channels: [{ id: BOUND, type: 0 }], threads: [{ id: open, type: 11, parent_id: BOUND }] },
  });
  await dispatch({ type: "MESSAGE_CREATE", data: message(open, "in an open thread") });
  assert.deepEqual(heard("mochi1").map((event) => [event.channel, event.parent]), [[open, BOUND]]);
  assert.equal(fake.requests.length, 0);
});

test("routing gives a slow or rate-limited Discord one short try: the lookup counts as unknown", { skip }, async () => {
  await setUp();
  events.length = 0;
  // Slower than ROUTING_LOOKUP_MS (2.5 s), within a default client's 10 s attempt.
  const slow = "250000000000000005";
  fake.handler = () => ({ delayMs: 6_000, body: { id: slow, type: 11, parent_id: BOUND, guild_id: GUILD } });
  const started = Date.now();
  await dispatch({ type: "MESSAGE_CREATE", data: message(slow, "Discord is slow") });
  assert.ok(Date.now() - started < 5_000, `routing held its slot ${Date.now() - started} ms`);
  assert.equal(heard("mochi1").length, 0);

  // A 429 fails at once, not after Discord's wait and three more tries.
  fake.requests.length = 0;
  const limited = "250000000000000006";
  fake.handler = () => ({ status: 429, headers: { "retry-after": "0.2" }, body: { message: "You are being rate limited.", retry_after: 0.2, global: false } });
  await dispatch({ type: "MESSAGE_CREATE", data: message(limited, "Discord is busy") });
  assert.deepEqual(fake.requests.map((request) => request.path), [`/channels/${limited}`]);
  assert.equal(heard("mochi1").length, 0);

  // A message in the bound channel itself asks Discord nothing.
  fake.requests.length = 0;
  await dispatch({ type: "MESSAGE_CREATE", data: message(BOUND, "in the channel") });
  assert.deepEqual(heard("mochi1").map((event) => event.channel), [BOUND]);
  assert.equal(fake.requests.length, 0);
});

test("a refused intent on camelBot's gateway is recorded as the Node gateway's ops event", { skip }, async () => {
  const res = await handleWorkerRequest(
    new Request("https://bots.camelai.com/_internal/gateway/app-status", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "gw-routing" },
      body: JSON.stringify({ event: "shared_intent_refused", shardId: 0, from: 38535, to: 38533 }),
    }),
    env,
    undefined,
    { db: pg!.db },
  );
  assert.equal(res.status, 200);
  const { rows } = await pg!.db.query<{ kind: string; subject: string; detail: unknown }>(
    "select kind, subject, detail from ops_events where kind = 'gateway_fatal' order by id desc limit 1",
  );
  assert.deepEqual(rows, [{ kind: "gateway_fatal", subject: "shared", detail: { code: 4014, shard: 0, intents: 38535, to: 38533 } }]);
});

test("a mention of a camelBot bot's role addresses it, as a mention of camelBot does", { skip }, async () => {
  await setUp();
  events.length = 0;
  await dispatch({ type: "CHANNEL_CREATE", data: { id: OTHER, type: 0, guild_id: GUILD } });
  fake.handler = (request) => request.path === `/guilds/${GUILD}/roles` ? { body: [{ id: ROLE, name: "camelBot", tags: { bot_id: CAMEL } }, { id: GUILD, name: "@everyone" }] } : undefined;
  await dispatch({ type: "MESSAGE_CREATE", data: message(OTHER, `<@&${ROLE}> help`, { mention_roles: [ROLE] }) });
  assert.deepEqual(heard("mochi1").map((event) => [event.channel, event.message.mentionsBot]), [[OTHER, true]]);
  assert.deepEqual(fake.requests.map((request) => request.path), [`/guilds/${GUILD}/roles`]);
});

test("an own app's bot hears its threads, looked up with its own token, read only when asked", { skip }, async () => {
  await setUp();
  events.length = 0;
  const fed = "250000000000000011";
  await dispatch({ source: "app", applicationId: OWN_APP, type: "THREAD_CREATE", data: { id: fed, type: 11, parent_id: OWN_BOUND, guild_id: OWN_GUILD } });
  await dispatch({ source: "app", applicationId: OWN_APP, type: "MESSAGE_CREATE", data: { ...message(fed, "in its thread"), guild_id: OWN_GUILD } });
  assert.deepEqual(heard("own1").map((event) => [event.channel, event.parent]), [[fed, OWN_BOUND]]);
  assert.equal(fake.requests.length, 0);

  const older = "250000000000000012";
  fake.handler = (request) => request.path === `/channels/${older}` ? { body: { id: older, type: 11, parent_id: OWN_BOUND, guild_id: OWN_GUILD } } : undefined;
  await dispatch({ source: "app", applicationId: OWN_APP, type: "MESSAGE_CREATE", data: { ...message(older, "an older thread"), guild_id: OWN_GUILD } });
  assert.deepEqual(heard("own1").map((event) => event.channel), [fed, older]);
  assert.deepEqual(fake.requests.map((request) => `${request.method} ${request.path} ${request.headers.authorization}`), [`GET /channels/${older} Bot own-app-token`]);
});

test("an event without an id of its own is skipped when replayed, not when a new session reuses its number", { skip }, async () => {
  await setUp();
  events.length = 0;
  const reaction = { user_id: ANA.id, channel_id: BOUND, message_id: snowflake(), guild_id: GUILD, message_author_id: ANA.id, emoji: { name: "👍" } };
  const first = await dispatch({ type: "MESSAGE_REACTION_ADD", data: reaction, meta: { session: "sess-a", seq: 4242 } });
  const replayed = await dispatch({ type: "MESSAGE_REACTION_ADD", data: reaction, meta: { session: "sess-a", seq: 4242 } });
  assert.equal(replayed.dedupKey, first.dedupKey);
  assert.equal(events.length, 1, "a resumed session's replay runs once");
  // Discord numbers a new session from 1 again: its seq 4242 is another reaction.
  const next = { ...reaction, message_id: snowflake() };
  const fresh = await dispatch({ type: "MESSAGE_REACTION_ADD", data: next, meta: { session: "sess-b", seq: 4242 } });
  assert.notEqual(fresh.dedupKey, first.dedupKey);
  assert.deepEqual(events.map((event) => [event.bot, event.kind]), [["mochi1", "reaction"], ["mochi1", "reaction"]]);
});

test("gatewayDedupKey: source, app or shard, type, session and sequence", () => {
  const base = { source: "shared" as const, shardId: 0, type: "GUILD_MEMBER_ADD" };
  assert.equal(gatewayDedupKey({ ...base, meta: { session: "s1", seq: 7 } }), "gw:shared:0:GUILD_MEMBER_ADD:s1:7");
  assert.equal(gatewayDedupKey({ source: "app", applicationId: OWN_APP, shardId: 0, type: "MESSAGE_DELETE", meta: { session: "s1", seq: 7 } }), `gw:app:${OWN_APP}:MESSAGE_DELETE:s1:7`);
  assert.notEqual(gatewayDedupKey({ ...base, meta: { session: "s2", seq: 7 } }), gatewayDedupKey({ ...base, meta: { session: "s1", seq: 7 } }));
  const unnamed = { ...base, meta: { session: null, seq: null } };
  assert.notEqual(gatewayDedupKey(unnamed), gatewayDedupKey(unnamed), "without a session, each is its own");
});
