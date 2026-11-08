import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Api } from "../contract";

let api: Api;
async function loadApi(scenario = "seeded") {
  vi.resetModules();
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
  vi.stubGlobal("window", {
    location: { origin: "http://localhost:5178", search: `?mock=${scenario}&fast` },
    sessionStorage: storage, localStorage: storage,
  });
  ({ mockApi: api } = await import("./index"));
}
beforeEach(() => loadApi());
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
  const guild = preview.guilds[0]!.id;
  const previewGuild = await api.botConfig("bot_mochi", true, guild);
  await api.setBotConfig("bot_mochi", { revision: previewGuild.revision, baseRevision: previewGuild.baseRevision, schemaVersion: previewGuild.schemaVersion, values: { greeting: "Preview server greeting" } }, true, guild);

  await api.resetPreview("bot_mochi");

  await expect(api.setBotConfig("bot_mochi", { revision: 0, schemaVersion: preview.schemaVersion, values: { greeting: "Stale edit" } }, true))
    .rejects.toMatchObject({ status: 409, code: "config_conflict" });
  expect(await api.botConfig("bot_mochi", true)).toMatchObject({ revision: 0, values: { greeting: "Hello!" } });
  expect(await api.botConfig("bot_mochi", true, guild)).toMatchObject({ revision: 0, values: { greeting: "Hello!" }, overrides: {} });
  expect(await api.botConfig("bot_mochi")).toMatchObject({ revision: 1, values: { greeting: "Live greeting" } });
});

test("server overrides inherit bot defaults, keep explicit equal values and stay isolated", async () => {
  await loadApi("looks");
  const initial = await api.botConfig("bot_mochi");
  expect(initial.guilds.map(guild => guild.name)).toEqual(["Book Club", "Cozy Corner", "Dice Goblins"]);
  const first = initial.guilds[0]!.id, second = initial.guilds[1]!.id;
  let base = await api.setBotConfig("bot_mochi", { revision: initial.revision, schemaVersion: initial.schemaVersion, values: { greeting: "Everyone", ownerNote: "Shared note" } });
  const inherited = await api.botConfig("bot_mochi", false, first);
  expect(inherited).toMatchObject({ guild: first, baseRevision: base.revision, values: { greeting: "Everyone" }, sources: { greeting: "bot" }, overrides: {} });
  expect(inherited.schema).not.toHaveProperty("ownerNote");
  expect(inherited.values).not.toHaveProperty("ownerNote");
  const patch = { revision: inherited.revision, baseRevision: inherited.baseRevision, schemaVersion: inherited.schemaVersion, values: { greeting: "Everyone" } };
  const explicit = await api.setBotConfig("bot_mochi", patch, false, first);
  expect(explicit).toMatchObject({ revision: inherited.revision + 1, overrides: { greeting: "Everyone" }, sources: { greeting: "guild" } });
  expect((await api.setBotConfig("bot_mochi", { ...patch, revision: explicit.revision }, false, first)).revision).toBe(explicit.revision);

  base = await api.setBotConfig("bot_mochi", { revision: base.revision, schemaVersion: base.schemaVersion, values: { greeting: "New default" } });
  await expect(api.setBotConfig("bot_mochi", { ...patch, revision: explicit.revision, values: { greeting: null } }, false, first)).rejects.toMatchObject({ status: 409, code: "config_conflict" });
  expect(await api.botConfig("bot_mochi", false, first)).toMatchObject({ values: { greeting: "Everyone" }, inheritedValues: { greeting: "New default" } });
  expect(await api.botConfig("bot_mochi", false, second)).toMatchObject({ values: { greeting: "New default" }, overrides: {} });
  const reset = await api.setBotConfig("bot_mochi", { revision: explicit.revision, baseRevision: base.revision, schemaVersion: explicit.schemaVersion, values: { greeting: null } }, false, first);
  expect(reset).toMatchObject({ values: { greeting: "New default" }, sources: { greeting: "bot" }, overrides: {} });
  expect((await api.setBotConfig("bot_mochi", { revision: reset.revision, baseRevision: base.revision, schemaVersion: reset.schemaVersion, values: {}, resetAll: true }, false, first)).revision).toBe(reset.revision);
  // A read without a guild is also the defaults a DM event uses.
  expect(await api.botConfig("bot_mochi")).toMatchObject({ guild: null, values: { greeting: "New default", ownerNote: "Shared note" } });
  await expect(api.setBotConfig("bot_mochi", { revision: reset.revision, baseRevision: base.revision, schemaVersion: reset.schemaVersion, values: { ownerNote: "Not a guild field" } }, false, first)).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  await expect(api.botConfig("bot_mochi", false, "999000000000000001")).rejects.toMatchObject({ status: 404 });
  await expect(api.botConfig("bot_mochi", false, "not-a-guild")).rejects.toMatchObject({ status: 400 });
  // The bot owner's access is independent of the normal server-management list.
  expect((await api.guilds()).some(guild => guild.name === "Book Club")).toBe(false);
  expect(await api.botConfig("bot_mochi", false, initial.guilds[0]!.id)).toMatchObject({ values: { greeting: "New default" } });
});

test("preview server choices follow the actual copied or made-up server", async () => {
  expect((await api.botConfig("bot_mochi", true)).guilds).toEqual([{ id: "900000000000000002", name: "Dice Goblins" }]);
  await api.setPreviewServer("bot_mochi", null);
  const preview = await api.botConfig("bot_mochi", true);
  expect(preview.guilds).toEqual([{ id: "100000000000000000", name: "Test server" }]);
  await expect(api.botConfig("bot_mochi", true, "900000000000000002")).rejects.toMatchObject({ status: 404 });
});
