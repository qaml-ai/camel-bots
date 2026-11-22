import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ActivityCard } from "./activity-card";

vi.mock("@/i18n", () => ({ useI18n: () => ({
  t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])),
}) }));
vi.mock("./actions", () => ({ GREY: "grey" }));

const APP = "1300000000000000099";
const steps = (on: boolean, seen: boolean, clientSecret: boolean) => ({ on, redirect: on ? "ours" : "none", seen, clientSecret } as const);
const own = (activity?: ReturnType<typeof steps>) => ({ name: "juniper", app: { id: APP, name: "Juniper", avatarUrl: null, status: "ready" as const, ...(activity ? { activity } : {}) } });
const render = (bot: Parameters<typeof ActivityCard>[0]["bot"], hasPage = true, owner = true) =>
  renderToStaticMarkup(<ActivityCard bot={bot} hasPage={hasPage} owner={owner} onSecret={() => {}} />);
const marks = (html: string) => ({ done: (html.match(/\(Done\)/g) ?? []).length, todo: (html.match(/\(To do\)/g) ?? []).length });
const plain = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

it("nothing done: the title, the intro, the portal in the header, three numbered steps with their values to copy, and the note", () => {
  const html = plain(render(own(steps(false, false, false))));
  expect(html).toContain("Show juniper's dashboard in Discord");
  expect(html).toContain("People can open this bot's dashboard inside Discord, without a command. Your app needs three things first.");
  // One portal link, to its own app, in a new tab, before the steps.
  expect(html.match(/developers\/applications/g)).toHaveLength(1);
  expect(html).toMatch(new RegExp(`<a href="https://discord.com/developers/applications/${APP}" target="_blank" rel="noreferrer"[^>]*>Open Developer Portal`));
  expect(html.indexOf("Open Developer Portal")).toBeLessThan(html.indexOf("<ol"));
  for (const title of ["Turn on Activities", "Point it at camelBots", "Give camelBots your app's client secret"]) expect(html).toContain(title);
  // Numbers while to do, no checks.
  expect(marks(html)).toEqual({ done: 0, todo: 3 });
  for (const n of [1, 2, 3]) expect(html).toMatch(new RegExp(`>${n}</span>`));
  expect(html).toContain("In your app, open Activities → Settings and turn on “Enable Activities”. Check iOS and Android too.");
  expect(html).toContain("In Activities → URL Mappings, paste this as the root mapping's Target:");
  expect(html).toContain('value="bots.camelai.com/activity"');
  expect(html).toContain('aria-label="Copy bots.camelai.com/activity"');
  expect(html).toContain("In OAuth2 → Redirects, add this. Discord needs one, and this one is fine.");
  // The redirect shows whole, https:// and all.
  expect(html).toContain('value="https://127.0.0.1"');
  expect(html).toContain('aria-label="Copy https://127.0.0.1"');
  expect(html).toContain("To check it, open your app from Discord's App Launcher in a small server. This ticks once it opens.");
  expect(html).toContain("camelBots needs it to know who opened the screen. It's on the OAuth2 page.");
  expect(html).toContain("Until Discord verifies your app, it opens only for you, your team and up to 50 testers, in servers under 25 members.");
  expect(html).toContain("Discord asks the owner to prove who they are.");
  // The client secret step goes to where it is given.
  expect(html).toMatch(/<button type="button"[^>]*>.*Give camelBots your app's client secret/);
  expect(html).not.toContain("Opens in Discord");
  expect(html).not.toContain("Show steps");
});

it("some done: those steps checked and their numbers gone, and the check hint stays until Discord has seen it open", () => {
  const html = plain(render(own(steps(true, false, true))));
  expect(marks(html)).toEqual({ done: 2, todo: 1 });
  expect(html).toMatch(/>2<\/span>/);
  expect(html).not.toMatch(/>1<\/span>/);
  expect(html).toContain("This ticks once it opens.");
  // A done client secret step is no button.
  expect(html).not.toMatch(/<button type="button"[^>]*>.*Give camelBots/);
  const seen = plain(render(own(steps(true, true, false))));
  expect(marks(seen)).toEqual({ done: 2, todo: 1 });
  expect(seen).not.toContain("This ticks once it opens.");
  expect(seen).toMatch(/<button type="button"[^>]*>.*Give camelBots/);
});

it("all done: folded to Opens in Discord, the line saying how people open it, and Show steps; none of the steps", () => {
  const html = plain(render(own(steps(true, true, true))));
  expect(html).toContain("Opens in Discord");
  expect(html).toContain("People open it from the App Launcher, or from a button your bot posts.");
  expect(html).toContain("Show steps");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("Turn on Activities");
  expect(html).not.toContain("Open Developer Portal");
  expect(html).not.toContain("needs three things first");
});

it("not shown on Camel's app, for an editor, without a page, or from a server that sends no checklist", () => {
  expect(render({ name: "juniper", app: null })).toBe("");
  expect(render(own())).toBe("");
  expect(render(own(steps(false, false, false)), false)).toBe("");
  expect(render(own(steps(false, false, false)), true, false)).toBe("");
});
