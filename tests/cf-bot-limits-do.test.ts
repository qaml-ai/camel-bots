// A bot's abuse caps across isolates (cloudflare-worker/src/bot-limits-do.ts). On Workers a bot's events run in many
// isolates, each with its own SendLimiter windows (src/discord/host.ts) and Outbound minute (src/app/outbound.ts), so a
// bot that spread its sends got the cap times the isolates. BotLimitsDO holds one bot's windows; an invocation syncs
// them before and after each of the bot's events (Dispatcher.withLimits), so every isolate's limiters count what the
// others took. No Postgres: a mock DO storage.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BOT_LIMITS_MAX_KEYS,
  BOT_LIMITS_MAX_PER_KEY,
  BOT_LIMITS_MAX_VALUE_BYTES,
  BOT_LIMITS_KEEP_MS,
  BOT_LIMITS_LOG_INTERVAL_MS,
  BOT_LIMITS_SYNC_TIMEOUT_MS,
  BotLimitsController,
  BotLimitsDO,
  createBotLimitsSync,
  createBotLimitsSyncState,
  limiterStorageKey,
  mergeWindows,
  type BotLimitWindows,
} from "../cloudflare-worker/src/bot-limits-do.ts";
import type { DurableObjectStateLike, DurableObjectStorageLike } from "../cloudflare-worker/src/gateway-protocol.ts";
import { SendLimiter } from "../src/discord/host.ts";
import { Outbound } from "../src/app/outbound.ts";
import { Dispatcher, type DispatcherOptions } from "../src/app/dispatcher.ts";
import { RequestScope } from "../cloudflare-worker/src/request-scope.ts";
import type { BotEvent } from "../src/types.ts";

class MockStorage implements DurableObjectStorageLike {
  readonly data = new Map<string, unknown>();
  puts = 0;
  alarms = 0;
  failPuts = false;
  async get<T = unknown>(key: string): Promise<T | undefined> { return this.data.get(key) as T | undefined; }
  async put<T = unknown>(key: string, value: T): Promise<void> {
    if (this.failPuts) throw new Error("storage down");
    this.puts++;
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string | string[]): Promise<boolean | number> { return Array.isArray(key) ? key.filter((k) => this.data.delete(k)).length : this.data.delete(key); }
  async list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    const prefix = options?.prefix ?? "";
    for (const [k, v] of this.data) {
      if (k.startsWith(prefix)) out.set(k, structuredClone(v) as T);
    }
    return out;
  }
  async setAlarm(): Promise<void> { this.alarms++; }
  async deleteAlarm(): Promise<void> {}
}

const state = (storage = new MockStorage()): DurableObjectStateLike & { storage: MockStorage } => ({ storage, waitUntil() {} });

/** A namespace of real BotLimitsDOs, one per name, sharing nothing but the fake network. */
function namespace(secret = "test-internal-secret") {
  const objects = new Map<string, BotLimitsDO>();
  const storages = new Map<string, MockStorage>();
  let calls = 0;
  return {
    secret,
    calls: () => calls,
    storages,
    ns: {
      idFromName: (name: string) => ({ toString: () => name }),
      get: (id: { toString(): string }) => ({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          calls++;
          const name = id.toString();
          let object = objects.get(name);
          if (!object) {
            const storage = new MockStorage();
            storages.set(name, storage);
            objects.set(name, object = new BotLimitsDO(state(storage), secret ? { INTERNAL_SECRET: secret } : {}));
          }
          return object.fetch(new Request(String(input), init));
        },
      }),
    },
  };
}

