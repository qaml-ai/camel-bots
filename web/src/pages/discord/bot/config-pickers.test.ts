import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Api } from "@/api/contract";
import type { ConfigOption } from "@shared/bot-config";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values), number: (value: number) => new Intl.NumberFormat("en").format(value) }) };
});
import { keys } from "@/api/queries";
import { chosenLabel, editOf, pastedId, searchTargets, targetsFor, valueOf } from "./config-pickers";
import { ConfigForm } from "./config";
import { PickerField } from "./config-picker-fields";
import { ApiError } from "@/api/types";

let api: Api;
async function loadApi(search = "?mock=looks&fast") {
  vi.resetModules();
  const stored = new Map<string, string>();
  const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } };
  vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search }, sessionStorage: storage, localStorage: storage });
  ({ mockApi: api } = await import("@/api/mock/index"));
}
beforeEach(() => loadApi());
afterEach(() => vi.unstubAllGlobals());

const COZY = "900000000000000001";
const channel: ConfigOption = { type: "channel", label: "Log", default: "", channelTypes: ["text", "announcement"] };
const channels: ConfigOption = { type: "channels", label: "Watched", default: [] };
const roles: ConfigOption = { type: "roles", label: "Ping", default: [] };
const LISTED = [
  { id: "910000000000000001", name: "general", kind: "text" as const, category: "Text channels" },
  { id: "910000000000000004", name: "announcements", kind: "announcement" as const, category: "Info" },
  { id: "910000000000000011", name: "Lounge", kind: "voice" as const, category: null },
];

test("picker choices follow the setting's channel kinds, search by name or id, and name chosen ids or say they're gone", () => {
  // As Discord lists them: the name alone (the kind is drawn as a mark), the category at the end.
  expect(targetsFor(channel, LISTED, undefined)!.map(target => target.name)).toEqual(["general", "announcements"]);
  expect(targetsFor(channels, LISTED, undefined)!.map(target => [target.name, target.detail, target.kind])).toEqual([["general", "Text channels", "text"], ["announcements", "Info", "announcement"], ["Lounge", null, "voice"]]);
  expect(targetsFor(roles, undefined, [{ id: "915000000000000001", name: "Mods", color: 1 }])).toEqual([{ id: "915000000000000001", name: "@Mods", detail: null, color: 1 }]);
  expect(targetsFor(channel, undefined, undefined)).toBeUndefined();
  const targets = targetsFor(channels, LISTED, undefined)!;
  expect(searchTargets(targets, "#ann").map(target => target.id)).toEqual(["910000000000000004"]);
  expect(searchTargets(targets, "LOUNGE").length).toBe(1);
  expect(searchTargets(targets, "910000000000000001").map(target => target.name)).toEqual(["general"]);
  expect(searchTargets(targets, "").length).toBe(3);
  expect(chosenLabel("910000000000000001", targets)).toEqual({ name: "general", state: "listed" });
  expect(chosenLabel("910000000000000099", targets)).toEqual({ name: "910000000000000099", state: "unavailable" });
  expect(chosenLabel("910000000000000099", undefined)).toEqual({ name: "910000000000000099", state: "unlisted" });
  expect(["<#910000000000000001>", "<@&915000000000000001>", " 910000000000000001 ", "#general", "123"].map(pastedId))
    .toEqual(["910000000000000001", "915000000000000001", "910000000000000001", null, null]);
});

test("durations and zones are edited as people type them and saved as ms and IANA names", () => {
  const duration: ConfigOption = { type: "duration", label: "Every", default: 600_000 };
  const zone: ConfigOption = { type: "timezone", label: "Zone", default: "UTC" };
  expect(editOf(duration, 9_000_000)).toBe("2h 30m");
  expect(valueOf(duration, "1d")).toBe(86_400_000);
  expect(valueOf(duration, "soon")).toBeNaN();
  expect(valueOf(zone, "europe/paris")).toBe("Europe/Paris");
  expect(valueOf(zone, "Tokyo")).toBe("Asia/Tokyo");
  const ids = ["910000000000000001"];
  const edit = editOf(channels, ids);
  expect(edit).toEqual(ids);
  expect(edit).not.toBe(ids);
});

