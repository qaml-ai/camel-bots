import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { OWN_APP_PUBLIC_NAME_RESERVED } from "@shared/known-names";
import type { PublicLink } from "@/api/types";
import { PublicPageCard } from "./link-card";

const state = vi.hoisted(() => ({ link: undefined as unknown, isError: false }));
vi.mock("@/api", () => ({ api: {} }));
vi.mock("@tanstack/react-query", () => ({
  queryOptions: (options: unknown) => options,
  useQuery: () => ({ data: state.link, isError: state.isError }),
}));
vi.mock("@/i18n", () => ({ useI18n: () => ({
  t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])),
  date: (value: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", options).format(new Date(value)),
}) }));
vi.mock("../invite-link", () => ({ LinkField: ({ url, label }: { url: string; label: string }) => <input readOnly value={url} aria-label={label} /> }));
vi.mock("../public-link", () => ({ publicLinkKey: (bot: string) => ["bots", bot, "public-link"] }));
vi.mock("./actions", () => ({ GREY: "grey" }));
vi.mock("./text-edit", () => ({ TextEditDialog: () => null }));

const URL_ = "https://bots.example/b/k3j9x0qz2m";
const text = (kind: string, edited = false, updatedAt = "2026-11-10") => ({ url: `${URL_}/${kind}`, edited, updatedAt });
const camel = { id: "bot_mochi", name: "mochi", app: null };
const own = { id: "bot_juniper", name: "juniper", app: { id: "1300000000000000099" } as never };
const link = (patch: Partial<PublicLink>): PublicLink => ({ available: true, on: false, url: null, canTurnOn: true, servers: 0, ...patch } as PublicLink);
const render = (bot: typeof camel | typeof own, owner = true) => renderToStaticMarkup(<PublicPageCard bot={bot} owner={owner} onUse={() => {}} />);

beforeEach(() => {
  state.link = undefined;
  state.isError = false;
});

it("on Camel's app: the link, then its Terms of Service and Privacy Policy, each opening it, with Edit and Copy link", () => {
  state.link = link({ on: true, url: URL_, page: { url: URL_, ownApp: false, portalUrl: null, terms: text("terms"), privacy: text("privacy") } });
  const html = render(camel);
  expect(html).toContain("mochi&#x27;s link");
  expect(html).toContain("Post the link anywhere. Anyone who opens it can add mochi to their server.");
  expect(html).toContain(`href="${URL_}/terms"`);
  expect(html).toContain(`href="${URL_}/privacy"`);
  expect(html).toContain("Ready-made terms, linked from mochi&#x27;s page.");
  expect(html).toContain("Ready-made policy, linked from mochi&#x27;s page.");
  expect(html).toContain('aria-label="Edit Terms of Service"');
  expect(html).toContain('aria-label="Copy link to Privacy Policy"');
  // The Developer Portal is for its own app only.
  expect(html).not.toContain("Developer Portal");
  expect(html).not.toContain("stays the same");
});

it("on its own app: its address stays while it's there, Discord's notes, and where to paste both", () => {
  const page = { url: URL_, ownApp: true, portalUrl: "https://discord.com/developers/applications/1300000000000000099/information", terms: text("terms"), privacy: text("privacy") };
  state.link = link({ canTurnOn: false, why: "own_app", page } as Partial<PublicLink>);
  const html = render(own);
  expect(html).toContain("juniper&#x27;s page on the web. Its address stays the same while it&#x27;s on its own app.");
  expect(html).not.toContain("Post the link anywhere");
  expect(html).toContain("Ready-made terms. Discord asks for a link to these when you get juniper verified.");
  expect(html).toContain("Ready-made policy. Discord asks for a link to this too.");
  expect(html).toContain("In the Developer Portal, under General Information, paste the Terms link into “Terms of Service URL” and the Privacy link into “Privacy Policy URL”.");
  expect(html).toContain(`href="${page.portalUrl}"`);
  expect(html).toContain("Open Developer Portal");
  // No Replace: Discord keeps these addresses.
  expect(html).not.toContain("Replace");
});

it("says a text is its owner's, with the day it changed", () => {
  state.link = link({ on: true, url: URL_, page: { url: URL_, ownApp: false, portalUrl: null, terms: text("terms"), privacy: text("privacy", true, "2026-11-09") } });
  const html = render(camel);
  expect(html).toContain("Written by you. Updated Nov 9, 2026.");
  expect(html).toContain("Ready-made terms, linked from mochi&#x27;s page.");
});

it("says why an own app's page can't be there", () => {
  for (const [why, words] of [
    ["not_live", "Once juniper is live, it gets a page on the web with its Terms of Service and Privacy Policy."],
    // The server's own words after the state.
    ["name_reserved", `juniper&#x27;s page is off. ${OWN_APP_PUBLIC_NAME_RESERVED.replace(/'/g, "&#x27;")}`],
    ["team_blocked", "The camelBots team turned off juniper&#x27;s page, and its Terms of Service and Privacy Policy with it."],
  ] as const) {
    state.link = link({ canTurnOn: false, why: "own_app", page: { url: null, ownApp: true, portalUrl: null, terms: null, privacy: null, why } } as Partial<PublicLink>);
    const html = render(own);
    expect(html, why).toContain(words);
    expect(html, why).toContain("juniper&#x27;s page");
    expect(html, why).not.toContain("Copy");
  }
});

it("shows nothing from a read made before a move between apps, until it's read again", () => {
  const page = { url: URL_, ownApp: true, portalUrl: "https://discord.com/developers/applications/1/information", terms: text("terms"), privacy: text("privacy") };
  // Moved back to Camel's app: the own app's page would be offered, but that address stopped working.
  state.link = link({ canTurnOn: false, why: "own_app", page } as Partial<PublicLink>);
  expect(render(camel)).toBe("");
  // Moved to its own app: the Camel's-app page from before.
  state.link = link({ on: true, url: URL_, page: { ...page, ownApp: false, portalUrl: null } });
  expect(render(own)).toBe("");
  state.link = link({ canTurnOn: false, why: "own_app", page: { url: null, ownApp: true, portalUrl: null, terms: null, privacy: null, why: "team_blocked" } } as Partial<PublicLink>);
  expect(render(camel)).toBe("");
});

it("shows nothing to an editor, after a failed read, or when the server offers no pages", () => {
  state.link = link({ on: true, url: URL_, page: { url: URL_, ownApp: false, portalUrl: null, terms: text("terms"), privacy: text("privacy") } });
  expect(render(camel, false)).toBe("");
  state.isError = true;
  expect(render(camel)).toBe("");
  state.isError = false;
  state.link = link({ available: false, page: null });
  expect(render(camel)).toBe("");
});

it("keeps P5's card on a server from before pages: the link on Camel's app, nothing on its own app", () => {
  state.link = link({ on: true, url: URL_ });
  const html = render(camel);
  expect(html).toContain("mochi&#x27;s link");
  expect(html).not.toContain("Terms of Service");
  state.link = link({ canTurnOn: false, why: "own_app" } as Partial<PublicLink>);
  expect(render(own)).toBe("");
  // Off on Camel's app: the way to Settings.
  state.link = link({ page: null });
  expect(render(camel)).toContain("A page anyone can open");
});
