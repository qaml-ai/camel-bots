import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { isPageNode, resolveProps, resolvePath, type PageNode, type PageProp, type PageTree } from "@shared/pages";
import { controlsOf, firstState, listArgs } from "@/pages/discord/bot/page/controls";
import { fetchArgs } from "@/pages/discord/bot/page/host";
import type { Api } from "../contract";
import type { PageDataResult } from "../pages";
import { loadRecording, REPLAY_NAMES, replayNamesOf, type Recorded } from "./pages-replay";

// The recorded pages (`?mockPages=replay-<module>`, pages-replay.ts): each recording loads and its page opens on
// bot_mochi, and every fetch the renderer makes as the page opens, and in each Window for a row it opens from, has its
// recorded answer (computed here with the renderer's own functions, so the recorder's idea of them is held to these).
// Times move, a miss says so, presses answer their words, and a member gets neither the page nor its handlers.

const DAY = 86_400_000;
const live = { guild: "900000000000000002", preview: false };
const asMember = { guild: null, preview: true, as: "member" as const };
type Fetch = { name: string; args: Record<string, unknown> };

let api: Api;
/** The mock, fresh, with `module`'s recording on bot_mochi (`?mockPages=replay-<module>`), or every module's own with null (`replay`). */
async function load(module: string | null) {
  vi.resetModules();
  const stored = new Map<string, string>();
  const storage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); }, removeItem: (k: string) => { stored.delete(k); } };
  vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search: `?mock=seeded&fast&mockPages=${module === null ? "replay" : `replay-${module}`}` }, sessionStorage: storage, localStorage: storage });
  ({ mockApi: api } = await import("./index"));
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The Lists and Tables of a subtree, Windows left out, and its Windows by id. */
function partsOf(root: PageNode) {
  const lists: PageNode[] = [], windows = new Map<string, PageNode>();
  const visit = (node: PageNode, inWindow: boolean) => {
    if (node.t === "Window") {
      const id = node.p?.id;
      if (id && "lit" in id && typeof id.lit === "string") windows.set(id.lit, node);
      inWindow = true;
    }
    if (!inWindow && (node.t === "List" || node.t === "Table")) lists.push(node);
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child, inWindow);
    if (node.row) visit(node.row, inWindow);
  };
  visit(root, false);
  return { lists, windows };
}
/** Every `tree.data` index a subtree reads. */
function indexesIn(node: PageNode, into = new Set<number>()): Set<number> {
  const add = (prop: PageProp) => {
    if ("args" in prop) for (const value of Object.values(prop.args)) { if ("data" in value) into.add(value.data); }
    else if ("data" in prop) into.add(prop.data);
  };
  for (const prop of Object.values(node.p ?? {})) add(prop);
  for (const child of node.c ?? []) { if (isPageNode(child)) indexesIn(child, into); else add(child); }
  if (node.row) indexesIn(node.row, into);
  return into;
}
const ofIndex = (node: PageNode) => { const of = node.p?.of; return of && !("args" in of) && "data" in of ? { index: of.data, path: of.path } : null; };
/** A list's fetch as the renderer sends it at its first state (ControlledList: controls.tsx listArgs over the compiled args), or null without controls. */
function listFetch(tree: PageTree, list: PageNode, config: Record<string, unknown>, row?: unknown): Fetch | null {
  const of = ofIndex(list), controls = controlsOf(resolveProps(list, { config, row }));
  if (!of || !controls) return null;
  const args = fetchArgs(tree.data[of.index], { config, row }, listArgs(controls, firstState(controls)));
  return args ? { name: tree.data[of.index]!.name, args } : null;
}
/** What the page fetches as it opens: each data at its compiled args (useData without a row), each list with controls at its first state. */
function firstFetches(tree: PageTree, config: Record<string, unknown>): Fetch[] {
  const fetches = tree.data.flatMap(fetch => { const args = fetchArgs(fetch, { config }); return args ? [{ name: fetch.name, args }] : []; });
  for (const list of partsOf(tree.root).lists) { const fetch = listFetch(tree, list, config); if (fetch) fetches.push(fetch); }
  return fetches;
}
/** What a Window fetches for the row that opened it (WindowRowContext): its data with the row, its lists at their first state. */
function windowFetches(tree: PageTree, window: PageNode, row: unknown, config: Record<string, unknown>): Fetch[] {
  const fetches = [...indexesIn(window.row!)].flatMap(index => { const args = fetchArgs(tree.data[index], { config, row }); return args ? [{ name: tree.data[index]!.name, args }] : []; });
  for (const list of partsOf(window.row!).lists) { const fetch = listFetch(tree, list, config, row); if (fetch) fetches.push(fetch); }
  return fetches;
}
const values = (results: PageDataResult[]) => results.map((result, at) => {
  if (!result.ok) throw new Error(`fetch ${at}: ${result.error.status} ${result.error.message}`);
  return result.value;
});
/** Every number in a value that the mock moves as a time. */
const times = (value: unknown): number[] => typeof value === "number" ? (value >= 1.5e12 && value <= 2.5e12 ? [value] : [])
  : Array.isArray(value) ? value.flatMap(times) : value && typeof value === "object" ? Object.values(value).flatMap(times) : [];
