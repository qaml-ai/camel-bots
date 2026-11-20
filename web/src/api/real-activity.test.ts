import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PAGE_KIT } from "@shared/pages";
import { avatarUrl, imageUrl } from "@/pages/discord/bot/page/format";
import { firstPage } from "@/activity/pages";
import { configureApi } from "./runtime";

vi.mock("@/lib/bot-journey", () => ({ flushBotJourney: async () => {} }));
vi.mock("@/i18n/preference-save", () => ({ waitForLanguageSave: async () => {} }));
vi.mock("./builder-chat", () => ({ builderChat: () => ({}) }));

const { realApi } = await import("./real");

type Call = { url: string; method: string; body: unknown; headers: Record<string, string>; credentials: RequestCredentials | undefined };
let calls: Call[] = [];
let status = 200;
beforeEach(() => {
  calls = [];
  status = 200;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined, headers: { ...(init.headers as Record<string, string>) }, credentials: init.credentials });
    const path = url.split("?")[0]!;
    if (status !== 200) return new Response(JSON.stringify({ error: { code: "session_gone", message: "Open it again" } }), { status });
    return new Response(JSON.stringify(path.endsWith("/pages") || path.endsWith("/data") ? [] : path.endsWith("/call") ? { ok: true } : { tree: { v: 1 }, version: 1, config: {} }), { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  configureApi({ base: "", bearer: null, imageKey: null, onUnauthorized: null });
});

it("asks for the Activity's pages by its session: under its base, with its bearer and no cookie, the server and the kit in the query", async () => {
  configureApi({ base: "/activity", bearer: "s3cr3t" });
  const scope = { guild: "900000000000000002", preview: false, activity: true as const };
  await realApi.botPages("activity:bot_1", scope);
  await realApi.botPage("activity:bot_1", "index", scope);
  await realApi.botPageData("activity:bot_1", { ...scope, version: 3, fetches: [{ name: "top", args: {} }] });
  await realApi.botPageCall("activity:bot_1", { ...scope, version: 3, id: "c1", method: "close", args: { id: "t" } });
  // A manager's Settings block: the same route as the web's, under the base (its answer isn't the point here).
  await realApi.serverBotSettings("900000000000000002", "bot_1").catch(() => {});
  expect(calls.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
    { url: `/activity/api/pages?guild=900000000000000002&kit=${PAGE_KIT}`, method: "GET", body: undefined },
    { url: `/activity/api/pages/index?guild=900000000000000002&kit=${PAGE_KIT}`, method: "GET", body: undefined },
    { url: `/activity/api/pages/data?kit=${PAGE_KIT}`, method: "POST", body: { guild: "900000000000000002", preview: false, version: 3, fetches: [{ name: "top", args: {} }] } },
    { url: `/activity/api/pages/call?kit=${PAGE_KIT}`, method: "POST", body: { guild: "900000000000000002", preview: false, version: 3, id: "c1", method: "close", args: { id: "t" } } },
    { url: "/activity/api/servers/900000000000000002/bots/bot_1/settings", method: "GET", body: undefined },
  ]);
  for (const call of calls) {
    expect(call.headers.Authorization).toBe("Bearer s3cr3t");
    expect(call.credentials).toBe("omit");
  }
});

it("inside Discord the proxy adds /activity: the paths are the app's own", async () => {
  configureApi({ base: "", bearer: "s3cr3t" });
  await realApi.botPages("activity:bot_1", { guild: "900000000000000002", preview: false, activity: true });
  expect(calls[0]!.url).toBe(`/api/pages?guild=900000000000000002&kit=${PAGE_KIT}`);
});

it("a 401 with a bearer tells the shell, which renews its session; the app's own 401s don't", async () => {
  const lost = vi.fn();
  configureApi({ onUnauthorized: lost });
  status = 401;
  await expect(realApi.botPages("bot_1", { guild: "900000000000000002", preview: false })).rejects.toMatchObject({ status: 401 });
  expect(lost).not.toHaveBeenCalled();
  configureApi({ base: "/activity", bearer: "s3cr3t" });
  await expect(realApi.botPages("activity:bot_1", { guild: "900000000000000002", preview: false, activity: true })).rejects.toMatchObject({ status: 401, code: "session_gone" });
  expect(lost).toHaveBeenCalledOnce();
});

it("the app, which never configures it, asks as it always has: its cookie, no bearer, no base", async () => {
  await realApi.botPages("bot_1", { guild: "900000000000000002", preview: false });
  expect(calls).toEqual([{ url: `/api/bots/bot_1/pages?preview=false&guild=900000000000000002&kit=${PAGE_KIT}`, method: "GET", body: undefined, headers: {}, credentials: "same-origin" }]);
});

it("page images go through the proxy with the Activity's key, and without one on the web", () => {
  const picture = "https://cdn.discordapp.com/attachments/1/2/a.png";
  const avatar = `https://cdn.discordapp.com/avatars/123456789012345678/${"a".repeat(32)}.png`;
  expect(imageUrl(picture)).toBe(`/api/pages/img?u=${encodeURIComponent(picture)}`);
  configureApi({ base: "/activity", imageKey: "k/1" });
  expect(imageUrl(picture)).toBe(`/activity/api/pages/img?u=${encodeURIComponent(picture)}&k=k%2F1`);
  expect(avatarUrl(avatar)).toBe(`/activity/api/pages/img?u=${encodeURIComponent(`${avatar}?size=64`)}&k=k%2F1`);
});

it("opens first the page pressed, then a button's page, then the page the bot marked, then the first", () => {
  const pages = [{ id: "index", title: "Leaderboard" }, { id: "bracket", title: "Bracket", activity: true as const }, { id: "rules", title: "Rules" }];
  expect(firstPage(undefined, null, null)).toBe(null);
  expect(firstPage([], null, "rules")).toBe(null);
  expect(firstPage(pages, null, null)).toBe("bracket");
  expect(firstPage(pages, null, "rules")).toBe("rules");
  expect(firstPage(pages, "index", "rules")).toBe("index");
  // A page that isn't theirs (or isn't there anymore) counts as none.
  expect(firstPage(pages, "gone", "admins-only")).toBe("bracket");
  expect(firstPage(pages.map(({ id, title }) => ({ id, title })), null, null)).toBe("index");
});