test("mock: listing for a server, refused outside it, and save-time checks of new ids", async () => {
  expect((await api.serverBotChannels(COZY, "bot_mochi")).map(entry => entry.kind)).toContain("forum");
  expect((await api.serverBotRoles(COZY, "bot_mochi")).map(role => role.name)).toEqual(["Mods", "Regulars", "Members"]);
  const view = await api.botConfig("bot_mochi", false, COZY);
  const save = (values: Record<string, string | string[] | null>, at = view) => api.setBotConfig("bot_mochi", { revision: at.revision, baseRevision: at.baseRevision, schemaVersion: at.schemaVersion, values }, false, COZY);
  await expect(save({ announceChannel: "910000000000000012" })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/forum channel/) });
  await expect(save({ helperRole: "925000000000000001" })).rejects.toMatchObject({ status: 400 });
  await expect(api.setBotConfig("bot_mochi", { revision: 0, schemaVersion: view.schemaVersion, values: { watchedChannels: ["910000000000000001"] } })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/per server/) });
  const saved = await save({ announceChannel: "910000000000000004", watchedChannels: ["910000000000000001", "910000000000000011"], pingRoles: [] });
  expect(saved.values).toMatchObject({ announceChannel: "910000000000000004", watchedChannels: ["910000000000000001", "910000000000000011"], pingRoles: [] });
  expect(saved.sources.pingRoles).toBe("guild");
  await loadApi("?mock=looks&fast&mockPickers=outside");
  await expect(api.serverBotChannels(COZY, "bot_mochi")).rejects.toMatchObject({ status: 403, code: "not_in_server" });
});

test("the form: pickers per server with names and unavailable ids, a paste box without a list, and none at the bot defaults", async () => {
  const render = (view: Awaited<ReturnType<Api["botConfig"]>>, fill: (client: QueryClient) => void = () => {}) => {
    const client = new QueryClient();
    fill(client);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(ConfigForm, { bot: "bot_mochi", preview: false, data: view, onStateChange: () => {} }))).replaceAll("&#x27;", "'");
  };
  // At the bot defaults the channel and role rows are left out (each server chooses), and one line says so.
  const defaults = render(await api.botConfig("bot_mochi"));
  expect(defaults).toContain("Channel and role settings are set per server.");
  // The way to the server picker is its section's (ConfigRow's), not the form's alone.
  expect(defaults).not.toContain("Choose a server");
  expect(defaults).not.toContain("Announcement channel");
  expect(defaults).toContain("1h");
  // Nothing changed yet: no unsaved changes bar, and no Save of its own (the bar has it).
  expect(defaults).not.toContain("dash-save");
  expect(defaults).not.toMatch(/>Save[^<]*</);

  const view = await api.botConfig("bot_mochi", false, COZY);
  const saved = await api.setBotConfig("bot_mochi", { revision: view.revision, baseRevision: view.baseRevision, schemaVersion: view.schemaVersion, values: { watchedChannels: ["910000000000000001", "910000000000000003"], helperRole: "915000000000000001" } }, false, COZY);
  // #memes deleted since: its id stays, shown as unavailable.
  const listed = (await api.serverBotChannels(COZY, "bot_mochi")).filter(entry => entry.id !== "910000000000000003");
  const form = render(saved, client => {
    client.setQueryData(keys.configTargets("bot_mochi", COZY, "channels"), listed);
    client.setQueryData(keys.configTargets("bot_mochi", COZY, "roles"), [{ id: "915000000000000001", name: "<i>Mods</i>", color: 0x3498db }]);
  });
  // A chip: the channel's kind as its mark, then its name (no typed "#").
  expect(form).toMatch(/<li class="dc-chip"><svg[^>]*lucide-hash[^>]*>.*?<\/svg><span class="dc-chip-name">general<\/span>/);
  expect(form).toContain("Unavailable (910000000000000003)");
  // In a server, no "Change for this server" box: every field is live, and one with this server's own value says so
  // under it, with "Use bot default" to put the bot's back.
  expect(form).not.toContain("Change for this server");
  expect(form).not.toMatch(/<(input|textarea|button)[^>]* disabled=""/);
  expect(form).toMatch(/<span>Changed for this server<\/span><span aria-hidden="true">·<\/span><button type="button"[^>]*aria-label="Use bot default for Watched channels">Use bot default<\/button>/);
  expect(form).toContain('aria-label="Use bot default for Helper role"');
  // A field that follows the bot's default shows it, with nothing more.
  expect(form).not.toContain('aria-label="Use bot default for Greeting"');
  expect(form).toContain("@&lt;i&gt;Mods&lt;/i&gt;");
  expect(form).not.toContain("<i>Mods</i>");
  // Closed drop-downs typed into: one shows its pick (its "nothing" words are a pick too), several their chips.
  expect(form).toMatch(/role="combobox"[^>]*value="The channel the command ran in"/);
  expect(form).toContain('aria-label="Chosen for Watched channels"');
  expect(form).toContain('placeholder="Pick roles"');
  expect(form).not.toContain('type="search"');
  expect(form).toContain("Up to 3.");

  // No list (the owner isn't in that server): what is chosen, by id, and a box to paste one.
  const field = (error: unknown) => renderToStaticMarkup(createElement(PickerField, {
    option: channels, id: "f", describedBy: "d", value: ["910000000000000001"], guild: COZY, disabled: false, onChange: () => {},
    targets: { targets: undefined, loading: false, error },
  })).replaceAll("&#x27;", "'");
  const outside = field(new ApiError(403, "not_in_server", "Join that server"));
  expect(outside).toContain("Join this server in Discord to browse its channels and roles.");
  expect(outside).toContain("910000000000000001");
  expect(outside).toContain("Channel id");
  expect(field(new ApiError(503, "discord_unavailable", "Couldn't reach Discord; try again"))).toContain("Couldn't load the list: Discord didn't answer.");
});

