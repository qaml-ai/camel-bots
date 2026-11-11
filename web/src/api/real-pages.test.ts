import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PAGE_KIT } from "@shared/pages";

vi.mock("@/lib/bot-journey", () => ({ flushBotJourney: async () => {} }));
vi.mock("@/i18n/preference-save", () => ({ waitForLanguageSave: async () => {} }));
vi.mock("./builder-chat", () => ({ builderChat: () => ({}) }));

const { realApi } = await import("./real");

let calls: Array<{ url: string; method: string; body: unknown }> = [];
beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    const path = url.split("?")[0]!;
    const view = { tree: { v: 1 }, version: 1, config: {} };
    return new Response(JSON.stringify(path.endsWith("/pages") || path.endsWith("/data") ? [] : path.endsWith("/call") ? { ok: true } : view), { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

it("asks for a public bot's pages by its code, live only: the server and the kit in the query, no preview, as or code in a body", async () => {
  const scope = { guild: "900000000000000002", preview: false, code: "k3j9x0qz2m" };
  await realApi.botPages("public:k3j9x0qz2m", scope);
  await realApi.botPage("public:k3j9x0qz2m", "index", scope);
  await realApi.botPageData("public:k3j9x0qz2m", { ...scope, version: 3, fetches: [{ name: "top", args: {} }] });
  await realApi.botPageCall("public:k3j9x0qz2m", { ...scope, as: "member", version: 3, id: "c1", method: "close", args: { id: "t" } });
  expect(calls).toEqual([
    { url: `/api/public-bots/k3j9x0qz2m/pages?guild=900000000000000002&kit=${PAGE_KIT}`, method: "GET", body: undefined },
    { url: `/api/public-bots/k3j9x0qz2m/pages/index?guild=900000000000000002&kit=${PAGE_KIT}`, method: "GET", body: undefined },
    { url: `/api/public-bots/k3j9x0qz2m/pages/data?kit=${PAGE_KIT}`, method: "POST", body: { guild: "900000000000000002", preview: false, version: 3, fetches: [{ name: "top", args: {} }] } },
    { url: `/api/public-bots/k3j9x0qz2m/pages/call?kit=${PAGE_KIT}`, method: "POST", body: { guild: "900000000000000002", preview: false, version: 3, id: "c1", method: "close", args: { id: "t" } } },
  ]);
});

it("asks for its own pages by the bot's id, as before", async () => {
  await realApi.botPages("bot_1", { guild: "900000000000000002", preview: false });
  await realApi.botPage("bot_1", "index", { guild: null, preview: true, as: "admin" });
  await realApi.botPageData("bot_1", { guild: null, preview: true, as: "member", version: 2, fetches: [] });
  expect(calls).toEqual([
    { url: `/api/bots/bot_1/pages?preview=false&guild=900000000000000002&kit=${PAGE_KIT}`, method: "GET", body: undefined },
    { url: `/api/bots/bot_1/pages/index?preview=true&as=admin&kit=${PAGE_KIT}`, method: "GET", body: undefined },
    { url: `/api/bots/bot_1/pages/data?kit=${PAGE_KIT}`, method: "POST", body: { guild: null, preview: true, as: "member", version: 2, fetches: [] } },
  ]);
});

it("asks for the servers someone shares with a public bot", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push({ url, method: "GET", body: undefined });
    return new Response(JSON.stringify({ owner: false, botId: null, servers: [{ id: "900000000000000002", name: "Dice Goblins", iconUrl: null, rights: "member" }] }), { status: 200 });
  });
  expect(await realApi.publicDashboard("k3j9x0qz2m")).toEqual({ owner: false, botId: null, servers: [{ id: "900000000000000002", name: "Dice Goblins", iconUrl: null, rights: "member" }] });
  expect(calls).toEqual([{ url: "/api/public-bots/k3j9x0qz2m/dashboard", method: "GET", body: undefined }]);
});
