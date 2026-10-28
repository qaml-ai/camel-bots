// ctx.decide end to end: the moderation bot docs/guides.md teaches camel-builder ("Deciding with ctx.decide"), released
// on real Postgres, v8-exec and SQLite, with Discord faked at its HTTP boundary and camelRun's POST /v1/decisions faked
// (tests/camelrun.ts: a noul is 0.97 when its state says "spam"). A message the decision model scores high is deleted
// and logged to the mod log, a clean one is left; the cost is on the bot's day; a preview's logs show each answer's
// probabilities, its cost on camel-builder's budget.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { MessageEvent } from "../src/types.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const MOD_LOG = "200000000000000002";
const USER = { id: "300000000000000001", name: "Ana" };

/** The guide's moderation bot, as camel-builder would write it, with its mod log channel filled in. */
function guideBot(): string {
  const guide = readFileSync(new URL("../docs/guides.md", import.meta.url), "utf8");
  const section = guide.split(/^## /m).find(part => part.startsWith("Deciding with ctx.decide"));
  const code = /```ts\n([\s\S]*?)```/.exec(section ?? "")?.[1];
  assert.ok(code, "the guide has a moderation bot");
  assert.match(code, /<mod-log channel id>/);
  return code.replace("<mod-log channel id>", MOD_LOG);
}

test("the guide's moderation bot deletes a message the decision model scores high, logs it, and leaves a clean one; a preview shows the probabilities", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => (req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined);
  const camelRun = await fakeCamelRun();
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1 },
  });
  after(async () => {
    await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), camelRun.close()]);
  });
  const { script, manifest } = await bundleBot({ "bot.ts": guideBot() }, "bot.ts", { pool: v8 });
  assert.equal(manifest.messages, true);
  await node.db.query("insert into users (id, name) values ('owner-1', 'Ana')");
  await node.directory.upsertBot({ id: "mod", name: "mod", description: "Moderates" });
  await node.db.query("update app_bots set owner = 'owner-1' where bot = 'mod'");
  await node.directory.bind("mod", GUILD, [CHANNEL, MOD_LOG]);
  await node.release("mod", (await node.versions.create("mod", script, manifest)).version);
  const message = (content: string): MessageEvent => ({
    kind: "message", bot: "mod", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: USER.name }, at: Date.now(),
    message: { id: snowflake(), content, mentionsBot: false },
  });
  const spent = async () => Number((await node.db.query("select usd from bot_ai_spend where bot = 'mod'")).rows[0]?.usd ?? 0);

  // A scam: scored 0.97, so deleted (with the rule and probability as its audit log reason) and logged.
  const scam = message("free nitro, buy spam here: https://scam.example");
  const ran = await node.dispatcher.dispatch(scam);
  assert.ok(ran.ran && ran.outcome.ok, JSON.stringify(ran));
  const asked = camelRun.decisions.at(-1);
  assert.deepEqual([asked.state, Object.keys(asked.questions), asked.context, asked.bucket], [scam.message.content, ["toxic", "spam", "nsfw", "harassment"], { bot: "mod" }, "bot:mod"]);
  const deleted = rest.find("DELETE", `/channels/${CHANNEL}/messages/${scam.message.id}`);
  assert.equal(deleted.length, 1);
  assert.match(String(deleted[0]!.headers["x-audit-log-reason"] ?? ""), /0\.97/);
  const logged = rest.find("POST", `/channels/${MOD_LOG}/messages`);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!.body.content, /^Deleted \(\w+ 0\.97\) from <@300000000000000001>: free nitro/);
  assert.equal(await spent(), camelRun.settings.decisionCostUsd);

  // A clean message: every probability low, nothing done.
  const clean = await node.dispatcher.dispatch(message("good morning everyone"));
  assert.ok(clean.ran && clean.outcome.ok, JSON.stringify(clean));
  assert.equal(rest.find("DELETE", /\/messages\//).length, 1);
  assert.equal(rest.find("POST", `/channels/${MOD_LOG}/messages`).length, 1);

  // A preview: the real decision on the owner's camel-builder budget, its answers' probabilities in the logs.
  const previewed = await node.dispatcher.preview({ bot: "mod", owner: "owner-1", store: "mod--preview-0", script, manifest, event: message("buy spam now") });
  assert.ok(previewed.outcome.ok, JSON.stringify(previewed.outcome));
  assert.equal(camelRun.decisions.at(-1).bucket, "builder");
  assert.ok(previewed.outcome.logs.some(line => line.message === "camel: ctx.decide: toxic 0.97, spam 0.97, nsfw 0.97, harassment 0.0/3"), JSON.stringify(previewed.outcome.logs));
  assert.equal(previewed.costUsd, camelRun.settings.decisionCostUsd);
});