describe("BotLimitsDO", () => {
  it("mergeWindows unions a timestamp once, in order, within the hour, bounded in keys", () => {
    const now = 1_700_000_000_000;
    const merged = mergeWindows(
      { actions: { b1: [now - 5_000, now - 1_000], "b1:ch": [now - 10] } },
      { actions: { b1: [now - 1_000, now - 2_000, now - 3_700_000, Number.NaN] }, pings: { "b1:ch": [now - 100] } },
      now,
    );
    assert.deepEqual(merged, { actions: { b1: [now - 5_000, now - 2_000, now - 1_000], "b1:ch": [now - 10] }, pings: { "b1:ch": [now - 100] } });
    // Multisets: three actions in one millisecond stay three, and syncing the same windows again adds nothing.
    const burst = mergeWindows({ actions: { b1: [now, now, now] } }, { actions: { b1: [now, now] } }, now);
    assert.deepEqual(burst, { actions: { b1: [now, now, now] } });
    assert.deepEqual(mergeWindows(burst, burst, now), burst);
    const many: Record<string, number[]> = { b1: [now] };
    for (let i = 0; i < BOT_LIMITS_MAX_KEYS + 20; i++) many[`b1:${i}`] = [now - i];
    const bounded = mergeWindows({}, { actions: many }, now);
    assert.equal(Object.keys(bounded.actions!).length, BOT_LIMITS_MAX_KEYS);
    assert.ok(bounded.actions!.b1, "the bot's own key stays");
    assert.ok(bounded.actions!["b1:0"] && !bounded.actions!["b1:219"], "the least recent sub-keys go");
  });

  it("the DO joins each sync to what it holds, persists it, and asks for the secret", async () => {
    const ctx = state();
    const object = new BotLimitsDO(ctx, { INTERNAL_SECRET: "s" });
    const headers = { "content-type": "application/json", "x-internal-secret": "s" };
    const now = Date.now();
    const post = (windows: BotLimitWindows, h: Record<string, string> = headers) =>
      object.fetch(new Request("https://do/sync", { method: "POST", headers: h, body: JSON.stringify({ windows }) }));
    assert.equal((await post({}, { "content-type": "application/json" })).status, 403);
    const first = await post({ actions: { b1: [now - 100] } });
    assert.deepEqual(await first.json(), { windows: { actions: { b1: [now - 100] } } });
    const second = await post({ actions: { b1: [now - 50] }, fetch: { b1: [now - 10] } });
    assert.deepEqual(await second.json(), { windows: { actions: { b1: [now - 100, now - 50] }, fetch: { b1: [now - 10] } } });
    assert.equal(ctx.storage.puts, 0, "nothing is written until the alarm");
    await object.alarm();
    assert.deepEqual(ctx.storage.data.get("windows:actions"), { b1: [now - 100, now - 50] });
    assert.deepEqual(ctx.storage.data.get("windows:fetch"), { b1: [now - 10] });
    assert.equal(ctx.storage.data.get("windows"), undefined, "legacy single-key blob is not written");
    // A new instance over the same storage (an eviction) holds the same windows.
    const again = new BotLimitsController(ctx.storage);
    assert.deepEqual(await again.status(), { limiters: 2, keys: 2, timestamps: 3 });
    assert.equal((await object.fetch(new Request("https://do/sync", { method: "POST", headers, body: "[]" }))).status, 400);
  });

  it("fails closed with 503 when INTERNAL_SECRET is unset and rejects wrong secret with 403", async () => {
    const unconfigured = new BotLimitsDO(state(), {});
    const res503 = await unconfigured.fetch(new Request("https://do/status"));
    assert.equal(res503.status, 503);

    const configured = new BotLimitsDO(state(), { INTERNAL_SECRET: "expected-secret" });
    assert.equal((await configured.fetch(new Request("https://do/status"))).status, 403);
    assert.equal(
      (await configured.fetch(new Request("https://do/status", { headers: { "x-internal-secret": "wrong" } }))).status,
      403,
    );
    assert.equal(
      (await configured.fetch(new Request("https://do/status", { headers: { "x-internal-secret": "expected-secret" } }))).status,
      200,
    );
  });

  it("migrates legacy single 'windows' storage key to per-limiter keys, prunes per limiter window, deletes empty keys, and stays below 128 KiB per value", async () => {
    const storage = new MockStorage();
    let now = 1_700_000_000_000;
    // Seed legacy single-key blob before constructing controller.
    storage.data.set("windows", {
      actions: { b1: [now - 2_000] },
      fetch: { b1: [now - 20_000] },
      pings: { "b1:ch": [now - 120_000] },
    });
    const controller = new BotLimitsController(storage, () => now);
    const loaded = await controller.sync({});
    assert.deepEqual(loaded, {
      actions: { b1: [now - 2_000] },
      fetch: { b1: [now - 20_000] },
      pings: { "b1:ch": [now - 120_000] },
    });
    await controller.flush();
    assert.equal(storage.data.has("windows"), false, "legacy 'windows' key deleted after migration");
    assert.deepEqual(storage.data.get(limiterStorageKey("actions")), { b1: [now - 2_000] });
    assert.deepEqual(storage.data.get(limiterStorageKey("fetch")), { b1: [now - 20_000] });
    assert.deepEqual(storage.data.get(limiterStorageKey("pings")), { "b1:ch": [now - 120_000] });

    // Advance 15s: 10s 'actions' window expires while 60s 'fetch' and 1h 'pings' remain; flush deletes empty key.
    now += 15_000;
    const after15s = await controller.sync({});
    assert.equal(after15s.actions, undefined, "10s actions window pruned after 15s");
    assert.deepEqual(after15s.fetch, { b1: [1_700_000_000_000 - 20_000] });
    assert.deepEqual(after15s.pings, { "b1:ch": [1_700_000_000_000 - 120_000] });
    await controller.flush();
    assert.equal(storage.data.has(limiterStorageKey("actions")), false, "empty windows:actions key deleted on flush");
    assert.ok(storage.data.has(limiterStorageKey("fetch")));
    assert.ok(storage.data.has(limiterStorageKey("pings")));

    // Pathological single limiter with 200 keys x 200 timestamps stays safely below Cloudflare's 128 KiB cap.
    const huge: Record<string, number[]> = { b1: Array.from({ length: BOT_LIMITS_MAX_PER_KEY }, (_, i) => now - i) };
    for (let k = 0; k < BOT_LIMITS_MAX_KEYS; k++) {
      huge[`b1:viewer:${String(k).padStart(6, "0")}`] = Array.from({ length: BOT_LIMITS_MAX_PER_KEY }, (_, i) => now - k - i);
    }
    const capped = mergeWindows({}, { actions: huge }, now);
    const bytes = new TextEncoder().encode(JSON.stringify(capped.actions)).byteLength;
    assert.ok(bytes <= BOT_LIMITS_MAX_VALUE_BYTES, `expected <= ${BOT_LIMITS_MAX_VALUE_BYTES} bytes, got ${bytes}`);
    assert.ok(capped.actions?.b1, "root bot key preserved under byte cap");
  });

  it("two isolates share one bot's cap: what one took counts against the other, and the DM, ping and fetch windows ride along", async () => {
    const { ns, storages, calls } = namespace("s");
    const isolate = () => {
      const limiters = {
        actions: new SendLimiter({ limit: 5, windowMs: 10_000, what: "actions" }),
        dms: new SendLimiter({ limit: 2, windowMs: 60_000, what: "DMs" }),
        pings: new SendLimiter({ limit: 1, windowMs: 3_600_000, what: "pings" }),
        fetch: new Outbound({ perMinute: 3 }),
      };
      return { limiters, sync: createBotLimitsSync(ns, limiters, { secret: "s" }) };
    };
    const a = isolate(), b = isolate();
    // Isolate A: three actions, one DM (its public key), one ping in a channel, then its event ends and it publishes.
    await a.sync.sync("bot1");
    for (let i = 0; i < 3; i++) assert.equal(a.limiters.actions.tryTake("bot1"), true);
    assert.equal(a.limiters.dms.tryTake("bot1:public"), true);
    assert.equal(a.limiters.pings.tryTake("bot1:chan9"), true);
    await a.sync.sync("bot1");
    // Isolate B starts an event for the same bot: it has room for two actions, one DM, no ping in that channel.
    await b.sync.sync("bot1");
    assert.equal(b.limiters.actions.tryTake("bot1"), true);
    assert.equal(b.limiters.actions.tryTake("bot1"), true);
    assert.equal(b.limiters.actions.tryTake("bot1"), false, "the cap counts A's three");
    assert.equal(b.limiters.dms.tryTake("bot1:public"), true);
    assert.equal(b.limiters.dms.tryTake("bot1:public"), false);
    assert.equal(b.limiters.pings.tryTake("bot1:chan9"), false, "A pinged that channel");
    assert.equal(b.limiters.pings.tryTake("bot1:chan2"), true, "another channel is free");
    // Another bot's windows are another DO's: untouched.
    await b.sync.sync("bot2");
    assert.equal(b.limiters.actions.tryTake("bot2"), true);
    assert.deepEqual([...storages.keys()], ["bot1", "bot2"]);
    // B publishes; A's next event sees B's two actions on top of its own three: full.
    await b.sync.sync("bot1");
    await a.sync.sync("bot1");
    assert.equal(a.limiters.actions.tryTake("bot1"), false);
    assert.ok(a.limiters.actions.msUntilRoom("bot1") > 0);
    assert.deepEqual(Object.keys(a.limiters.actions.windows("bot1")), ["bot1"]);
    assert.equal(a.limiters.actions.windows("bot1").bot1!.length, 5);
    assert.ok(calls() >= 6);
  });

  it("the fetch cap's minute is shared the same way, and a failing DO leaves the isolate's own windows in force", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const { ns, secret } = namespace();
    const a = new Outbound({ perMinute: 2 }), b = new Outbound({ perMinute: 2 });
    const now = Date.now();
    a.merge({ bot1: [now - 10, now - 5] });
    assert.deepEqual(Object.keys(a.windows("bot1")), ["bot1"]);
    const syncA = createBotLimitsSync(ns, { fetch: a }, { secret }), syncB = createBotLimitsSync(ns, { fetch: b }, { secret });
    await syncA.sync("bot1");
    await syncB.sync("bot1");
    assert.equal(b.windows("bot1").bot1!.length, 2, "B sees A's two requests");
    // A DO that answers 500: logged once, the event goes on with what the isolate knows.
    const broken = createBotLimitsSync(
      { idFromName: (n) => ({ toString: () => n }), get: () => ({ fetch: async () => new Response("no", { status: 500 }) }) },
      { fetch: new Outbound() },
    );
    await broken.sync("bot1");
    await broken.sync("bot1");
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0]?.arguments[0]), /cf_worker_bot_limits_sync_failed/);
  });
});


