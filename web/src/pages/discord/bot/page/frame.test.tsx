import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DashboardFrame, type DashboardFrameProps } from "./frame";

vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values) }) };
});

const PAGES = [
  { id: "board", title: "Leaderboard", access: "member" },
  { id: "rolls", title: "My rolls", access: "member" },
  { id: "night", title: "Game night", access: "guildAdmin" },
  { id: "notes", title: "Notes", access: "owner" },
] as const;
const SERVERS = [{ id: "g1", name: "Dice Tower" }, { id: "g2", name: "Board Game Cafe" }];
const frame = (props: Partial<DashboardFrameProps> = {}) => renderToStaticMarkup(
  <DashboardFrame bot={{ name: "Mochi" }} pages={PAGES} page="board" onPage={() => {}} {...props}><p>the page</p></DashboardFrame>,
);
const count = (markup: string, pattern: RegExp) => markup.match(pattern)?.length ?? 0;

describe("the page list", () => {
  it("groups the pages by who they are for, in order, under our headings", () => {
    const out = frame();
    const at = ["For everyone", "Leaderboard", "My rolls", "For admins", "Game night", "Only you", "Notes"].map(text => out.indexOf(`>${text}<`));
    expect(at.every(index => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(count(out, /class="dash-nav-heading"/g)).toBe(3);
  });
  it("leaves out a group with no pages", () => {
    const out = frame({ pages: PAGES.filter(page => page.access !== "guildAdmin") });
    expect(out).toContain("For everyone");
    expect(out).toContain("Only you");
    expect(out).not.toContain("For admins");
  });
  it("shows a page with no access among the pages for everyone", () => {
    const out = frame({ pages: [{ id: "a", title: "Plain" }, { id: "b", title: "Mine", access: "owner" }], page: "a" });
    expect(out.indexOf(">For everyone<")).toBeLessThan(out.indexOf(">Plain<"));
    expect(out.indexOf(">Plain<")).toBeLessThan(out.indexOf(">Only you<"));
  });
  it("shows no headings when no page says who it is for", () => {
    const out = frame({ pages: [{ id: "a", title: "One" }, { id: "b", title: "Two" }], page: "a" });
    expect(out).toContain(">One<");
    expect(out).toContain(">Two<");
    expect(out).not.toContain("dash-nav-heading");
    expect(out).not.toContain("For everyone");
  });
  it("gives a lone group for everyone no heading, and keeps one that says who else it is for", () => {
    const everyone = frame({ pages: PAGES.filter(page => page.access === "member"), page: "board" });
    expect(everyone).toContain(">Leaderboard<");
    expect(everyone).not.toContain("dash-nav-heading");
    expect(everyone).not.toContain("For everyone");
    const admins = frame({ pages: PAGES.filter(page => page.access === "guildAdmin"), page: "night" });
    expect(count(admins, /class="dash-nav-heading"/g)).toBe(1);
    expect(admins).toContain(">For admins<");
    const own = frame({ pages: PAGES.filter(page => page.access === "owner"), page: "notes" });
    expect(count(own, /class="dash-nav-heading"/g)).toBe(1);
    expect(own).toContain(">Only you<");
  });
  it("marks the open page, and only it, as the current one", () => {
    const out = frame({ page: "night" });
    expect(count(out, /aria-current="page"/g)).toBe(1);
    expect(out).toMatch(/<button[^>]*aria-current="page"[^>]*>.*?Game night/);
    expect(count(frame({ page: null }), /aria-current/g)).toBe(0);
  });
  it("lists every page as a real button", () => {
    const out = frame();
    expect(count(out, /<button [^>]*class="dash-nav-item dash-focus-in"/g)).toBe(4);
    expect(count(out, /<button (?![^>]*type="button")/g)).toBe(0);
  });
  it("gives an admins' page the shield, named for people who can't see it", () => {
    const out = frame();
    expect(count(out, /dash-nav-shield/g)).toBe(1);
    expect(out).toContain('aria-label="Admins only"');
  });
  it("leaves the browser's own tips out, for the app's", () => {
    const out = frame({ servers: SERVERS, server: "g2", onServer: () => {}, viewer: { name: "Illiana Reyes" }, onEdit: () => {} });
    expect(out).not.toContain("title=");
    // Every page, the bot's name, Edit, the server button and the viewer's name can show one.
    expect(count(out, /data-slot="tooltip-trigger"/g)).toBe(PAGES.length + 4);
  });
  it("says when a page is only in the draft", () => {
    expect(frame()).not.toContain("Not live yet");
    expect(frame({ pages: [{ id: "a", title: "New", unpublished: true }], page: "a" })).toContain(">Not live yet<");
  });
});

describe("the server", () => {
  it("is a menu when there is more than one", () => {
    const out = frame({ servers: SERVERS, server: "g2", onServer: () => {} });
    expect(out).toContain('aria-haspopup="menu"');
    expect(out).toContain('aria-expanded="false"'); // index.css reads this for the open look
    expect(out).toContain(">Board Game Cafe<");
    expect(out).not.toContain(">Dice Tower<"); // in the menu, which is closed
  });
  it("asks for one when none is picked yet", () => {
    expect(frame({ servers: SERVERS, onServer: () => {} })).toContain(">Choose a server<");
  });
  it("is only a name, with no menu, when there is exactly one", () => {
    const out = frame({ servers: SERVERS.slice(0, 1), server: "g1", onServer: () => {} });
    expect(out).toContain(">Dice Tower<");
    expect(out).not.toContain("aria-haspopup");
    expect(out).not.toContain("dash-server-pick");
  });
  it("is not there at all with no server", () => {
    const out = frame();
    expect(out).not.toContain("dash-server");
    expect(out).not.toContain("aria-haspopup");
  });
});

describe("what only some people get", () => {
  const viewer = { name: "Illiana Reyes", role: "Owner" };
  it("shows Edit only when there is something for it to do", () => {
    expect(frame({ viewer })).not.toContain("dash-edit");
    expect(frame({ viewer })).not.toContain(">Edit<");
    const out = frame({ viewer, onEdit: () => {} });
    // A pencil and one quiet word on the line under the bot's name and its APP tag.
    expect(out).toMatch(/<button[^>]*class="dash-edit dash-focus"[^>]*><svg[^>]*lucide-pencil[^>]*>[\s\S]*?<\/svg>Edit<\/button>/);
    const text = out.slice(out.indexOf('class="dash-bot-text"'));
    expect(text.indexOf("dash-app-tag")).toBeGreaterThan(0);
    expect(text.indexOf("dash-edit")).toBeGreaterThan(text.indexOf("dash-app-tag"));
  });
  it("opens the viewer's menu from their picture only when it has something in it", () => {
    expect(frame({ viewer })).not.toContain('aria-haspopup="dialog"');
    expect(frame({ viewer, onEdit: () => {} })).toContain('aria-haspopup="dialog"');
  });
  it("puts Sign out after the viewer, named for screen readers, only when it is given", () => {
    expect(frame({ viewer })).not.toContain("dash-signout");
    const out = frame({ viewer: { name: "Sam", role: "Member" }, onSignOut: () => {} });
    const button = out.match(/<button[^>]*class="dash-signout dash-focus"[^>]*>/)?.[0] ?? "";
    expect(button).toContain('aria-label="Sign out"');
    expect(button).toContain('type="button"');
    expect(out).toMatch(/class="dash-signout dash-focus"[^>]*><svg[^>]*lucide-log-out/);
    const row = out.slice(out.indexOf('class="dash-viewer"'));
    expect(row.indexOf(">Member<")).toBeLessThan(row.indexOf("dash-signout"));
    // Narrow, the picture opens the sheet, which holds Sign out (and no Edit without onEdit).
    expect(out).toContain('aria-haspopup="dialog"');
    expect(out).not.toContain("dash-edit");
    // No Sign out without a viewer to put it after.
    expect(frame({ onSignOut: () => {} })).not.toContain("dash-signout");
  });
  it("shows who is looking, and nothing about them when nobody is given", () => {
    const out = frame({ viewer });
    expect(out).toContain(">Illiana Reyes<");
    expect(out).toContain(">Owner<");
    expect(frame()).not.toContain("dash-viewer");
  });
});

describe("the rest of the frame", () => {
  it("shows the bot's name with the APP tag and where it was made", () => {
    const out = frame();
    expect(out).toContain(">Mochi<");
    expect(out).toContain(">APP<");
    expect(out).toContain(">Made with camelAI<");
  });
  it("puts tabsEnd after the page list, inside the row that scrolls", () => {
    const out = frame({ tabsEnd: <button type="button">Add a page</button> });
    expect(out).toContain('<div class="dash-nav-end"><button type="button">Add a page</button></div>');
    expect(out.indexOf(">Notes<")).toBeLessThan(out.indexOf("dash-nav-end"));
    expect(out.indexOf("dash-nav-end")).toBeLessThan(out.indexOf("</nav>"));
    expect(frame()).not.toContain("dash-nav-end");
  });
  it("with no pages, puts tabsEnd first in the row, with no group before it", () => {
    const out = frame({ pages: [], page: null, tabsEnd: <a href="/b/x">mochi's page</a> });
    expect(out).toContain('<div class="dash-pages-row"><div class="dash-nav-end"><a href="/b/x">');
    expect(out).not.toContain("dash-nav-group");
  });
  it("puts the note above the page", () => {
    const out = frame({ note: "Test data. Only you see this." });
    expect(out).toContain('<div class="dash-note">Test data. Only you see this.</div>');
    expect(out.indexOf("dash-note")).toBeLessThan(out.indexOf("the page"));
    expect(frame()).not.toContain("dash-note");
  });
  it("draws the page inside it and takes a class for its own box", () => {
    const out = frame({ className: "h-full" });
    expect(out).toContain('<div class="dash-body"><p>the page</p></div>');
    expect(out).toMatch(/^<div class="dash-frame h-full">/);
  });
});
