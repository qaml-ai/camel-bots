import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Api } from "../contract";

let api: Api;
beforeEach(async () => {
  vi.resetModules();
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
  vi.stubGlobal("window", {
    location: { origin: "http://localhost:5178", search: "?mock=seeded&fast" },
    sessionStorage: storage, localStorage: storage,
  });
  ({ mockApi: api } = await import("./index"));
});
afterEach(() => vi.unstubAllGlobals());

test("config mock keeps no-op revisions and distinguishes explicit defaults from inheritance", async () => {
  const initial = await api.botConfig("bot_mochi");
  const patch = (revision: number, values: Record<string, string | number | boolean | null>, resetAll = false) =>
    api.setBotConfig("bot_mochi", { revision, schemaVersion: initial.schemaVersion, values, resetAll });
  expect((await patch(initial.revision, {}, true)).revision).toBe(initial.revision);

  const explicit = await patch(initial.revision, { greeting: "Hello!" });
  expect(explicit.values.greeting).toBe(initial.values.greeting);
  expect(explicit.revision).toBe(initial.revision + 1);
  expect((await patch(explicit.revision, { greeting: "Hello!" })).revision).toBe(explicit.revision);

  const inherited = await patch(explicit.revision, { greeting: null });
  expect(inherited.values.greeting).toBe(initial.values.greeting);
  expect(inherited.revision).toBe(explicit.revision + 1);
  expect((await patch(inherited.revision, { greeting: null })).revision).toBe(inherited.revision);
  expect((await patch(inherited.revision, {}, true)).revision).toBe(inherited.revision);
});

test("config mock rejects stale revisions and invalid values without changing stored settings", async () => {
  const initial = await api.botConfig("bot_mochi");
  const changed = await api.setBotConfig("bot_mochi", { revision: initial.revision, schemaVersion: initial.schemaVersion, values: { cooldown: 5 } });
  await expect(api.setBotConfig("bot_mochi", { revision: initial.revision, schemaVersion: initial.schemaVersion, values: { cooldown: 6 } }))
    .rejects.toMatchObject({ status: 409, code: "config_conflict" });
  const invalidValues: Array<Record<string, string | number | boolean>> = [{ cooldown: -1 }, { greeting: "x".repeat(8001) }, { missing: true }];
  for (const values of invalidValues) {
    await expect(api.setBotConfig("bot_mochi", { revision: changed.revision, schemaVersion: changed.schemaVersion, values }))
      .rejects.toMatchObject({ status: 400, code: "invalid_request" });
  }
  expect(await api.botConfig("bot_mochi")).toEqual(changed);
});

test("resetting preview data clears preview config and keeps live overrides", async () => {
  const live = await api.botConfig("bot_mochi");
  await api.setBotConfig("bot_mochi", { revision: live.revision, schemaVersion: live.schemaVersion, values: { greeting: "Live greeting" } });
  const preview = await api.botConfig("bot_mochi", true);
  await api.setBotConfig("bot_mochi", { revision: preview.revision, schemaVersion: preview.schemaVersion, values: { greeting: "Preview greeting" } }, true);

  await api.resetPreview("bot_mochi");

  expect(await api.botConfig("bot_mochi", true)).toMatchObject({ revision: 0, values: { greeting: "Hello!" } });
  expect(await api.botConfig("bot_mochi")).toMatchObject({ revision: 1, values: { greeting: "Live greeting" } });
});
