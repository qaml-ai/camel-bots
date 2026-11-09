import { test } from "node:test";
import assert from "node:assert/strict";
import { Dispatcher, BACKLOG_CAP, type Dispatched } from "../src/app/dispatcher.ts";
import { StorageTurns } from "../src/app/storage-turns.ts";
import { TurnExpired } from "../src/storage/bot-database.ts";
import type { BotEvent } from "../src/types.ts";
import type { Place } from "../src/app/bot-order.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("legacy events prepare before their arrival-order predecessor reaches the database queue", async () => {
  const dispatcher = new Dispatcher({ versions: { releasedMetadata: async () => ({ version: 1 }) }, store: { open: async () => ({ backlog: 0, waitingIn: () => 0 }) }, feeds: {} } as never);
  const harness = dispatcher as unknown as {
    runHere(event: BotEvent, place?: Place): Promise<Dispatched>;
    runVersion(event: BotEvent, place?: Place): Promise<Dispatched>;
    storageTurns: Map<string, StorageTurns>;
  };
  const called = deferred(), predecessor = deferred();
  harness.runVersion = async (_event, place) => {
    called.resolve();
    if (place) await place.ready;
    place?.go();
    return { ran: false, reason: "test" };
  };
  const run = harness.runHere({ kind: "message", bot: "legacy" } as BotEvent, { ready: predecessor.promise, go() {} });
  await called.promise;
  assert.equal(harness.storageTurns.size, 0, "legacy preparation uses no coordinator");
  predecessor.resolve();
  await run;
});

test("server queues count all databases and retain database priority and barrier rules", async () => {
  const queue = new StorageTurns();
  const active = await queue.enter("background");
  const order: string[] = [];
  const pending = (lane: "background" | "interactive" | "barrier", name: string) => queue.enter(lane).then(release => { order.push(name); release(); });
  const a = pending("background", "background");
  const b = pending("interactive", "interactive");
  const c = pending("barrier", "barrier");
  const d = pending("interactive", "after-barrier");
  assert.equal(queue.queued, 5);
  assert.equal(queue.backlog, 4);
  assert.equal(queue.waitingIn("interactive"), 2);
  active();
  await Promise.all([a, b, c, d]);
  assert.deepEqual(order, ["interactive", "background", "barrier", "after-barrier"]);
  assert.equal(queue.queued, 0);
});

test("a queued server page expires while its bot remains busy", async () => {
  const queue = new StorageTurns();
  const active = await queue.enter("background");
  await assert.rejects(queue.enter("interactive", Date.now() + 20), TurnExpired);
  assert.equal(queue.queued, 1, "only the active event remains");
  assert.equal(queue.waitingIn("interactive"), 0);
  active();
  assert.equal(queue.queued, 0);
});

test("server backlog shedding uses the bot queue across guilds and does not load the script", async () => {
  const dispatcher = new Dispatcher({
    versions: { releasedMetadata: async () => ({ version: 1, storage: "server" }), shared: async () => { throw new Error("shed events must not load scripts"); } },
    store: { open: async () => ({ backlog: 0, waitingIn: () => 0 }) },
    db: { query: async () => ({ rows: [] }) }, feeds: {},
  } as never);
  const harness = dispatcher as unknown as {
    runHere(event: BotEvent): Promise<Dispatched>;
    storageQueue(bot: string): StorageTurns;
  };
  const queue = harness.storageQueue("server");
  const active = await queue.enter("background");
  const waiting = Array.from({ length: BACKLOG_CAP + 1 }, () => queue.enter("background").then(release => release()));
  const result = await harness.runHere({ kind: "message", bot: "server", guild: "other-guild", message: { mentionsBot: false } } as BotEvent);
  assert.deepEqual(result, { ran: false, reason: "bot_overloaded", recorded: true });
  active();
  await Promise.all(waiting);
});
