import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Api } from "@/api/contract";
import type { ConfigOption } from "@shared/bot-config";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values) }) };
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
  expect(targetsFor(channel, LISTED, undefined)!.map(target => target.name)).toEqual(["#general", "#announcements"]);
  expect(targetsFor(channels, LISTED, undefined)!.map(target => [target.name, target.detail])).toEqual([["#general", "Text channels"], ["#announcements", "Info · announcement"], ["#Lounge", "voice"]]);
  expect(targetsFor(roles, undefined, [{ id: "915000000000000001", name: "Mods", color: 1 }])).toEqual([{ id: "915000000000000001", name: "@Mods", detail: null, color: 1 }]);
  expect(targetsFor(channel, undefined, undefined)).toBeUndefined();
  const targets = targetsFor(channels, LISTED, undefined)!;
  expect(searchTargets(targets, "#ann").map(target => target.id)).toEqual(["910000000000000004"]);
  expect(searchTargets(targets, "LOUNGE").length).toBe(1);
  expect(searchTargets(targets, "910000000000000001").map(target => target.name)).toEqual(["#general"]);
  expect(searchTargets(targets, "").length).toBe(3);
  expect(chosenLabel("910000000000000001", targets)).toEqual({ name: "#general", state: "listed" });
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
  const defaults = render(await api.botConfig("bot_mochi"));
  expect(defaults).toContain("Channels are chosen per server: choose a server above.");
  expect(defaults).toContain("Roles are chosen per server: choose a server above.");
  expect(defaults).toContain("1h");

  const view = await api.botConfig("bot_mochi", false, COZY);
  const saved = await api.setBotConfig("bot_mochi", { revision: view.revision, baseRevision: view.baseRevision, schemaVersion: view.schemaVersion, values: { watchedChannels: ["910000000000000001", "910000000000000003"], helperRole: "915000000000000001" } }, false, COZY);
  // #memes deleted since: its id stays, shown as unavailable.
  const listed = (await api.serverBotChannels(COZY, "bot_mochi")).filter(entry => entry.id !== "910000000000000003");
  const form = render(saved, client => {
    client.setQueryData(keys.configTargets("bot_mochi", COZY, "channels"), listed);
    client.setQueryData(keys.configTargets("bot_mochi", COZY, "roles"), [{ id: "915000000000000001", name: "<i>Mods</i>", color: 0x3498db }]);
  });
  expect(form).toContain("#general");
  expect(form).toContain("Unavailable (910000000000000003)");
  expect(form).toContain("@&lt;i&gt;Mods&lt;/i&gt;");
  expect(form).not.toContain("<i>Mods</i>");
  expect(form).toContain("Search channels");
  expect(form).toContain("The channel the command ran in");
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
  expect(field(new ApiError(503, "discord_unavailable", "Couldn't reach Discord; try again"))).toContain("Couldn't load the list: Couldn't reach Discord; try again");
});
