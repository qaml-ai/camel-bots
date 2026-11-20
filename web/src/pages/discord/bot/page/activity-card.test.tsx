import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ActivityCard } from "./activity-card";

vi.mock("@/i18n", () => ({ useI18n: () => ({
  t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])),
}) }));
vi.mock("./actions", () => ({ GREY: "grey" }));

const APP = "1300000000000000099";
const steps = (on: boolean, seen: boolean, clientSecret: boolean) => ({ on, seen, clientSecret });
const own = (activity?: ReturnType<typeof steps>) => ({ app: { id: APP, name: "Juniper", avatarUrl: null, status: "ready" as const, ...(activity ? { activity } : {}) } });
const render = (bot: Parameters<typeof ActivityCard>[0]["bot"], hasPage = true, owner = true) =>
  renderToStaticMarkup(<ActivityCard bot={bot} hasPage={hasPage} owner={owner} onSecret={() => {}} />);
const marks = (html: string) => ({ done: (html.match(/\(Done\)/g) ?? []).length, todo: (html.match(/\(To do\)/g) ?? []).length });

it("nothing done: the three steps, each to do, the note, and the portal link to its own app in a new tab", () => {
  const html = render(own(steps(false, false, false)));
  expect(html).toContain("Show it in Discord");
  expect(html).toContain("People can open this bot&#x27;s dashboard inside Discord, without a command. Your app needs three things first.");
  for (const title of ["Turn on Activities", "Point it at camelBots", "Give camelBots your app&#x27;s client secret"]) expect(html).toContain(title);
  expect(html).toContain("turn on Enable Activities. Tick iOS and Android too.");
  expect(html).toContain("set the root mapping (/) to bots.camelai.com/activity. In OAuth2 → Redirects, add https://127.0.0.1.");
  expect(html).toContain("It lets people sign in to the screen.");
  expect(marks(html)).toEqual({ done: 0, todo: 3 });
  expect(html).toContain("This ticks once someone opens it in Discord.");
  expect(html).toContain("only you, your app&#x27;s team and up to 50 testers can open it, and only in servers under 25 members.");
  expect(html).toContain("verify the app in the portal&#x27;s App Verification tab. Discord checks the app owner&#x27;s ID.");
  expect(html).toMatch(new RegExp(`<a href="https://discord.com/developers/applications/${APP}" target="_blank" rel="noreferrer"[^>]*>Open your app in the Developer Portal`));
  // The client secret step goes to where it is given.
  expect(html).toMatch(/<button type="button"[^>]*>.*Give camelBots your app&#x27;s client secret/);
  expect(html).not.toContain("On in Discord");
});

it("some done: those steps are marked, the rest are not, and the hint stays until Discord has seen it open", () => {
  const html = render(own(steps(true, false, true)));
  expect(marks(html)).toEqual({ done: 2, todo: 1 });
  expect(html).toContain("This ticks once someone opens it in Discord.");
  // A done client secret step is no button.
  expect(html).not.toMatch(/<button type="button"[^>]*>.*Give camelBots/);
  const seen = render(own(steps(true, true, false)));
  expect(marks(seen)).toEqual({ done: 2, todo: 1 });
  expect(seen).not.toContain("This ticks once someone opens it in Discord.");
  expect(seen).toMatch(/<button type="button"[^>]*>.*Give camelBots/);
});

it("all done: one line, On in Discord, with Show steps and none of the steps", () => {
  const html = render(own(steps(true, true, true)));
  expect(html).toContain("On in Discord");
  expect(html).toContain("Show steps");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("Turn on Activities");
  expect(html).not.toContain("Open your app in the Developer Portal");
});

it("not shown on Camel's app, for an editor, without a page, or from a server that sends no checklist", () => {
  expect(render({ app: null })).toBe("");
  expect(render(own())).toBe("");
  expect(render(own(steps(false, false, false)), false)).toBe("");
  expect(render(own(steps(false, false, false)), true, false)).toBe("");
});
