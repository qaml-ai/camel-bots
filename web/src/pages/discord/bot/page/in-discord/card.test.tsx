import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Bot } from "@/api/types";
import { InDiscordCard } from "./card";
import { mappingKey, sharedKey, type OwnApp } from "./logic";

vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
vi.mock("@/i18n", async importOriginal => {
  const i18n = await importOriginal<typeof import("@/i18n")>();
  return { ...i18n, useI18n: () => ({ t: i18n.formatMessage }) };
});

const app: OwnApp = { id: "1300000000000000099", name: "Juniper", avatarUrl: null, status: "ready" };
const bot = { id: "bot_juniper", name: "juniper", avatarEmoji: "🌿", bindings: [], app } as unknown as Bot;
const rows = [{ id: "index", access: "member", title: "Leaderboard" }, { id: "s", access: "guildAdmin", title: "Settings" }] as const;
type Props = Parameters<typeof InDiscordCard>[0];
const render = (props: Partial<Props> = {}) => renderToStaticMarkup(<InDiscordCard bot={bot} rows={[...rows]}
  sharedActivity setup={null} onSetup={() => {}} ask={() => {}} {...props} />).replaceAll("&#x27;", "'");
const withActivity = (seen: boolean): Bot => ({ ...bot, app: { ...app, activity: { on: true, clientSecret: true, redirect: "ours", seen } } });
const stored = (key: string) => vi.stubGlobal("localStorage", { getItem: (k: string) => k === key ? "1" : null });
afterEach(() => vi.unstubAllGlobals());

it("names both pages, just the member page, or the dashboard when there is no member page", () => {
  const html = render();
  expect(html).toContain("Set it up");
  expect(html).toContain("pick Juniper. Leaderboard opens inside Discord, and admins get Settings too.");
  expect(render({ rows: [rows[0], { ...rows[1], title: "Review queue" }] })).toContain("and admins get Review queue too.");
  expect(render({ rows: [rows[0]] })).toContain("pick Juniper. Leaderboard opens inside Discord.");
  expect(html).toContain("For everyone");
  expect(html).toContain("For admins");
  expect(render({ rows: [rows[1]] })).toContain("juniper's dashboard opens inside Discord.");
  expect(render({ rows: [] })).toBe("");
});
it("asks for the redirect when the secret is saved and Discord reports no redirect", () => {
  stored(mappingKey(app.id));
  const activity = { on: true, clientSecret: true, redirect: "none", seen: false } as const;
  expect(render({ bot: { ...bot, app: { ...app, activity } } })).toContain("2 of 4 done. Next, add the redirect.");
  expect(render({ bot: { ...bot, app: { ...app, activity: { ...activity, clientSecret: false } } } })).toContain("Next, add the Client Secret.");
  expect(render({ bot: { ...bot, app: { ...app, activity: { ...activity, redirect: null } } } })).toContain("Next, add the Client Secret.");
});
it("continues with the first unfinished step and switches to compact rows after a verified launch", () => {
  stored(mappingKey(app.id));
  expect(render({ bot: withActivity(false) })).toContain("3 of 4 done. Next, open it once in Discord.");
  const done = render({ bot: withActivity(true) });
  for (const label of ["From the App Launcher", "Add an Open button", "Setup details", "More"]) expect(done).toContain(label);
  expect(done).not.toContain("Continue setup");
});
it("gives editors the owner's name or the fallback, and the done rows once it works", () => {
  const sharing = { role: "collaborator", owner: "id", ownerName: "Rowan" } as const;
  const html = render({ bot: { ...withActivity(false), sharing } });
  expect(html).toContain("Only Rowan can set this up.");
  expect(html).not.toContain("<button");
  expect(render({ bot: { ...bot, sharing: { ...sharing, ownerName: null } } })).toContain("Only the bot's owner");
  expect(render({ bot: { ...withActivity(true), sharing } })).toContain("Setup details");
});
it("offers the shared app only when available and remembers done per bot", () => {
  const shared = { ...bot, app: null };
  const html = render({ bot: shared });
  expect(html).toContain("Try it in Discord");
  expect(html).toContain("https://discord.com/app");
  expect(html).toContain("pick camelBot");
  stored(sharedKey(bot.id));
  expect(render({ bot: shared })).toContain("On camelBot. Nothing to set up.");
  expect(render({ bot: { ...shared, id: "another" } })).toContain("Try it in Discord");
  for (const sharedActivity of [false, undefined]) expect(render({ bot: shared, sharedActivity })).toBe("");
});