test("Configuration is one row on the tab; its window shows \"Values for\" only while the draft has changes, and never for a bot with nothing live", async () => {
  const { ConfigRow, ConfigSettings } = await import("./config");
  const withSettings = await api.botConfig("bot_mochi");
  const count = Object.keys(withSettings.schema).length;
  const without = { ...withSettings, schema: {}, values: {}, overrides: {}, inheritedValues: {}, sources: {}, resetKeys: [] };
  const markup = (element: ReturnType<typeof createElement>, live?: typeof withSettings, draft?: typeof withSettings) => {
    const client = new QueryClient();
    if (live) client.setQueryData(keys.config("bot_mochi", false), live);
    if (draft) client.setQueryData(keys.config("bot_mochi", true), draft);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element)).replaceAll("&#x27;", "'");
  };
  const botOf = (draftChanged: boolean, releasedVersion: number | null) => ({ id: "bot_mochi", draftChanged, releasedVersion }) as Parameters<typeof ConfigRow>[0]["bot"];
  const row = (draftChanged: boolean, live?: typeof withSettings, draft?: typeof withSettings, releasedVersion: number | null = 1) =>
    markup(createElement(ConfigRow, { bot: botOf(draftChanged, releasedVersion) }), live, draft);
  const window = (draftChanged: boolean, live: typeof withSettings | undefined, draft?: typeof withSettings, releasedVersion: number | null = 1, startOnDraft = false) =>
    markup(createElement(ConfigSettings, { bot: botOf(draftChanged, releasedVersion), startOnDraft, onFocusLost: () => {} }), live, draft);

  // On the tab, no settings live and a draft like it: the row says so, and opens nothing.
  const none = row(false, without);
  expect(none).toContain("No settings yet. Ask camel-builder to add some");
  expect(none).not.toContain("<button");
  // The live bot's settings are read first.
  expect(row(false)).toContain("Loading settings…");
  // Settings: the whole row is one button that opens the window, named Configuration, with a count.
  const one = row(false, withSettings);
  expect(one).toMatch(new RegExp(`<button [^>]*type="button" aria-haspopup="dialog"[^>]*>.*>Configuration</b><span[^>]*>${count} settings</span>`));
  expect(one).not.toContain("changed");
  expect(row(false, { ...withSettings, overrides: { greeting: "Hi", tone: "formal" } })).toContain(`${count} settings <span aria-hidden="true">· </span>2 changed`);
  // Nothing live, and a draft with changes (or a bot never published): its settings are only for testing, and the row
  // opens the window without reading the draft (a draft that doesn't build says so in the window, not on the tab).
  for (const testing of [row(true, without), row(true, without, withSettings), row(true, undefined, undefined, null), row(true, undefined, withSettings, null)]) {
    expect(testing).toMatch(/<button [^>]*type="button" aria-haspopup="dialog"[^>]*>.*>Configuration<\/b><span[^>]*>For testing only<\/span>/);
    expect(testing).not.toContain(`${count} settings`);
    expect(testing).not.toContain("No settings yet");
  }
  // No form on the tab: that is the window's.
  expect(one).not.toContain("<form");

  // The window, the draft the same as the live bot: the Server picker, no "Values for", the live values.
  const live = window(false, withSettings);
  expect(live).not.toContain(">Values for</label>");
  expect(live).toMatch(/<label for="config-server-bot_mochi" class="text-sm font-medium text-dc-strong">Server<\/label><button[^>]*id="config-server-bot_mochi"/);
  expect(live).toContain("Used in DMs and in servers, unless a server changes it. Saved changes apply right away.");
  // Channel and role settings: the way to the server picker.
  expect(live).toMatch(/Channel and role settings are set per server\.<\/p><button type="button"[^>]*>Choose a server<\/button>/);
  // Nothing is changed yet: no Reset of any kind, no bar, no line saying where a value came from.
  expect(live).not.toMatch(/Reset|Built-in default|Inherited|dash-save/);
  expect(live).toContain('role="switch" class="dash-switch');
  expect(live).not.toMatch(/<select(?! aria-hidden="true" tabindex="-1")|<datalist|type="checkbox" class="justify-self-start"/);
  // Changes not yet live: "Values for", after the server picker.
  expect(window(true, withSettings)).toMatch(/>Server<\/label>.*<label for="config-mode-bot_mochi" class="text-sm font-medium text-dc-strong">Values for<\/label><button[^>]*id="config-mode-bot_mochi"/);
  // The live bot with none, its draft with some: nothing live to choose, so no "Values for". The window edits the
  // draft's settings, as for a bot never published, however it was opened.
  for (const startOnDraft of [true, false]) {
    const drafted = window(true, without, withSettings, 1, startOnDraft);
    expect(drafted).not.toContain(">Values for</label>");
    expect(drafted).toContain(">Server</label>");
    expect(drafted).toContain("These are only for testing. When you publish, you can choose which ones to use live.");
    // Its values are test values: the bot-wide choice says so.
    expect(drafted).toContain("<span>Test defaults</span>");
    expect(drafted).not.toContain("Bot defaults");
    expect(drafted).toContain("<form");
    expect(drafted).not.toContain("See them in Preview");
  }
  // Never published: its draft's settings, no "Values for", and the line says they are only for testing: publishing
  // never copies them to the live bot.
  const unpublished = window(true, undefined, withSettings, null, true);
  expect(unpublished).not.toContain(">Values for</label>");
  expect(unpublished).toContain(">Server</label>");
  expect(unpublished).toContain("These are only for testing. When you publish, you can choose which ones to use live.");
  expect(unpublished).toContain("<span>Test defaults</span>");
  // The live bot's values: its bot-wide choice is the bot's defaults, and nothing reads the test settings' offer yet.
  expect(live).toContain("<span>Bot defaults</span>");
  expect(live).not.toContain("Test defaults");
  expect(live).not.toContain("from testing");
  expect(unpublished).not.toMatch(/go live|goes live/);
  // A draft with none: the window says so.
  expect(window(true, undefined, without, null, true)).toContain("No settings yet. Ask camel-builder to add some");
});
