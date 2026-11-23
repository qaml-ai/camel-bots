// Real Postgres, SQLite and V8; only Discord and the public game peer are replaced.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { createNode } from "../src/app/index.ts";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { Games } from "../src/games/status.ts";
import { Outbound } from "../src/app/outbound.ts";
import type { MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

test("game status reaches live and preview handlers, uses the real owner and a shared cache, and refuses private peers", { skip, timeout: 60_000 }, async t => {
  const rest = await new FakeRest().start(); t.after(() => rest.stop());
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const camelRun = await fakeCamelRun(); t.after(() => camelRun.close());
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec(); t.after(() => v8.close());
  const node = await createNode({ node: "games", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1 } });
  t.after(() => node.crash());
  let connects = 0;
  const server = createServer(socket => { connects++; socket.once("data", () => socket.end(Buffer.from(readFileSync(new URL("./fixtures/games/minecraft.hex", import.meta.url), "utf8").trim(), "hex"))); });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const { script, manifest } = await bundleBot({ "bot.ts": `
    export const manifest = {};
    export default { async message(event, ctx) {
      try { const s = await ctx.games.status({ kind: "minecraft", host: "127.0.0.1", port: ${port} });
        await ctx.reply(s.online ? s.motd + ": " + s.players.online : "offline");
      } catch (e) { await ctx.reply(e.message); }
    } };
  ` }, "bot.ts", { pool: v8 });
  await node.db.query("insert into users (id, name) values ('games-owner', 'Owner')");
  await node.directory.upsertBot({ id: "gamebot", name: "gamebot", description: "Game status" });
  await node.db.query("insert into app_bots (bot, owner) values ('gamebot', 'games-owner')");
  await node.directory.bind("gamebot", "100000000000000001", ["200000000000000001"]);
  await node.release("gamebot", (await node.versions.create("gamebot", script, manifest)).version);
  const message = (): MessageEvent => ({ kind: "message", bot: "gamebot", guild: "100000000000000001", channel: "200000000000000001", user: { id: "300000000000000001", name: "Ana" }, at: Date.now(), message: { id: snowflake(), content: "status", mentionsBot: true } });
  const live = await node.dispatcher.dispatch(message());
  assert.ok(live.ran && live.outcome.ok, JSON.stringify(live));
  assert.match(JSON.stringify(rest.find("POST", /\/messages$/)), /refuses private/);
  const refused = await node.dispatcher.preview({ bot: "gamebot", owner: "games-owner", store: "gamebot--preview-0", script, manifest, event: message() });
  assert.match(JSON.stringify(refused.actions), /refuses private/); assert.equal(connects, 0);
  const games = new Games({ policy: new Outbound({ allow: ["127.0.0.1/32"] }) });
  const owners: string[] = [], status = games.status.bind(games);
  games.status = (bot, owner, q) => { owners.push(owner); return status(bot, owner, q); };
  // Only this test replaces the dispatcher's service; production has no allow-private setting.
  Object.defineProperty(node.dispatcher, "games", { value: games });
  const online = await node.dispatcher.dispatch(message());
  assert.ok(online.ran && online.outcome.ok, JSON.stringify(online));
  assert.match(JSON.stringify(rest.find("POST", /\/messages$/)), /Hello world: 2/);
  const preview = await node.dispatcher.preview({ bot: "gamebot", owner: "not-the-bot-owner", store: "gamebot--preview-0", script, manifest, event: message() });
  assert.equal(preview.outcome.ok, true, JSON.stringify(preview));
  assert.match(JSON.stringify(preview.actions), /Hello world: 2/);
  assert.deepEqual(owners, ["games-owner", "games-owner"]); assert.equal(connects, 1);
  assert.equal(preview.costUsd, 0);
});
