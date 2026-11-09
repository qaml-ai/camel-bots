import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { Dispatcher, type Dispatched } from "../src/app/dispatcher.ts";
import type { BotEvent, BotVersion } from "../src/types.ts";
import type { VersionMetadata } from "../src/app/versions.ts";
import type { Place } from "../src/app/bot-order.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("storage mode changes drain legacy turns and keep following events in the same bot queue", async () => {
  let version = { bot: "bot", version: 1, manifest: { storage: "bot" } } as BotVersion;
  const versions = new Map([[version.version, version]]);
  const dispatcher = new Dispatcher({ versions: {
    releasedMetadata: async () => ({ version: version.version, storage: version.manifest.storage }),
    shared: async (_bot: string, number: number) => versions.get(number),
  }, store: { open: async () => ({ backlog: 0, waitingIn: () => 0 }) }, feeds: {} } as never);
  const harness = dispatcher as unknown as {
    runHere(event: BotEvent, place?: Place): Promise<Dispatched>;
    runUncapped(event: BotEvent, place: Place | undefined, pinned: VersionMetadata): Promise<Dispatched>;
  };
  const events = [1, 2, 3].map(at => ({ kind: "message", bot: "bot", at } as BotEvent));
  const started: Array<[number, number]> = [];
  const old = deferred(), oldEntered = deferred(), server = deferred(), serverEntered = deferred();
  harness.runUncapped = async (event, place, pinned) => {
    if (place) await place.ready;
    place?.go();
    started.push([event.at, pinned.version]);
    if (event.at === 1) { oldEntered.resolve(); await old.promise; }
    if (event.at === 2) { serverEntered.resolve(); await server.promise; }
    return { ran: false, reason: "test" };
  };
  const legacy = harness.runHere(events[0], dispatcher.order.take("bot"));
  await oldEntered.promise;
  version = { ...version, version: 2, manifest: { storage: "server" } };
  versions.set(version.version, version);
  const scoped = harness.runHere(events[1], dispatcher.order.take("bot"));
  await setImmediate();
  assert.deepEqual(started, [[1, 1]], "server storage waits for the old database's active event");
  version = { ...version, version: 3, manifest: { storage: "bot" } };
  versions.set(version.version, version);
  const reverted = harness.runHere(events[2], dispatcher.order.take("bot"));
  await setImmediate();
  assert.deepEqual(started, [[1, 1]], "switching back cannot bypass the queued server event");
  old.resolve();
  await serverEntered.promise;
  assert.deepEqual(started, [[1, 1], [2, 2]], "the server event keeps its selected version");
  server.resolve();
  await Promise.all([legacy, scoped, reverted]);
  assert.deepEqual(started, [[1, 1], [2, 2], [3, 3]]);
});