describe("BotLimitsDO write volume", () => {
  it("writes a row only on an alarm after a change, and not at all for syncs that change nothing", async () => {
    const storage = new MockStorage();
    const object = new BotLimitsDO(state(storage), { INTERNAL_SECRET: "s" });
    const now = Date.now();
    const post = (windows: BotLimitWindows) =>
      object.fetch(new Request("https://do/sync", { method: "POST", headers: { "x-internal-secret": "s" }, body: JSON.stringify({ windows }) }));
    await post({ actions: { b1: [now - 100] } });
    await post({ actions: { b1: [now - 100] } });
    await post({});
    await post({ actions: { b1: [now - 50] } });
    assert.equal(storage.puts, 0);
    assert.equal(storage.alarms, 1, "one alarm armed for the burst");
    await object.alarm();
    assert.equal(storage.puts, 1);
    await post({ actions: { b1: [now - 50] } });
    await object.alarm();
    assert.equal(storage.puts, 1, "an unchanged union is not written again");
  });

  it("logs a failing put once, loudly, and keeps the windows for the retry", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const storage = new MockStorage();
    const controller = new BotLimitsController(storage);
    await controller.sync({ actions: { b1: [Date.now()] } });
    storage.failPuts = true;
    await assert.rejects(controller.flush(), /storage down/);
    await assert.rejects(controller.flush(), /storage down/);
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0]?.arguments[0]), /cf_worker_bot_limits_put_failed/);
    storage.failPuts = false;
    await controller.flush();
    assert.equal(storage.puts, 1);
  });

  it("keeps concurrent sync() mutations dirty during an in-flight storage.put() and persists them on the next alarm", async () => {
    let releasePut!: () => void;
    let releaseFirstPutReady!: () => void;
    let putBlocked = true;
    const firstPutStarted = new Promise<void>((resolve) => { releaseFirstPutReady = resolve; });
    const storage = new MockStorage();
    const origPut = storage.put.bind(storage);
    storage.put = async <T = unknown>(key: string, value: T) => {
      if (putBlocked) {
        putBlocked = false;
        releaseFirstPutReady();
        await new Promise<void>((resolve) => { releasePut = resolve; });
      }
      return origPut(key, value);
    };
    const now = 1_700_000_000_000;
    const controller = new BotLimitsController(storage, () => now);
    await controller.sync({ actions: { b1: [now - 100] } });
    assert.equal(storage.alarms, 1);
    const flushing = controller.flush();
    await firstPutStarted;
    // A concurrent sync arrives while storage.put() is still in flight.
    await controller.sync({ actions: { b1: [now - 50] } });
    assert.equal(storage.alarms, 2, "concurrent mutation arms a follow-up alarm");
    releasePut();
    await flushing;
    // The first put persisted only the snapshot before the concurrent sync.
    assert.deepEqual(storage.data.get("windows:actions"), { b1: [now - 100] });
    // The next alarm sees #dirty is still true and persists the concurrent mutation.
    await controller.flush();
    assert.equal(storage.puts, 2);
    assert.deepEqual(storage.data.get("windows:actions"), { b1: [now - 100, now - 50] });
  });

  it("does not permanently wedge #alarmArmed when setAlarm() throws", async () => {
    const storage = new MockStorage();
    let failAlarm = true;
    const origSetAlarm = storage.setAlarm.bind(storage);
    storage.setAlarm = async () => {
      if (failAlarm) throw new Error("alarm unavailable");
      return origSetAlarm();
    };
    const now = 1_700_000_000_000;
    const controller = new BotLimitsController(storage, () => now);
    await assert.rejects(controller.sync({ actions: { b1: [now - 100] } }), /alarm unavailable/);
    assert.equal(storage.alarms, 0);
    failAlarm = false;
    // Even an unchanged sync re-arms the alarm because the controller is still dirty and unarmed.
    await controller.sync({ actions: { b1: [now - 100] } });
    assert.equal(storage.alarms, 1);
    await controller.flush();
    assert.equal(storage.puts, 1);
    assert.deepEqual(storage.data.get("windows:actions"), { b1: [now - 100] });
  });

  it("persists @everyone pings immediately so an idle DO eviction before the 5-minute alarm never leaks the hourly ping limit", async () => {
    const storage = new MockStorage();
    const initial = Date.now() - 120_000;
    let now = initial;
    const first = new BotLimitsController(storage, () => now);
    await first.sync({ pings: { "bot1:chan9": [initial - 2_000, initial - 1_000, initial] } });
    assert.equal(storage.puts, 1, "pings are persisted immediately without waiting for the 5-minute alarm");

    // Simulate idle DO eviction 2 minutes later (NO alarm() ever ran!): a fresh controller loads from storage.
    now = Date.now();
    const evicted = new BotLimitsController(storage, () => now);
    const synced = await evicted.sync({});
    assert.deepEqual(synced.pings, { "bot1:chan9": [initial - 2_000, initial - 1_000, initial] });

    // A second isolate merging from the evicted DO still enforces the 3/hour @everyone ping cap.
    const pings = new SendLimiter({ limit: 3, windowMs: 3_600_000, what: "@everyone pings" });
    pings.merge(synced.pings!, now);
    assert.equal(pings.tryTake("bot1:chan9"), false, "3 pings already used within the hour");
    assert.equal(pings.tryTake("bot1:chan2"), true, "another channel is unaffected");
  });

  it("serializes immediate pings persistence behind an in-flight flush so older snapshots cannot overwrite new pings", async () => {
    let releasePut!: () => void;
    let firstPutStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstPutStarted = resolve; });
    let blockFirst = true;
    const storage = new MockStorage();
    const origPut = storage.put.bind(storage);
    storage.put = async <T = unknown>(key: string, value: T) => {
      if (blockFirst) {
        blockFirst = false;
        firstPutStarted();
        await new Promise<void>((resolve) => { releasePut = resolve; });
      }
      return origPut(key, value);
    };
    const now = 1_700_000_000_000;
    const controller = new BotLimitsController(storage, () => now);
    await controller.sync({ actions: { b1: [now - 100] } });
    const flushing = controller.flush();
    await started;

    const pingSync = controller.sync({ pings: { "b1:ch1": [now] } });
    await Promise.resolve();
    releasePut();
    await Promise.all([flushing, pingSync]);
    assert.equal(storage.puts, 2);
    assert.deepEqual(storage.data.get("windows:pings"), { "b1:ch1": [now] });
  });

  it("fails open and arms the retry alarm when immediate pings persistence fails", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const storage = new MockStorage();
    storage.failPuts = true;
    const now = 1_700_000_000_000;
    const controller = new BotLimitsController(storage, () => now);
    const merged = await controller.sync({ pings: { "b1:ch1": [now] } });
    assert.deepEqual(merged.pings, { "b1:ch1": [now] });
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(storage.alarms, 1, "retry alarm armed after failed immediate put");
    storage.failPuts = false;
    await controller.flush();
    assert.equal(storage.puts, 1);
    assert.deepEqual(storage.data.get("windows:pings"), { "b1:ch1": [now] });
  });

  it("the invocation skips the after-sync when nothing was taken, and the before-sync for a bot with no windows that synced lately", async () => {
    const { ns, calls, secret } = namespace();
    let at = 1_700_000_000_000;
    const limiter = new SendLimiter({ limit: 5, windowMs: 10_000, what: "actions" });
    const sync = createBotLimitsSync(ns, { actions: limiter }, { secret, now: () => at });
    await sync.sync("bot1", "before");
    assert.equal(calls(), 1);
    await sync.sync("bot1", "after");
    assert.equal(calls(), 1, "an event that took nothing posts nothing");
    at += 1_000;
    await sync.sync("bot1", "before");
    assert.equal(calls(), 1, "no windows and synced a second ago");
    at += 10_000;
    await sync.sync("bot1", "before");
    assert.equal(calls(), 2, "stale: sync again");
    assert.equal(limiter.tryTake("bot1"), true);
    await sync.sync("bot1", "after");
    assert.equal(calls(), 3, "an event that took a send posts it");
    await sync.sync("bot1", "after");
    assert.equal(calls(), 3);
    assert.equal(sync.skipped(), 3);
  });

  it("a slow DO is given up on after the short timeout, counted and logged on the first", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const hang = { idFromName: (n: string) => ({ toString: () => n }), get: () => ({ fetch: (_u: unknown, init?: RequestInit) => new Promise<Response>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))) }) };
    const sync = createBotLimitsSync(hang, { fetch: new Outbound() }, { timeoutMs: 20 });
    const started = Date.now();
    const keepAlive = setTimeout(() => {}, 2_000); // AbortSignal.timeout's timer is unref'd
    await sync.sync("bot1");
    await sync.sync("bot1");
    clearTimeout(keepAlive);
    assert.ok(Date.now() - started < 1_000);
    assert.equal(sync.failures(), 2);
    assert.equal(errors.mock.callCount(), 1);
  });
});


