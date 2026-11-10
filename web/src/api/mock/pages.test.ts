import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Api } from "../contract";
import type { PageDataResult } from "../pages";

let api: Api;
async function load(search = "?mock=seeded&fast") {
  vi.resetModules();
  const stored = new Map<string, string>();
  const storage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); }, removeItem: (k: string) => { stored.delete(k); } };
  vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search }, sessionStorage: storage, localStorage: storage });
  ({ mockApi: api } = await import("./index"));
}
beforeEach(() => load());
afterEach(() => vi.unstubAllGlobals());

const live = { guild: "900000000000000002", preview: false };
const rows = (results: PageDataResult[]) => { const r = results[0]!; if (!r.ok) throw new Error(r.error.message); return r.value as Array<{ user_id: string; points: number }>; };
const fetchTop = async (scope: { guild: string | null; preview: boolean } = live, version = 1, limit?: number) => rows(await api.botPageData("bot_mochi", { ...scope, version, fetches: [{ name: "top", args: limit ? { limit } : {} }] }));

describe("the mock's pages", () => {
  test("bot_mochi has the doc's two pages; any other bot has only its Settings", async () => {
    // Each entry carries its page's change id, the same one the page itself answers.
    const leaderboard = await api.botPage("bot_mochi", "index", live);
    expect(await api.botPages("bot_mochi", live)).toEqual([{ id: "index", title: "Leaderboard", access: "member", sourceHash: leaderboard.tree.sourceHash }, { id: "tickets", title: "Tickets", access: "guildAdmin", sourceHash: "mock-tickets" }]);
    const generated = await api.botPage("bot_quizzy", "index", { ...live, guild: "900000000000000001" });
    expect(generated.tree.root.c).toEqual([{ t: "Settings" }]);
    expect(await api.botPages("bot_quizzy", { ...live, guild: "900000000000000001" })).toEqual([{ id: "index", title: "Settings", access: "guildAdmin", sourceHash: generated.tree.sourceHash, generated: true }]);
  });

  test("the draft has a page no server has yet, and the owner can look at it as its admin or member", async () => {
    const draft = { guild: null, preview: true };
    const ids = async (as?: "owner" | "admin" | "member") => (await api.botPages("bot_mochi", { ...draft, ...(as ? { as } : {}) })).map(page => page.id);
    expect(await ids()).toEqual(["index", "tickets", "game-night"]);
    expect(await ids("owner")).toEqual(await ids());
    // The draft's own page is only its owner's: an admin's list is without it.
    expect(await ids("admin")).toEqual(["index", "tickets"]);
    expect(await ids("member")).toEqual(["index"]);
    await expect(api.botPage("bot_mochi", "game-night", live)).rejects.toMatchObject({ status: 404 });
    expect((await api.botPage("bot_mochi", "game-night", draft)).tree.access).toBe("owner");
    // A page a person may not open answers as one that isn't there, as the server's does. A member gets the shared
    // page without its admin-only parts.
    await expect(api.botPage("bot_mochi", "game-night", { ...draft, as: "admin" })).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(api.botPage("bot_mochi", "tickets", { ...draft, as: "member" })).rejects.toMatchObject({ status: 404, code: "not_found" });
    const whole = await api.botPage("bot_mochi", "index", draft);
    const asMember = await api.botPage("bot_mochi", "index", { ...draft, as: "member" });
    expect(asMember.tree.methods).toEqual([]);
    expect(whole.tree.methods).toEqual(["resetWeek"]);
    await expect(api.botPageCall("bot_mochi", { ...draft, as: "member", version: 2, id: "as-member", method: "resetWeek", args: {} })).rejects.toMatchObject({ status: 403 });
    // Only the preview takes it.
    await expect(api.botPages("bot_mochi", { ...live, as: "member" })).rejects.toMatchObject({ status: 400 });
    await expect(api.botPage("bot_mochi", "index", { ...live, as: "admin" })).rejects.toMatchObject({ status: 400 });
  });

  test("a page comes pruned for the owner with its version and settings values", async () => {
    const view = await api.botPage("bot_mochi", "index", live);
    expect(view.tree.id).toBe("index");
    expect(view.tree.data.map(d => d.name)).toEqual(["week", "top"]);
    expect(view.config).toEqual({ weekStart: "mon" });
    expect(view.version).toBe(1);
    await expect(api.botPage("bot_mochi", "nope", live)).rejects.toMatchObject({ status: 404 });
  });

  test("a method call changes the data, and a refetch shows it", async () => {
    expect((await fetchTop()).map(r => r.user_id)[0]).toBe("@mika");
    expect(await fetchTop(live, 1, 2)).toHaveLength(2);
    await api.botPageCall("bot_mochi", { ...live, version: 1, id: "c1", method: "resetWeek", args: {} });
    expect(await fetchTop()).toEqual([]);
  });

  test("closing a ticket removes it from the list and bumps the stats", async () => {
    const tickets = async () => (await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: "openTickets", args: {} }, { name: "stats", args: {} }] }));
    const [before, statsBefore] = await tickets();
    const ids = (before as { ok: true; value: Array<{ id: string }> }).value.map(t => t.id);
    await api.botPageCall("bot_mochi", { ...live, version: 1, id: "c2", method: "close", args: { id: ids[0], reason: "done" } });
    const [after, statsAfter] = await tickets();
    expect((after as { ok: true; value: unknown[] }).value).toHaveLength(ids.length - 1);
    expect((statsAfter as { ok: true; value: { closedToday: number } }).value.closedToday).toBe((statsBefore as { ok: true; value: { closedToday: number } }).value.closedToday + 1);
  });

  test("a repeated call id answers the first call and runs nothing twice", async () => {
    const [first] = await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: "openTickets", args: {} }] }) as [{ ok: true; value: Array<{ id: string }> }];
    const [a, b] = first.value;
    const call = (args: unknown) => api.botPageCall("bot_mochi", { ...live, version: 1, id: "same", method: "close", args: args as Record<string, unknown> });
    const one = await call({ id: a!.id });
    const two = await call({ id: b!.id }); // same id: the first answer, b stays open
    expect(two).toEqual(one);
    const [after] = await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: "openTickets", args: {} }] }) as [{ ok: true; value: Array<{ id: string }> }];
    expect(after.value.map(t => t.id)).toContain(b!.id);
  });

  test("live and preview keep separate data", async () => {
    expect((await fetchTop({ guild: null, preview: true }, 2)).map(r => r.user_id)).toEqual(["@rowan"]);
    expect((await fetchTop()).length).toBeGreaterThan(1);
  });

  test("a preview is its test server's: no server asks for that one, and any other is refused as the server would", async () => {
    // The server its test channel copies, else the made-up one.
    const testServer = (await api.previewServer("bot_mochi")).copying?.guild ?? "100000000000000000";
    expect(await api.botPages("bot_mochi", { guild: null, preview: true })).toHaveLength(3);
    expect(await api.botPages("bot_mochi", { guild: testServer, preview: true })).toHaveLength(3);
    await expect(api.botPages("bot_mochi", { guild: "preview", preview: true })).rejects.toMatchObject({ status: 400 });
    await expect(api.botPage("bot_mochi", "index", { guild: "900000000000000009", preview: true })).rejects.toMatchObject({ status: 404 });
  });

  test("a call that is wrong is refused as the server would", async () => {
    await expect(api.botPageCall("bot_mochi", { ...live, version: 1, id: "x1", method: "close", args: {} })).rejects.toMatchObject({ status: 400 });
    await expect(api.botPageCall("bot_mochi", { ...live, version: 1, id: "x2", method: "close", args: { id: "t-nope" } })).rejects.toMatchObject({ status: 404 });
    await expect(api.botPageCall("bot_mochi", { ...live, version: 1, id: "x3", method: "nope", args: {} })).rejects.toMatchObject({ status: 404 });
  });

  test("a request for another version is 409 version_changed", async () => {
    await expect(api.botPageData("bot_mochi", { ...live, version: 99, fetches: [] })).rejects.toMatchObject({ status: 409, code: "version_changed" });
    await expect(api.botPageCall("bot_mochi", { ...live, version: 99, id: "v", method: "resetWeek", args: {} })).rejects.toMatchObject({ status: 409, code: "version_changed" });
  });

  test("each fetch answers on its own, so one failing handler leaves the others", async () => {
    await load("?mock=seeded&fast&pagesFail=top");
    const [week, top] = await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: "week", args: {} }, { name: "top", args: {} }] });
    expect(week).toMatchObject({ ok: true });
    expect(top).toMatchObject({ ok: false, error: { status: 500, code: "handler_error", runId: expect.any(String) } });
  });

  test("what a failing handler said, and its run, go to the owner's own view only", async () => {
    await load("?mock=seeded&fast&pagesFail=top");
    const top = async (scope: { guild: string | null; preview: boolean; as?: "admin" | "member" }, bot = "bot_mochi") =>
      (await api.botPageData(bot, { ...scope, version: scope.preview ? 2 : 1, fetches: [{ name: "top", args: {} }] }))[0];
    const said = expect.stringContaining("Cannot read properties of undefined");
    expect(await top(live)).toMatchObject({ ok: false, error: { message: said, runId: expect.any(String) } });
    expect(await top({ guild: null, preview: true })).toMatchObject({ ok: false, error: { message: said, runId: expect.any(String) } });
    const plain = { ok: false, error: { status: 500, code: "handler_error", message: "Couldn't load this. Try again." } };
    // The owner looking as an admin or as a member, and a server's admin on somebody else's bot.
    expect(await top({ guild: null, preview: true, as: "admin" })).toEqual(plain);
    expect(await top({ guild: null, preview: true, as: "member" })).toEqual(plain);
    expect(await top(live, "b00000000000000aa")).toEqual(plain);
  });

  test("a broken draft refuses a button press too", async () => {
    await load("?mock=seeded&fast&pagesDraft=broken");
    await expect(api.botPageCall("bot_mochi", { guild: null, preview: true, version: 2, id: "b1", method: "resetWeek", args: {} })).rejects.toMatchObject({ status: 400 });
    await api.botPageCall("bot_mochi", { ...live, version: 1, id: "b2", method: "resetWeek", args: {} });
  });

  test("a server someone else added the bot to refuses its owner, as the server does", async () => {
    await load("?mock=other-server&fast");
    const bot = await api.bot("bot_mochi");
    // The other person's server comes first, as the bots list sends it (by server id), and it alone is marked.
    expect(bot.bindings.map(binding => [binding.guildId, binding.other ?? null])).toEqual([["890000000000000001", true], ["900000000000000002", null], ["900000000000000001", null]]);
    await expect(api.botPages("bot_mochi", { guild: "890000000000000001", preview: false })).rejects.toMatchObject({ status: 403, code: "page_forbidden", message: "You no longer have access" });
    await expect(api.botPage("bot_mochi", "index", { guild: "890000000000000001", preview: false })).rejects.toMatchObject({ status: 403, code: "page_forbidden" });
    expect(await api.botPages("bot_mochi", live)).toHaveLength(2);
  });
});
