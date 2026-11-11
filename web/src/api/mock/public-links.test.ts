import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publicBotSchema, publicBotTextSchema, publicLinkSchema, type Bot } from "../types";
import { mockPublicLinks, resetMockPublicLinks } from "./public-links";

beforeEach(() => {
  resetMockPublicLinks();
  vi.stubGlobal("window", { location: { origin: "https://bots.example" } });
});
afterEach(() => vi.unstubAllGlobals());
const bot = (own = false) => ({ id: "mochi-id", name: "mochi", avatarEmoji: "🎲", releasedVersion: 1 as number | null,
  app: own ? { id: "500000000000000001", name: "mochi", status: "ready" as const, avatarUrl: null } : null,
  sharing: undefined as Bot["sharing"],
});

it("gives own apps a fixed page and bare command names", async () => {
  const entry = bot(true), api = mockPublicLinks(async () => {}, () => [entry], "");
  const link = publicLinkSchema.parse(await api.publicLink(entry.id));
  expect(link).toMatchObject({ on: false, why: "own_app", page: { ownApp: true } });
  expect((await api.publicLink(entry.id)).page?.url).toBe(link.page?.url);
  const pub = publicBotSchema.parse(await api.publicBot("demo"));
  expect(pub.bot.commands[0].name).toBe("/roll"); expect(pub.addUrl).toBe("/b/demo/add");
  await expect(api.newPublicLinkCode(entry.id)).rejects.toMatchObject({ code: "link_fixed" });
  await expect(api.setPublicLink(entry.id, true)).rejects.toMatchObject({ code: "own_app" });
  entry.app = null;
  expect((await api.publicLink(entry.id)).page).toBeNull();
  await expect(api.publicBot("demo")).rejects.toMatchObject({ code: "link_off" });
});

it("saves and resets normalized text by bot, preserving it across Camel code changes", async () => {
  const entry = bot(), api = mockPublicLinks(async () => {}, () => [entry], "?mockPublic=mochi");
  await api.publicLink(entry.id);
  const saved = await api.setPublicText(entry.id, "privacy", " Cafe\u0301\r\n\r\n\r\n\u202ehello ");
  expect(saved.page?.privacy?.edited).toBe(true);
  const edited = await api.publicBotText("demo", "privacy");
  expect(publicBotTextSchema.parse(edited).text).toBe("Café\n\nhello");
  expect(Object.hasOwn(edited, "facts")).toBe(false);
  expect((await api.setPublicText(entry.id, "privacy", "Café\n\nhello")).page?.privacy?.updatedAt).toBe(saved.page?.privacy?.updatedAt);
  await expect(api.setPublicText(entry.id, "terms", "x".repeat(20_001))).rejects.toMatchObject({ code: "text_too_long" });
  const next = await api.newPublicLinkCode(entry.id), code = new URL(next.page!.url!).pathname.split("/").at(-1)!;
  await expect(api.publicBotText("demo", "privacy")).rejects.toMatchObject({ code: "link_off" });
  expect((await api.publicBotText(code, "privacy")).text).toBe("Café\n\nhello");
  expect((await api.setPublicText(entry.id, "privacy", " \n\u0000 ")).page?.privacy?.edited).toBe(false);
  expect((await api.publicBotText(code, "privacy")).text).toBeNull();
  expect((await api.publicBotText(code, "privacy")).facts?.storage).toBe("server");
  await api.setPublicText(entry.id, "terms", "custom");
  expect((await api.setPublicText(entry.id, "terms", null)).page?.terms?.edited).toBe(false);
});

it("refuses editor edits and hides blocked or globally disabled pages", async () => {
  const entry = bot(true), api = mockPublicLinks(async () => {}, () => [entry], "");
  entry.sharing = { role: "collaborator", owner: "someone", ownerName: "Owner" };
  await expect(api.setPublicText(entry.id, "terms", "no")).rejects.toMatchObject({ code: "owner_only" });
  entry.sharing = undefined;
  for (const search of ["?mockPublicWhy=team_blocked", "?mockPublicAvailable=false"]) {
    const disabled = mockPublicLinks(async () => {}, () => [entry], search);
    const page = (await disabled.publicLink(entry.id)).page;
    if (search.includes("team_blocked")) expect(page).toMatchObject({ why: "team_blocked", url: null, terms: null, privacy: null });
    else expect(page).toBeNull();
    await expect(disabled.publicBotText("demo", "privacy")).rejects.toMatchObject({ status: 404 });
    await expect(disabled.setPublicText(entry.id, "privacy", null)).rejects.toMatchObject({ status: search.includes("team_blocked") ? 403 : 404 });
  }
});

it("explains refused own-app pages and keeps the reason optional for older nodes", async () => {
  const entry = bot(true);
  for (const why of ["name_reserved", "team_blocked", "not_live"]) {
    entry.releasedVersion = why === "not_live" ? null : 1;
    const api = mockPublicLinks(async () => {}, () => [entry], `?mockPublicWhy=${why}`);
    const link = publicLinkSchema.parse(await api.publicLink(entry.id));
    expect(link.page).toMatchObject({ why, url: null, terms: null, privacy: null });
  }
  entry.releasedVersion = 1;
  const api = mockPublicLinks(async () => {}, () => [entry], "");
  const link = publicLinkSchema.parse(await api.publicLink(entry.id));
  expect(link.page?.why).toBeUndefined();
  expect(link.page?.terms?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});