describe("BotLimitsDO request lifetimes", () => {
  it("allows a cold DO call longer than 300 ms under the production timeout", async () => {
    const limiter = new Outbound();
    const at = Date.now();
    const cold = {
      idFromName: (name: string) => ({ toString: () => name }),
      get: () => ({ fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 350);
          init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal?.reason); }, { once: true });
        });
        return Response.json({ windows: { fetch: { bot1: [at] } } });
      } }),
    };
    const sync = createBotLimitsSync(cold, { fetch: limiter });
    assert.equal(BOT_LIMITS_SYNC_TIMEOUT_MS, 2_000);
    await sync.sync("bot1");
    assert.equal(sync.failures(), 0);
    assert.deepEqual(limiter.windows("bot1"), { bot1: [at] });
  });

  it("shares only data across fresh request wrappers, including empty freshness and fetch windows", async () => {
    const state = createBotLimitsSyncState();
    const { ns, calls, secret } = namespace();
    const first = createBotLimitsSync(ns, { fetch: new Outbound() }, { state, secret });
    await first.sync("bot1");
    const fetch = new Outbound();
    const next = createBotLimitsSync(ns, { fetch }, { state, secret });
    await next.sync("bot1");
    assert.equal(calls(), 1, "the second request keeps the first request's freshness");
    const at = Date.now();
    fetch.merge({ bot1: [at] });
    await next.sync("bot1", "after");
    let currentRequestCalls = 0;
    const current = new Outbound();
    const third = createBotLimitsSync({
      ...ns,
      get: id => ({ fetch: async (input, init) => { currentRequestCalls++; return ns.get(id).fetch(input, init); } }),
    }, { fetch: current }, { state, secret });
    await third.sync("bot1");
    assert.equal(currentRequestCalls, 1, "I/O belongs to the new request's namespace");
    assert.deepEqual(current.windows("bot1"), { bot1: [at] }, "a new Outbound inherits the previous request's windows");
    await third.sync("bot1", "after");
    assert.equal(currentRequestCalls, 1, "unchanged windows need no post-event call");
  });

  it("retains unsynced fetch windows across requests and throttles failures across wrappers", async (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const state = createBotLimitsSyncState();
    let now = Date.now();
    const broken = { idFromName: (name: string) => ({ toString: () => name }), get: () => ({ fetch: async () => new Response("no", { status: 503 }) }) };
    const original = new Outbound();
    original.merge({ bot1: [now] });
    await createBotLimitsSync(broken, { fetch: original }, { state, now: () => now }).sync("bot1", "after");
    for (let i = 0; i < 100; i++) {
      const fresh = new Outbound();
      const sync = createBotLimitsSync(broken, { fetch: fresh }, { state, now: () => now });
      await sync.sync("bot1");
      assert.deepEqual(fresh.windows("bot1", now), { bot1: [now] });
    }
    assert.equal(state.failures, 101);
    assert.equal(errors.mock.callCount(), 1);
    now += BOT_LIMITS_LOG_INTERVAL_MS;
    await createBotLimitsSync(broken, {}, { state, now: () => now }).sync("bot1");
    assert.equal(errors.mock.callCount(), 2);
    assert.equal(JSON.parse(String(errors.mock.calls[1]?.arguments[0])).failures, 102);
  });

  it("keeps a concurrent request's windows when an older sync finishes last", async () => {
    const state = createBotLimitsSyncState();
    const at = Date.now();
    let finish!: (response: Response) => void;
    const old = createBotLimitsSync({
      idFromName: name => ({ toString: () => name }),
      get: () => ({ fetch: () => new Promise<Response>(resolve => { finish = resolve; }) }),
    }, { fetch: new Outbound() }, { state });
    const pending = old.sync("bot1");
    const posted: BotLimitWindows[] = [];
    const currentFetch = new Outbound();
    currentFetch.merge({ bot1: [at] });
    const current = createBotLimitsSync({
      idFromName: name => ({ toString: () => name }),
      get: () => ({ fetch: async (_input, init) => {
        const { windows } = JSON.parse(String(init?.body)) as { windows: BotLimitWindows };
        posted.push(windows);
        return Response.json({ windows });
      } }),
    }, { fetch: currentFetch }, { state });
    await current.sync("bot1");
    finish(Response.json({ windows: {} }));
    await pending;
    await current.sync("bot1", "after");
    assert.deepEqual(posted, [{ fetch: { bot1: [at] } }, { fetch: { bot1: [at] } }]);
  });

  it("publishes actions taken while the before-sync was pending", async () => {
    const limiter = new SendLimiter();
    const posted: BotLimitWindows[] = [];
    let finish!: (response: Response) => void;
    const sync = createBotLimitsSync({
      idFromName: name => ({ toString: () => name }),
      get: () => ({ fetch: async (_input, init) => {
        const { windows } = JSON.parse(String(init?.body)) as { windows: BotLimitWindows };
        posted.push(windows);
        if (posted.length === 1) return new Promise<Response>(resolve => { finish = resolve; });
        return Response.json({ windows });
      } }),
    }, { actions: limiter });
    const pending = sync.sync("bot1");
    limiter.tryTake("bot1");
    finish(Response.json({ windows: {} }));
    await pending;
    await sync.sync("bot1", "after");
    assert.equal(posted.length, 2);
    assert.equal(posted[1]?.actions?.bot1?.length, 1);
  });

  it("does not skip changed limiter keys that have the same count and newest timestamp", async () => {
    let held: Record<string, number[]> = { "bot1:old": [1], "bot1:existing": [2] };
    let calls = 0;
    const sync = createBotLimitsSync({
      idFromName: name => ({ toString: () => name }),
      get: () => ({ fetch: async (_input, init) => {
        calls++;
        return Response.json(JSON.parse(String(init?.body)));
      } }),
    }, { actions: { windows: () => held, merge: () => {} } });
    await sync.sync("bot1");
    held = { "bot1:new": [2], "bot1:existing": [2] };
    await sync.sync("bot1", "after");
    assert.equal(calls, 2, "a newly consumed key must be published even when count:newest is unchanged");
  });

  it("forgets inactive cached bots when their longest possible window expires", async () => {
    const state = createBotLimitsSyncState();
    let now = Date.now();
    const { ns, secret } = namespace();
    const sync = createBotLimitsSync(ns, {}, { state, secret, now: () => now });
    await sync.sync("bot1");
    assert.equal(state.bots.has("bot1"), true);
    now += BOT_LIMITS_KEEP_MS;
    await sync.sync("bot2");
    assert.equal(state.bots.has("bot1"), false);
    assert.equal(state.bots.has("bot2"), true);
  });
});


