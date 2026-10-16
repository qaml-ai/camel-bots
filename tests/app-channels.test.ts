// A ticket bot on a real node (Postgres, v8-exec), with Discord faked at its HTTP boundary: the released version's
// manifest is what lets its handler make threads (`channels`) and read messages (`history`); what it makes is
// recorded for it alone, and a version without the capability is refused.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };

const source = (capabilities: string) => `
  import type { Bot, Manifest } from "camel-bots";
  export const manifest = { ${capabilities} commands: [{ name: "open", description: "Open a ticket" }] } satisfies Manifest;
  export default {
    async command(event, ctx) {
      const thread = await ctx.discord.createThread(event.channel, { name: "ticket-" + event.user.name, members: [event.user.id] });
      const said = await ctx.discord.fetchMessages(event.channel, { limit: 2 });
      await ctx.discord.send(thread.id, "Hi " + event.user.name + ". Earlier: " + said.map(m => m.content).join(", "));
      await ctx.reply("Opened <#" + thread.id + ">");
    },
  } satisfies Bot;`;

test("a ticket bot makes a private thread and reads its channel once its manifest says so", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  const THREAD = snowflake();
  rest.handler = req => {
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    if (req.method === "GET" && req.path === `/channels/${CHANNEL}`) return { body: { id: CHANNEL, type: 0, guild_id: GUILD } };
    if (req.method === "POST" && req.path === `/channels/${CHANNEL}/threads`) return { body: { id: THREAD } };
    if (req.method === "GET" && req.path.startsWith(`/channels/${CHANNEL}/messages`)) {
      return { body: [{ id: "900000000000000002", content: "second", author: USER, timestamp: new Date().toISOString() }, { id: "900000000000000001", content: "first", author: USER, timestamp: new Date().toISOString() }] };
    }
    return undefined;
  };
  const keys = ed25519();
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 1 });
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await rest.stop();
  });
  node = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
  });
  await node.directory.upsertBot({ id: "tickets", name: "tickets" });
  await node.directory.bind("tickets", GUILD, [CHANNEL]);
  const release = async (capabilities: string) => {
    const { script, manifest } = await bundleBot({ "bot.ts": source(capabilities) }, "bot.ts", { pool: v8 });
    await node!.release("tickets", (await node!.versions.create("tickets", script, manifest)).version);
  };
  const open = async () => {
    const interaction = {
      id: snowflake(), application_id: APP, type: 2, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
      data: { id: "600000000000000001", name: "tickets", type: 1, options: [{ type: 1, name: "open" }] },
    };
    const body = JSON.stringify(interaction);
    const response = await fetch(`${node!.url}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    assert.equal(response.status, 200);
    await until(() => rest.find("PATCH", `/webhooks/${APP}/${interaction.token}/messages/@original`).length === 1, 15_000);
    return rest.find("PATCH", `/webhooks/${APP}/${interaction.token}/messages/@original`)[0]!.body.content as string;
  };

  // Without the capability, the handler's createThread is refused (and Discord never asked).
  await release("");
  assert.equal(await open(), "Something went wrong running this command.");
  // The event is recorded just after its reply goes out.
  let failed: Array<{ error: string }> = [];
  for (let i = 0; i < 400 && !failed.length; i++) {
    failed = (await node.db.query("select error from bot_events where bot = 'tickets'")).rows;
    if (!failed.length) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.match(failed[0]!.error, /createThread needs `channels: true` in the bot's manifest/);
  assert.equal(rest.find("POST", `/channels/${CHANNEL}/threads`).length, 0);

  // With it: the thread, its member, the message there with what it read, and the reply.
  await release("channels: true, history: true,");
  assert.equal(await open(), `Opened <#${THREAD}>`);
  const [made] = rest.find("POST", `/channels/${CHANNEL}/threads`);
  assert.deepEqual(made!.body, { name: "ticket-Ana", type: 12, auto_archive_duration: 1440, invitable: false });
  assert.equal(decodeURIComponent(String(made!.headers["x-audit-log-reason"])), "camel bot tickets (tickets)");
  assert.equal(rest.find("PUT", `/channels/${THREAD}/thread-members/${USER.id}`).length, 1);
  assert.equal(rest.find("POST", `/channels/${THREAD}/messages`)[0]!.body.content, "Hi Ana. Earlier: first, second");
  const { rows } = await node.db.query("select bot, guild, parent, kind, channel from discord_created");
  assert.deepEqual(rows, [{ bot: "tickets", guild: GUILD, parent: CHANNEL, kind: "thread", channel: THREAD }]);
});
