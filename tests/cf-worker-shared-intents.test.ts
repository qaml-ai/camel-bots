import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AppFlags, EDGE_INTENTS, Intents, sharedIntents } from "../src/discord/index.ts";
import {
  readSharedAppFlags,
  runWorkerScheduled,
  type DurableObjectIdLike,
  type DurableObjectNamespaceLike,
  type WorkerEnv,
} from "../cloudflare-worker/src/index.ts";
import { FakeRest } from "./discord/fakes.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
/** The camel app as Discord describes it: Message Content and Server Members granted. */
const FLAGS = AppFlags.GATEWAY_MESSAGE_CONTENT | AppFlags.GATEWAY_GUILD_MEMBERS;

/** Two shared shards that remember the intents `/start` configures, answering as SharedGatewayDO does. */
function shards(initial: number) {
  const intents = new Map<string, number>();
  const calls: Array<{ name: string; path: string; body: Record<string, unknown> | undefined }> = [];
  const ns: DurableObjectNamespaceLike = {
    idFromName(name: string): DurableObjectIdLike { return { name, toString: () => name }; },
    get(id: DurableObjectIdLike) {
      const name = id.name ?? id.toString();
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(input, init);
          const body = (await req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
          const path = new URL(req.url).pathname;
          calls.push({ name, path, body });
          if (path === "/start" && typeof body?.intents === "number") intents.set(name, body.intents);
          const status = { shardId: Number(name.split("-").pop()), state: "connected", intents: intents.get(name) ?? initial };
          return new Response(JSON.stringify({ ok: true, status }), { headers: { "content-type": "application/json" } });
        },
      };
    },
  };
  return { ns, calls, intents };
}

describe("the shared gateway's intents follow the camel app's flags", () => {
  it("a shard on the edge's intents is configured with the app's and identifies again; one on them is left alone", async () => {
    const fake = await new FakeRest().start();
    try {
      fake.handler = (r) => (r.path === "/applications/@me" ? { body: { id: "999000000000000001", flags: FLAGS } } : undefined);
      const wanted = sharedIntents(FLAGS);
      assert.equal(wanted, EDGE_INTENTS | Intents.GUILD_MEMBERS, "the flags grant Server Members, which the edge's intents lack");
      const gateway = shards(EDGE_INTENTS);
      const env: WorkerEnv = { INTERNAL_SECRET: "s", DISCORD_TOKEN: "t", DISCORD_API_BASE: fake.url, SHARED_SHARD_COUNT: "2", SHARED_GATEWAY: gateway.ns };

      const first = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: NOW }, env, undefined, { now: () => NOW });
      assert.deepEqual(first.errors, []);
      assert.equal(first.sharedShardsWoken, 2);
      assert.equal(first.sharedIntentsChanged, 2);
      for (const name of ["shared-shard-0", "shared-shard-1"]) {
        const own = gateway.calls.filter((call) => call.name === name);
        assert.deepEqual(own.map((call) => call.path), ["/start", "/start", "/reconnect"], `${name}: woken, configured, identified again`);
        assert.equal(own[0]!.body?.intents, undefined, "the wake asks the shard what it has");
        assert.equal(own[1]!.body?.intents, wanted);
        assert.deepEqual(own[2]!.body, { fresh: true }, "a RESUME would keep the old intents");
        assert.equal(gateway.intents.get(name), wanted);
      }
      assert.equal(fake.requests.filter((r) => r.path === "/applications/@me").length, 1, "the flags are read once a tick");

      // The next tick: the shards have the app's intents, so they are only woken.
      gateway.calls.length = 0;
      const second = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: NOW + 60_000 }, env, undefined, { now: () => NOW + 60_000 });
      assert.deepEqual(second.errors, []);
      assert.equal(second.sharedIntentsChanged, undefined);
      assert.deepEqual(gateway.calls.map((call) => call.path), ["/start", "/start"]);
    } finally {
      await fake.stop();
    }
  });

  it("unread flags change nothing, and an app without Server Members keeps the edge's intents", async () => {
    const fake = await new FakeRest().start();
    try {
      // Discord answers nothing useful: the flags are unread, and the shards keep what they have (no identify churn).
      fake.handler = (r) => (r.path === "/applications/@me" ? { status: 503, body: { message: "later" } } : undefined);
      const gateway = shards(EDGE_INTENTS);
      const env: WorkerEnv = { INTERNAL_SECRET: "s", DISCORD_TOKEN: "t", DISCORD_API_BASE: fake.url, SHARED_SHARD_COUNT: "1", SHARED_GATEWAY: gateway.ns };
      const unread = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: NOW }, env, undefined, { now: () => NOW });
      assert.deepEqual(unread.errors, []);
      assert.equal(unread.sharedShardsWoken, 1);
      assert.equal(unread.sharedIntentsChanged, undefined);
      assert.deepEqual(gateway.calls.map((call) => call.path), ["/start"]);

      // Without a token there is nothing to read with.
      assert.equal(await readSharedAppFlags({}), null);

      // Message Content granted, Server Members not: the app's intents are the edge's; nothing to change.
      fake.handler = (r) => (r.path === "/applications/@me" ? { body: { id: "999000000000000001", flags: AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED } } : undefined);
      gateway.calls.length = 0;
      const same = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: NOW }, env, undefined, { now: () => NOW });
      assert.deepEqual(same.errors, []);
      assert.equal(same.sharedIntentsChanged, undefined);
      assert.deepEqual(gateway.calls.map((call) => call.path), ["/start"]);
    } finally {
      await fake.stop();
    }
  });
});