describe("Dispatcher limits publication", () => {
  const event = (): BotEvent => ({ kind: "schedule", bot: "bot1", name: "tick", guild: null, channel: null, user: null,
    at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() });

  it("returns while publication runs in the request scope and drains it before db.end", async () => {
    const scope = new RequestScope("bot-limits-test");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const phases: string[] = [];
    let ended = false;
    const db = { async end() { ended = true; phases.push("end"); } };
    scope.defer(() => db.end());
    const dispatcher = new Dispatcher({
      db,
      versions: { releasedMetadata: async () => null },
      background: (work: Promise<unknown>, label?: string) => scope.fork(work, label),
      limits: { async sync(_bot: string, phase?: "before" | "after") {
        phases.push(phase!);
        if (phase === "after") {
          await gate;
          assert.equal(ended, false, "publication stays within the request's resources");
          phases.push("published");
        }
      } },
    } as unknown as DispatcherOptions);
    assert.equal((await dispatcher.dispatch(event())).ran, false);
    assert.deepEqual(phases, ["before", "after"]);
    const closing = scope.close();
    await Promise.resolve();
    assert.equal(ended, false);
    release();
    await closing;
    assert.deepEqual(phases, ["before", "after", "published", "end"]);
  });

  it("awaits publication when no background scope is provided, as on Node", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const publishing = new Promise<void>(resolve => { started = resolve; });
    const dispatcher = new Dispatcher({
      db: {},
      versions: { releasedMetadata: async () => null },
      limits: { async sync(_bot: string, phase?: "before" | "after") {
        if (phase === "after") { started(); await gate; }
      } },
    } as unknown as DispatcherOptions);
    let returned = false;
    const response = dispatcher.dispatch(event()).then(result => { returned = true; return result; });
    await publishing;
    await Promise.resolve();
    assert.equal(returned, false);
    release();
    assert.equal((await response).ran, false);
  });
});
