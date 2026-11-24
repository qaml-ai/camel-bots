import { afterEach, describe, expect, it, vi } from "vitest";
import { BOT_PAGE_PLACE_IDS } from "@shared/bot-page-places";
import { showRow } from "./invite-link";
import { pendingPlace, placeAccess, placeWait } from "./linked-place";

vi.mock("./invite-link", () => ({ showRow: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

describe("places on the page", () => {
  const app = { id: "123", name: "Mochi", status: "ready", avatarUrl: null } as const;
  const sharing = { role: "collaborator", owner: "person", ownerName: null } as const;
  const places = (bot: Parameters<typeof placeAccess>[1], access: ReturnType<typeof placeAccess>) =>
    BOT_PAGE_PLACE_IDS.filter(place => placeAccess(place, bot) === access).sort();

  it("opens owner-only places for the owner when the app has them", () => {
    expect(places({ app: null }, "owner")).toEqual([]);
    expect(places({ app }, "owner")).toEqual([]);
    expect(places({ app: null }, "absent")).toEqual(["one-screen", "profile"]);
    expect(places({ app }, "absent")).toEqual(["look", "public-link"]);
  });

  it("matches the editor's tabs and rows for each kind of app", () => {
    const shared = ["app", "share", "secrets", "webhooks", "more", "add-editor"];
    expect(places({ app: null, sharing }, "owner")).toEqual([...shared, "public-link"].sort());
    expect(places({ app, sharing }, "owner")).toEqual([...shared, "one-screen", "name", "picture", "profile"].sort());
    expect(places({ app: null, sharing }, "available")).toContain("look");
    for (const kind of [null, app]) {
      expect(places({ app: kind, sharing }, "available")).toEqual(expect.arrayContaining(["config", "safety", "history", "voice"]));
    }
  });

  it("quietly skips places the bot lacks, for either role", () => {
    for (const role of [undefined, sharing]) {
      const bot = { app, sharing: role };
      expect(placeAccess("look", bot)).toBe("absent");
      expect(placeAccess("profile", { ...bot, app: { ...app, status: "disabled" } })).toBe("absent");
      expect(placeAccess("add-editor", { ...bot, banned: true })).toBe("absent");
      expect(placeAccess("share", { ...bot, banned: true })).toBe("absent");
    }
  });
});

describe("following a link once", () => {
  it("gives rows three seconds, windows that fetch data eight, and waits for a tab's trigger", () => {
    expect(placeWait("secrets", 2999)).toBe(1);
    expect(placeWait("safety", 3000)).toBe(0);
    for (const window of ["config", "look", "webhooks", "one-screen", "profile"] as const) {
      expect(placeWait(window, 3000)).toBe(5000);
      expect(placeWait(window, 8000)).toBe(0);
    }
    expect(placeWait("versions", 3050)).toBeUndefined();
  });

  it("starts the row's deadline only after the bot has loaded", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const done = vi.fn(), open = vi.fn();
    expect(pendingPlace("secrets", {}, done, false)).toBeNull();
    now.mockReturnValue(12000);
    const link = pendingPlace("secrets", {}, done, true)!;
    expect(link.remaining()).toBe(3000);
    now.mockReturnValue(14999);
    link.arrive(open);
    expect(open).toHaveBeenCalledOnce();
    expect(showRow).not.toHaveBeenCalled();
  });

  it.each([
    ["config", { server: "123456789012345678" }],
    ["safety", { stop: "members" }],
  ] as const)("opens %s with its requested row before clearing the address", (place, target) => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const open = vi.fn(), done = vi.fn();
    const link = pendingPlace(place, target, done, true)!;
    now.mockReturnValue(place === "config" ? 8999 : 3999);
    link.arrive(open);
    link.expire();
    link.arrive(open);
    expect(open).toHaveBeenCalledExactlyOnceWith(target);
    expect(done).toHaveBeenCalledOnce();
    expect(open.mock.invocationCallOrder[0]).toBeLessThan(done.mock.invocationCallOrder[0]);
    expect(showRow).not.toHaveBeenCalled();
  });

  it.each(["timer", "query"])("shows the row once when the %s arrives first at the deadline", first => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const open = vi.fn(), done = vi.fn();
    const link = pendingPlace("config", {}, done, true)!;
    expect(link.remaining()).toBe(8000);
    now.mockReturnValue(9000);
    if (first === "timer") link.expire();
    link.arrive(open);
    link.expire();
    expect(open).not.toHaveBeenCalled();
    expect(showRow).toHaveBeenCalledExactlyOnceWith("config");
    expect(done).toHaveBeenCalledOnce();
  });

  it("keeps a tab link until its trigger appears", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const focus = vi.fn();
    const link = pendingPlace("versions", {}, vi.fn(), true)!;
    now.mockReturnValue(4500);
    link.arrive(focus);
    link.arrive(focus);
    expect(focus).toHaveBeenCalledOnce();
    expect(showRow).not.toHaveBeenCalled();
  });
});
