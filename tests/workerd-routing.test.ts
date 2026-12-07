import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createRoutedWorkerdClient,
  matchesWorkerdShardRoute,
  parseWorkerdShardRoutes,
  WorkerdClient,
} from "../src/runtime/index.ts";

describe("Cloudflare DO canary & cutover shard routing", () => {
  it("matches exact shards, guild-scoped shards, preview shards, and wildcard *", () => {
    const canary = parseWorkerdShardRoutes("b38b998981b759286, bot_alpha ");
    assert.equal(matchesWorkerdShardRoute("b38b998981b759286", canary), true);
    assert.equal(matchesWorkerdShardRoute("b38b998981b759286--g123456789", canary), true);
    assert.equal(matchesWorkerdShardRoute("b38b998981b759286--preview-2--g123", canary), true);
    assert.equal(matchesWorkerdShardRoute("preview:b38b998981b759286:9", canary), true);
    assert.equal(matchesWorkerdShardRoute("bot_alpha", canary), true);
    assert.equal(matchesWorkerdShardRoute("bot_other", canary), false);
    assert.equal(matchesWorkerdShardRoute(undefined, canary), false);

    const all = parseWorkerdShardRoutes("*");
    assert.equal(matchesWorkerdShardRoute("any-bot", all), true);
    assert.equal(matchesWorkerdShardRoute(undefined, all), true);

    const empty = parseWorkerdShardRoutes("");
    assert.equal(matchesWorkerdShardRoute("b38b998981b759286", empty), false);
  });

  it("routes shardInfo/shardSql calls to secondary client only for matched shards", async () => {
    const calls: Array<{ target: string; url: string }> = [];
    const mkClient = (name: string) =>
      new WorkerdClient({
        url: `http://${name}.test`,
        fetch: async (url) => {
          calls.push({ target: name, url: String(url) });
          return new Response(JSON.stringify({ shardId: name, databaseSizeBytes: 4096, maxDatabaseSizeBytes: 1000, alarmAt: null }), { status: 200 });
        },
      });
    const routed = createRoutedWorkerdClient(mkClient("primary"), mkClient("cf"), parseWorkerdShardRoutes("b38b998981b759286"));

    await routed.shardInfo("b38b998981b759286");
    await routed.shardInfo("b38b998981b759286--g999");
    await routed.shardInfo("other-bot");
    await routed.health();

    assert.deepEqual(
      calls.map(c => c.target),
      ["cf", "cf", "primary", "primary"],
    );
  });
});
