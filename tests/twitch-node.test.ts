// Twitch go-live alerts end to end on a real node (Postgres, v8-exec), with Discord and Twitch faked at their HTTP
// boundaries: a release with `twitch` makes camel's EventSub subscription, Twitch's challenge is answered at
// /webhooks/twitch, and its signed notification runs the bot's twitch handler, which posts the alert in its channel.
// Without Twitch's settings the route is a 404 and a release with `twitch` is refused.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519, snowflake, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { FakeTwitch, SECRET, signed } from "./twitch-fake.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const SHARED = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const publicUrl = "https://bots.example";

const source = `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { storage: "server", twitch: { channels: ["shroud"], events: ["online", "offline"] } } satisfies Manifest;
  export default {
    async message(event, ctx) {
      await ctx.twitch.follow(event.message.content);
    },
    async twitch(event, ctx) {
      if (event.action === "offline") return;
      await ctx.discord.send("${CHANNEL}", event.streamer.name + " is live: " + event.stream?.title + " (" + event.stream?.game + ") " + event.streamer.url);
    },
  } satisfies Bot;`;

test("a release with `twitch` subscribes; Twitch's challenge and its signed go-live run the bot's twitch handler", { skip, timeout: 120_000 }, async t => {
  const discord = await new FakeRest().start();
  discord.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const v8 = new LocalWorkerdExec();
  const twitch = new FakeTwitch();
  twitch.user("shroud", "1001");
  const nodes: BotsNode[] = [];
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await discord.stop();
  });
  const keys = ed25519();
  const start = async (name: string, withTwitch: boolean) => {
    const { pool } = await testDatabase();
    const node = await createNode({
      node: name, database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
      discord: { token: "bot-token", applicationId: SHARED, publicKey: keys.publicKeyHex, apiBase: discord.url, gateway: false },
      camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
      web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters" },
      ...(withTwitch ? { twitch: { clientId: "client-id", clientSecret: "client-secret", eventsubSecret: SECRET, apiBase: "https://api.twitch.test/helix", authBase: "https://id.twitch.test/oauth2", fetch: twitch.fetch, intervalMs: 3600_000 } } : {}),
    });
    nodes.push(node);
    await node.db.query("insert into users (id, name) values ('ana', 'Ana') on conflict do nothing");
    await node.directory.upsertBot({ id: "streamping", name: "streamping" });
    await node.db.query("insert into app_bots (bot, owner) values ('streamping', 'ana') on conflict do nothing");
    await node.directory.bind("streamping", GUILD, [CHANNEL]);
    return node;
  };
  const { script, manifest } = await bundleBot({ "bot.ts": source }, "bot.ts", { pool: v8 });

  const node = await start("twitch-node", true);
  await node.release("streamping", (await node.versions.create("streamping", script, manifest)).version);
  // The release kicks the reconcile: one subscription per event, with camel's callback.
  await until(() => twitch.subscriptions.length === 2, 15_000);
  assert.deepEqual(twitch.wanted(), ["stream.offline:1001", "stream.online:1001"]);
  assert.ok(twitch.subscriptions.every(sub => sub.transport.callback === `${publicUrl}/webhooks/twitch`));
  const post = (request: Request) => fetch(`${node.url}/webhooks/twitch`, { method: "POST", headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
  const online = twitch.subscriptions.find(sub => sub.type === "stream.online")!;
  const challenge = await post(signed("webhook_callback_verification", { challenge: "abc-123", subscription: online }));
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), "abc-123");
  // A forged notification runs nothing.
  const message = { subscription: online, event: { id: "9001", broadcaster_user_id: "1001", broadcaster_user_login: "shroud", broadcaster_user_name: "shroud", type: "live", started_at: new Date().toISOString() } };
  assert.equal((await post(signed("notification", message, { secret: "someone-elses-secret" }))).status, 403);
  // Twitch's: the alert is posted, once however often Twitch sends it.
  assert.equal((await post(signed("notification", message, { id: "live-1" }))).status, 204);
  assert.equal((await post(signed("notification", message, { id: "live-1" }))).status, 204);
  const sent = () => discord.find("POST", `/channels/${CHANNEL}/messages`);
  await until(() => sent().length === 1, 15_000);
  assert.equal(sent()[0]!.body.content, "shroud is live: shroud streams (Chess) https://www.twitch.tv/shroud");
  const recorded = async () => (await node.db.query("select kind, name, ok from bot_events where bot = 'streamping' and kind = 'twitch'")).rows;
  for (let tries = 0; !(await recorded()).length && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 100));
  const [row] = await recorded();
  assert.deepEqual(row, { kind: "twitch", name: "online shroud", ok: true });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(sent().length, 1);

  await t.test("message follows count by server in a guild and by sender in a DM", async () => {
    const linked = "100000000000000002", linkedChannel = "200000000000000002";
    await node.directory.bind("streamping", linked, [linkedChannel]);
    await node.db.query("insert into bot_public_servers (bot, guild) values ('streamping', $1)", [linked]);
    const viewer = { id: "300000000000000001", name: "viewer" };
    const owner = { id: "ana", name: "Ana" };
    for (const [guild, channel, user, login, twitchId] of [
      [linked, linkedChannel, viewer, "guest", "1002"],
      [GUILD, CHANNEL, viewer, "home", "1003"],
      [null, "210000000000000001", viewer, "dmguest", "1004"],
      [null, "210000000000000002", owner, "dmowner", "1005"],
    ] as const) {
      twitch.user(login, twitchId);
      const result = await node.dispatcher.dispatch({
        kind: "message", bot: "streamping", guild, channel, user,
        at: Date.now(), message: { id: snowflake(), content: login, mentionsBot: true },
      });
      assert.ok(result.ran && result.outcome.ok, JSON.stringify(result));
    }
    assert.deepEqual((await node.db.query("select login, others from twitch_follows where bot = 'streamping' and source = 'dynamic' order by login")).rows, [
      { login: "dmguest", others: true }, { login: "dmowner", others: false },
      { login: "guest", others: true }, { login: "home", others: false },
    ]);
  });

  // Without Twitch's settings: no route, and a release with `twitch` is refused.
  const off = await start("no-twitch-node", false);
  assert.equal((await fetch(`${off.url}/webhooks/twitch`, { method: "POST", body: "{}" })).status, 404);
  await assert.rejects(off.release("streamping", (await off.versions.create("streamping", script, manifest)).version), /Twitch isn't available on camel bots yet/);
});
