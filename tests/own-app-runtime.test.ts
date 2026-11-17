import { test } from "node:test";
import assert from "node:assert/strict";
import { Dispatcher, type DispatcherOptions } from "../src/app/dispatcher.ts";
import { EventClock } from "../src/runtime/index.ts";

const event = { kind: "command", bot: "new", guild: "guild", channel: "channel", user: { id: "owner", name: "Owner" }, at: 1, name: "hello", options: {}, interaction: { id: "interaction", token: "test" } } as const;

test("a required bot without an app cannot dispatch even if a concurrent resume cleared paused", async () => {
  const dispatcher = new Dispatcher({
    db: { query: async () => ({ rows: [{ paused: false, own_app_missing: true }] }) },
    versions: { releasedMetadata: async () => ({ manifest: {}, version: 1 }) },
  } as unknown as DispatcherOptions);
  assert.deepEqual(await dispatcher.dispatch(event), { ran: false, reason: "the bot needs its own Discord app" });
});

test("an in-flight event cannot select shared credentials after its required app is removed", async () => {
  const dispatcher = new Dispatcher({
    db: { query: async () => ({ rows: [{ own_app_required: true }] }) },
    discord: { directory: { bot: async () => ({ id: "new", name: "New" }) } },
  } as unknown as DispatcherOptions);
  // Exercise the last credential-selection boundary, after dispatch's earlier checks have already passed.
  const host = dispatcher as unknown as { discordHost: (event: unknown, manifest: unknown, logs: unknown[], clock: EventClock) => Promise<unknown> };
  await assert.rejects(host.discordHost(event, {}, [], new EventClock({ wallMs: 1_000 })), { code: "own_app_required" });
});
