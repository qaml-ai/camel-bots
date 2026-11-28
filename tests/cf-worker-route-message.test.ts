import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PgBotDirectory } from "../src/discord/index.ts";
import type { RawMessage } from "../src/discord/api.ts";
import type { BotEvent, MessageEvent } from "../src/types.ts";
import { handleWorkerRequest, type WorkerEnv } from "../cloudflare-worker/src/index.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
after(() => pg?.close());
const skip = pg ? false : "TEST_DATABASE_URL is not set";

const APP_USER = "999000000000000001";
const GUILD = "100000000000000001";
const GENERAL = "200000000000000001";
const OTHER = "200000000000000003";
const THREAD = "250000000000000001";
const ROLE = "700000000000000001";

const message = (channel: string, content: string, extra: Partial<RawMessage> = {}): RawMessage =>
  ({ id: snowflake(), channel_id: channel, guild_id: GUILD, author: { id: "300000000000000001", username: "ana", global_name: "Ana" }, content, ...extra });

/**
 * The Workers gateway dispatch routes the shared app's messages as src/discord/gateway.ts does on Node: with the
 * thread map (a thread of a bound channel is bound) and the message options (a role mention addresses the bot the role
 * belongs to). Until 2026-11-28 it passed neither, so these messages reached no bot, or reached it unaddressed.
 */
test("a shared-gateway message in a thread of a bound channel, or mentioning the bot's role, reaches the bot", { skip }, async () => {
  const db = pg!.db;
  const directory = new PgBotDirectory(db);
  await directory.upsertBot({ id: "mochi1", name: "mochi" });
  await directory.bind("mochi1", GUILD, [GENERAL]);
  const fake = await new FakeRest().start();
  try {
    fake.handler = (r) => {
      if (r.path === `/channels/${THREAD}`) return { body: { id: THREAD, type: 11, parent_id: GENERAL } };
      if (r.path.startsWith("/channels/")) return { body: { id: r.path.split("/")[2], type: 0, parent_id: "900000000000000001" } };
      if (r.path === `/guilds/${GUILD}/roles`) return { body: [{ id: ROLE, name: "mochi", tags: { bot_id: APP_USER } }, { id: "700000000000000002", name: "people" }] };
      return undefined;
    };
    const env: WorkerEnv = { INTERNAL_SECRET: "gw-sec", DISCORD_APPLICATION_ID: APP_USER, DISCORD_TOKEN: "t", DISCORD_API_BASE: fake.url };
    const dispatched: BotEvent[] = [];
    const dispatch = async (raw: RawMessage) => {
      const res = await handleWorkerRequest(
        new Request("https://bots.camelai.com/_internal/gateway/dispatch", {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-secret": "gw-sec" },
          body: JSON.stringify({ source: "shared", shardId: 0, type: "MESSAGE_CREATE", receivedAt: Date.now(), data: raw }),
        }),
        env, undefined, { db, onDispatchEvent: async (event) => { dispatched.push(event); } },
      );
      assert.equal(res.status, 200);
    };

    // In a thread under the bound channel: the event is in the thread, with the channel as its parent.
    await dispatch(message(THREAD, "hello from the thread"));
    assert.equal(dispatched.length, 1, "the thread's message reached the bot");
    const inThread = dispatched[0] as MessageEvent;
    assert.deepEqual({ bot: inThread.bot, kind: inThread.kind, channel: inThread.channel, parent: inThread.parent, mentionsBot: inThread.message.mentionsBot }, { bot: "mochi1", kind: "message", channel: THREAD, parent: GENERAL, mentionsBot: false });
    assert.ok(fake.requests.some((r) => r.path === `/channels/${THREAD}`), "the thread's parent was looked up");

    // In a channel the bot is not bound to, mentioning its role: addressed to it.
    await dispatch(message(OTHER, `<@&${ROLE}> are you there?`, { mention_roles: [ROLE] }));
    assert.equal(dispatched.length, 2, "the role mention reached the bot");
    const byRole = dispatched[1] as MessageEvent;
    assert.deepEqual({ bot: byRole.bot, channel: byRole.channel, mentionsBot: byRole.message.mentionsBot }, { bot: "mochi1", channel: OTHER, mentionsBot: true });
    assert.ok(fake.requests.some((r) => r.path === `/guilds/${GUILD}/roles`), "the server's roles were looked up");

    // In that channel without the mention: nothing, as before.
    await dispatch(message(OTHER, "just chatting"));
    assert.equal(dispatched.length, 2);
  } finally {
    await fake.stop();
  }
});
