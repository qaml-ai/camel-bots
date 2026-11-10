import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Api } from "@/api/contract";
import type { BotConfigView, Guild, ServerBots } from "@/api/types";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
// English, without the provider: its messages filled in as the app's are.
vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values) }) };
});
import { keys } from "@/api/queries";
import { BotServerSettings, ServerBotList, ServersSection } from "./servers-section";

let api: Api;
async function loadApi(scenario = "seeded") {
  vi.resetModules();
  const stored = new Map<string, string>();
  const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } };
  vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search: `?mock=${scenario}&fast` }, sessionStorage: storage, localStorage: storage });
  ({ mockApi: api } = await import("@/api/mock/index"));
}
beforeEach(() => loadApi("looks"));
afterEach(() => vi.unstubAllGlobals());

const DICE = { id: "900000000000000002", name: "Dice Goblins" };
const PIXEL = { id: "900000000000000004", name: "Pixel Pals" };

test("mock: a managed server lists every bot there, with why the person may change it, and only server fields", async () => {
  const listed = await api.serverBots(DICE.id);
  expect(listed.guild).toEqual(DICE);
  expect(listed.bots).toContainEqual(expect.objectContaining({ id: "bot_mochi", rights: "owner", hasPage: true }));
  expect(listed.bots).toContainEqual(expect.objectContaining({ name: "goblin-gm", rights: "manager", hasPage: true }));
  const view = await api.serverBotSettings(DICE.id, "bot_mochi");
  expect(view.guild).toBe(DICE.id);
  expect(view.guilds).toEqual([{ id: DICE.id, name: DICE.name }]);
  expect(Object.keys(view.schema)).not.toContain("ownerNote");
  const saved = await api.setServerBotSettings(DICE.id, "bot_mochi", { revision: view.revision, baseRevision: view.baseRevision, schemaVersion: view.schemaVersion, values: { greeting: "Hi goblins" } });
  expect(saved).toMatchObject({ values: { greeting: "Hi goblins" }, sources: { greeting: "guild" }, guilds: [{ id: DICE.id, name: DICE.name }] });
  expect((await api.botConfig("bot_mochi")).values.greeting).toBe("Hello!");
});

test("mock: a bot-only field, a server the person doesn't manage, and a bot not in the server are refused", async () => {
  const view = await api.serverBotSettings(DICE.id, "bot_mochi");
  await expect(api.setServerBotSettings(DICE.id, "bot_mochi", { revision: view.revision, baseRevision: view.baseRevision, schemaVersion: view.schemaVersion, values: { ownerNote: "x" } }))
    .rejects.toMatchObject({ status: 400 });
  await expect(api.serverBots(PIXEL.id)).rejects.toMatchObject({ status: 403, code: "not_a_manager" });
  await expect(api.serverBotSettings(PIXEL.id, "bot_mochi")).rejects.toMatchObject({ status: 404 });
});

const render = (element: ReactElement, fill: (client: QueryClient) => void) => {
  const client = new QueryClient();
  fill(client);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element)).replaceAll("&#x27;", "'");
};

test("the view lists the servers they manage, the bots in one, and opens a bot's server form", async () => {
  const guilds = await api.guilds();
  const servers = render(createElement(ServersSection), client => client.setQueryData(keys.guilds, guilds));
  expect(servers).toContain("Servers you manage");
  for (const guild of guilds) expect(servers).toContain(guild.name);

  const bots: ServerBots = await api.serverBots(DICE.id);
  const list = render(createElement(ServerBotList, { guild: DICE as Pick<Guild, "id" | "name">, onBack: () => {}, onOpen: () => {} }), client => client.setQueryData(keys.serverBots(DICE.id), bots));
  expect(list).toContain("Bots in Dice Goblins");
  expect(list).toContain("mochi");
  expect(list).toContain("Your bot");
  expect(list).toContain("goblin-gm");
  expect(list).not.toMatch(/<button[^>]* disabled(?:=|>)/);

  const settings: BotConfigView = await api.serverBotSettings(DICE.id, "bot_mochi");
  const mochi = bots.bots.find(bot => bot.id === "bot_mochi")!;
  const form = render(createElement(BotServerSettings, { guild: DICE, bot: mochi, onBack: () => {} }), client => {
    client.setQueryData(keys.serverSettings(DICE.id, "bot_mochi"), settings);
    client.setQueryData(keys.pages("bot_mochi", DICE.id, false), [{ id: "index", title: "Settings" }]);
    client.setQueryData(keys.page("bot_mochi", "index", DICE.id, false), { tree: { v: 1, id: "index", title: { lit: "Settings" }, access: "guildAdmin", refresh: "off", data: [], methods: [], configKeys: [], sourceHash: "test", root: { t: "Page", c: [{ t: "Settings" }] } }, version: 1, config: {} });
  });
  expect(form).toContain("mochi in Dice Goblins");
  expect(form).toContain("Greeting");
  // The dashboard's own rows: a row is this server's, and editing it is what changes it here. The old form's
  // "Override … for this server" switch went with that form.
  expect(form).toContain(`for="config-live-${DICE.id}-greeting"`);
  expect(form).not.toContain("Owner note");
  expect(form).not.toContain("Preview");
});


test("a manager opens member pages, gets manager methods, and cannot change server context", async () => {
  const scope = { guild: DICE.id, preview: false };
  const pages = await api.botPages("b00000000000000aa", scope);
  expect(pages.map(page => page.id)).toEqual(["index", "tickets"]);
  const page = await api.botPage("b00000000000000aa", "index", scope);
  expect(page.tree.methods).toContain("resetWeek");
  expect(page.tree.data).toHaveLength(2);
  await expect(api.botPages("b00000000000000aa", { ...scope, guild: PIXEL.id })).rejects.toMatchObject({ status: 404 });
  await expect(api.botPages("b00000000000000aa", { ...scope, preview: true })).rejects.toMatchObject({ status: 404 });
});

test("someone without server management cannot open even the member page from settings", async () => {
  await loadApi("looks&mockPageViewer=member");
  await expect(api.botPage("b00000000000000aa", "index", { guild: DICE.id, preview: false })).rejects.toMatchObject({ status: 403 });
  expect((await api.serverBots(DICE.id)).bots.some(bot => bot.id === "b00000000000000aa")).toBe(false);
});

test("a bot without ui has the generated Settings tree", async () => {
  const scope = { guild: DICE.id, preview: false };
  const bots = await api.serverBots("900000000000000001");
  const plain = bots.bots.find(bot => bot.id !== "bot_mochi" && bot.rights === "owner");
  expect(plain).toBeDefined();
  const page = await api.botPage(plain!.id, "index", { ...scope, guild: "900000000000000001" });
  expect(page.tree.root.c).toEqual([{ t: "Settings" }]);
  expect(page.tree.access).toBe("guildAdmin");
});