/** A value with each time it holds moved by `by`. */
const shifted = (value: unknown, by: number): unknown => JSON.parse(JSON.stringify(value), (_key, one) => (typeof one === "number" && one >= 1.5e12 && one <= 2.5e12 ? one + by : one));
/** A value with its times left out, to compare answers served at another moment. */
const untimed = (value: unknown): unknown => JSON.parse(JSON.stringify(value), (_key, one) => (typeof one === "number" && one >= 1.5e12 && one <= 2.5e12 ? 0 : one));

// The mock reads a recording only when its page set needs one, so `replay` picks each module's own by name alone.
test("puts every module's own recorded page on bot_mochi under `replay`", async () => {
  const own = (await Promise.all(REPLAY_NAMES.map(loadRecording))).filter(replay => replay.name === replay.module).map(replay => replay.name);
  expect(own.length).toBeGreaterThan(0);
  expect(replayNamesOf("replay")).toEqual(expect.arrayContaining(own));
  await load(null);
  expect((await api.botPages("bot_mochi", live)).map(page => page.id)).toEqual(expect.arrayContaining(own));
});

describe.each(REPLAY_NAMES)("the recorded %s page", name => {
  // The recording as its file has it, for what the mock should answer (the mock reads its own copy).
  let replay: Recorded, module: string, base: boolean;
  beforeAll(async () => {
    replay = await loadRecording(name);
    module = replay.module;
    base = name === module;
  });

  test("is on bot_mochi as it compiled, and every fetch it makes as it opens, and in each Window for each row that opens one, answers without a miss", async () => {
    await load(name);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await api.botPages("bot_mochi", live)).map(page => page.id)).toContain(module);
    const view = await api.botPage("bot_mochi", module, live);
    expect(view.tree).toEqual(replay.tree);
    const ask = async (fetches: Fetch[]) => values(await api.botPageData("bot_mochi", { ...live, version: view.version, fetches }));
    const first = firstFetches(view.tree, view.config);
    expect(first.length).toBeGreaterThan(0);
    const answers = await ask(first);
    let windows = 0;
    const { lists, windows: byId } = partsOf(view.tree.root);
    for (const list of lists) {
      const opens = list.p?.opens, window = opens && "lit" in opens && typeof opens.lit === "string" ? byId.get(opens.lit) : undefined;
      const of = ofIndex(list);
      if (!window?.row || !of) continue;
      const shown = listFetch(view.tree, list, view.config) ?? { name: view.tree.data[of.index]!.name, args: fetchArgs(view.tree.data[of.index], { config: view.config })! };
      const rows = resolvePath(answers[first.findIndex(fetch => JSON.stringify(fetch) === JSON.stringify(shown))], of.path);
      expect(Array.isArray(rows), `${shown.name}'s rows`).toBe(true);
      for (const row of rows as unknown[]) {
        await ask(windowFetches(view.tree, window, row, view.config));
        windows++;
      }
    }
    expect(warn).not.toHaveBeenCalled();
    // Moderation's page opens windows from its lists: a recording of a page that has some must have rows for them.
    if (byId.size && base) expect(windows).toBeGreaterThan(0);
  });

  test("moves every time in an answer on by how long ago it was recorded, and nothing else", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: replay.recordedAt + 3 * DAY });
    await load(name);
    const answer = replay.answers.find(one => times(one.value).length > 0)!;
    // Some recordings hold no time at all (a log of words); moderation's does.
    if (!answer) return;
    const [served] = values(await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: answer.name, args: answer.args }] }));
    expect(times(served)).toEqual(times(answer.value).map(at => at + 3 * DAY));
    expect(shifted(served, -3 * DAY)).toEqual(answer.value);
  });

  test("answers a search, or a page nobody recorded, with page 1's answer, saying so once", async () => {
    await load(name);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A recording whose handlers all take no args (or no page) has no first page to stand in: nothing to check there.
    const paged = replay.answers.find(one => one.args.page === 1 && one.args.q === undefined);
    if (!paged) return;
    const searched = { name: paged.name, args: { ...paged.args, q: "nobody recorded this" } };
    const [found] = values(await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [searched, searched] }));
    expect(untimed(found)).toEqual(untimed(paged.value));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/^replay: no recording for /);
  });

  test("answers a fetch nothing was recorded for with the handler's empty answer, saying so once", async () => {
    await load(name);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A true miss: a handler none of whose recorded answers has args that are all among the asked ones (a handler
    // recorded with no args matches anything, as the subset test below shows), asked with args it never saw.
    const asked = { nothing: "recorded" };
    const handler = Object.keys(replay.empty).find(one => !replay.answers.some(answer => answer.name === one && Object.keys(answer.args).every(key => Object.hasOwn(asked, key) && answer.args[key] === asked[key as keyof typeof asked])));
    if (!handler) return;
    const miss = { name: handler, args: asked };
    const [empty] = values(await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [miss, miss] }));
    expect(empty).toEqual(replay.empty[handler]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/^replay: no recording for /);
  });

  test("answers a handler recorded with no args to any args, by the subset fallback, saying so once", async () => {
    await load(name);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bare = replay.answers.find(one => Object.keys(one.args).length === 0);
    if (!bare) return;
    const [served] = values(await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: bare.name, args: { nothing: "recorded" } }] }));
    expect(untimed(served)).toEqual(untimed(bare.value));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("answers a fetch with form values merged over recorded args by the most specific recorded answer whose args are among them (a live Message in a Form)", async () => {
    await load(name);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const keys = (one: { args: Record<string, unknown> }) => Object.keys(one.args).length;
    const richest = replay.answers.reduce((most, one) => (keys(one) > keys(most) ? one : most));
    const [served] = values(await api.botPageData("bot_mochi", { ...live, version: 1, fetches: [{ name: richest.name, args: { ...richest.args, formField: "typed in the form" } }] }));
    expect(untimed(served)).toEqual(untimed(richest.value));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("answers each recorded press with its words, and any other press of the page with Done.", async () => {
    await load(name);
    let n = 0;
    const press = async (method: string, args: Record<string, unknown>) => (await api.botPageCall("bot_mochi", { ...live, version: 1, id: `replay-${n++}`, method, args })).result;
    for (const recorded of replay.done) expect(await press(recorded.method, recorded.args)).toEqual({ done: recorded.done });
    const unpressed = replay.tree.methods.filter(method => !replay.done.some(one => one.method === method));
    for (const method of unpressed) expect(await press(method, {})).toEqual({ done: "Done." });
  });

  test("answers its pickers (channels, roles, people, emojis) with the recorded server's, so a recorded id shows its name", async () => {
    await load(name);
    const guild = "900000000000000002";
    expect(await api.serverBotChannels(guild, "bot_mochi")).toEqual(replay.server.channels);
    expect(await api.serverBotRoles(guild, "bot_mochi")).toEqual(replay.server.roles);
    expect(await api.serverBotEmojis(guild, "bot_mochi")).toEqual(replay.server.emojis);
    expect(await api.previewConfigTargets("bot_mochi")).toMatchObject({ channels: replay.server.channels, roles: replay.server.roles, members: replay.server.members });
    const person = replay.server.members[0]!;
    expect(await api.serverBotMembers(guild, "bot_mochi", person.id)).toEqual([person]);
    expect(await api.serverBotMembers(guild, "bot_mochi", person.name.slice(0, 2))).toContainEqual(person);
    expect(await api.serverBotMembers(guild, "bot_mochi", "")).toEqual([]);
  });

  test("is neither listed for nor answered to a member, as its access says", async () => {
    await load(name);
    const pages = await api.botPages("bot_mochi", asMember);
    expect(pages.map(page => page.id).includes(module)).toBe(replay.tree.access === "member");
    const admin = Object.entries(replay.access.data).find(([, access]) => access !== "member");
    if (admin) {
      const [result] = await api.botPageData("bot_mochi", { ...asMember, version: 2, fetches: [{ name: admin[0], args: {} }] });
      expect(result).toMatchObject({ ok: false, error: { status: 403 } });
    }
    const method = Object.entries(replay.access.methods).find(([, access]) => access !== "member");
    if (method) await expect(api.botPageCall("bot_mochi", { ...asMember, version: 2, id: "replay-member", method: method[0], args: {} })).rejects.toMatchObject({ status: 403 });
  });
});
