import { isPageNode, prunePage, type PageNode, type PageTree, type PageViewer } from "@shared/pages";
import { ApiError } from "../types";
import type { BotPageSummary, BotPageView, PageCallRequest, PageCallResponse, PageDataRequest, PageDataResult, PageScope } from "../pages";
import { isKit2Data, isKit2Method, KIT2_ACCESS, kit2Book, kit2Call, kit2Data, type Kit2Book } from "./pages-kit2";
import { KIT2_TREES, MODERATION_TREE } from "./pages-kit2-trees";
import { isTemplateData, isTemplateMethod, templateBook, templateCall, templateData, templateMode, type ModBook } from "./pages-template";
import { TEMPLATE_MODERATION_TREE } from "./pages-template-trees";
import { GIVEAWAYS_TREE, isKit3Data, isKit3Method, KIT3_ACCESS, kit3Book, kit3Call, kit3Data, type Kit3Book } from "./pages-kit3-forms";
import { isKit3Data as isKit3PartsData, isKit3Method as isKit3PartsMethod, KIT3_ACCESS as KIT3_PARTS_ACCESS, kit3Data as kit3PartsData, KIT3_TREES } from "./pages-kit3";
import { LEADERBOARD_TREE, TICKETS_TREE } from "./pages-trees";
import { isKit4PartsData, isKit4PartsMethod, KIT4_PARTS_ACCESS, kit4PartsBook, kit4PartsCall, kit4PartsData, KIT4_PARTS_TREES, type Kit4PartsBook } from "./pages-kit4-parts";
import { isKit4FormsData, isKit4FormsMethod, KIT4_FORMS_ACCESS, KIT4_FORMS_TREES, kit4FormsCall, kit4FormsData, resetKit4Forms } from "./pages-kit4-forms";
import { isKit5Data, isKit5Method, KIT5_ACCESS, KIT5_PICTURE_HOST, KIT5_TREES, kit5Call, kit5Data, kit5PictureLinks, kit5PicturesOff, resetKit5 } from "./pages-kit5";
import { isReplaySet, loadReplays, replayAccess, replayCall, replayData, replayTrees } from "./pages-replay";

/**
 * The pages routes, imitated (docs/design/pages.md §3–§4): bot_mochi has the doc's two example pages (the leaderboard
 * and the tickets), every other bot the generated one that shows only its Settings. The owner sees the whole tree.
 * bot_mochi's draft has one page more (Game night), which no server has yet and which only its owner opens.
 *
 * Live and preview keep separate data, as the server's do. `?pagesFail=top` (or `week`, a comma list) makes those
 * data fail the way a throwing handler does, and `?pagesFail=*` every one, for the error states.
 *
 * `?pagesDraft=broken`: the draft has a problem, so the preview's list, pages and data answer 400 as the server's do.
 * `?pagesDraft=gaps`: mochi's draft leaderboard changed (the list says so too: its `sourceHash` moved) and now shows a
 * number and a table column its data has nothing for.
 */

const ITEM_ACCESS = {
  data: { top: "member", week: "member", stats: "guildAdmin", openTickets: "guildAdmin", followups: "guildAdmin", followups_waiting: "guildAdmin", followups_strikes: "guildAdmin", ...KIT2_ACCESS.data, ...KIT3_ACCESS.data, ...KIT3_PARTS_ACCESS.data, ...KIT4_PARTS_ACCESS.data, ...KIT4_FORMS_ACCESS.data, ...KIT5_ACCESS.data },
  methods: { resetWeek: "guildAdmin", close: "guildAdmin", followup_note: "guildAdmin", followup_done: "guildAdmin", followup_strike: "guildAdmin", followup_ban: "guildAdmin", followup_clear: "guildAdmin", ...KIT2_ACCESS.methods, ...KIT3_ACCESS.methods, ...KIT3_PARTS_ACCESS.methods, ...KIT4_PARTS_ACCESS.methods, ...KIT4_FORMS_ACCESS.methods, ...KIT5_ACCESS.methods },
} as const;

/**
 * Kit 2's pages (pages-kit2.ts), on bot_mochi beside its own: `?mockPages=kit2` adds the moderation page of the kit's
 * spec (1,240 cases, 300 people, a raid on, a ban that the bot refuses), `?mockPages=fixtures` every page of
 * tests/fixtures/pages/kit2 too, and the Follow-ups page (`FOLLOW_UPS`). `?mockPages=template` adds the moderation
 * template's own page instead (pages-template.ts: templates/lib/moderation/page.tsx, answered as its handlers answer;
 * `?mockMod=empty,noban,long` for a new server, a viewer without Ban Members and a record of two pages).
 * `?mockPages=replay-<module>` (`replay` for all) adds a module's page with its real handlers' recorded answers
 * (pages-replay.ts). Kept for the tab, so moving around the app keeps them.
 */
type KitPages = "kit2" | "fixtures" | "kit3" | "kit4-parts" | "kit4-forms" | "template" | "kit5" | `replay${string}`;
const KIT_PAGES: readonly string[] = ["kit2", "fixtures", "kit3", "kit4-parts", "kit4-forms", "template", "kit5"];
export function kitPages(): KitPages | null {
  const asked = new URLSearchParams(globalThis.window?.location?.search ?? "").get("mockPages");
  const known = (kept: string | null) => (kept && (KIT_PAGES.includes(kept) || isReplaySet(kept)) ? kept as KitPages : null);
  try {
    if (asked) globalThis.sessionStorage?.setItem("mockPages", asked);
    return known(asked ?? globalThis.sessionStorage?.getItem("mockPages") ?? null);
  } catch {
    return known(asked);
  }
}
/**
 * Reads the recorded pages the current set shows (pages-replay.ts loadReplays), once: every async mock API function
 * that reaches mockPages or mockPageFile awaits this first, since they look the recordings up synchronously.
 */
export const mockPagesReady = (): Promise<void> => loadReplays(kitPages());
/** `?mockMod=`, as the mock loaded. */
const TEMPLATE_MODE = templateMode();

const MINUTE = 60_000;
interface Ticket { id: string; title: string; user_id: string; opened_at: number; channel_id: string }
/** A member on the Follow-ups page: `order` puts the one with the latest note first. */
interface FollowUp { id: string; name: string; order: number; note: string | null }
/** A strike on the Follow-ups page. Its `id` repeats on purpose (a maker's slip): it is the member's id, not the strike's. */
interface Strike { id: string; name: string; case: number }
interface Book {
  scores: Array<{ user_id: string; points: number }>;
  tickets: Ticket[];
  /** Calls already answered, by id: a repeat gets the same answer and runs nothing. */
  calls: Map<string, PageCallResponse>;
  closedToday: number;
  /** The Follow-ups page's members, and the one waiting. */
  followUps: FollowUp[];
  waiting: Array<{ id: string; name: string }>;
  /** The Follow-ups page's strikes, newest first. */
  strikes: Strike[];
  /** Kit 2's pages' data. */
  kit2: Kit2Book;
  /** The moderation template's rows, made when its page is first read. */
  template: ModBook | null;
  /** Kit 3's Giveaways page's. */
  kit3: Kit3Book;
  /** Kit 4's display parts' pages' (`?mockPages=kit4-parts`). */
  kit4Parts: Kit4PartsBook;
}

// `user_id` holds what the server sends for Text/Table `format="user"`: it has already swapped the id for @name.
const fresh = (preview: boolean, now = Date.now()): Book => ({
  scores: preview
    ? [{ user_id: "@rowan", points: 12 }]
    : [{ user_id: "@mika", points: 148 }, { user_id: "@rowan", points: 121 }, { user_id: "@ada", points: 97 }, { user_id: "@<b>sneaky</b>", points: 64 }, { user_id: "@noor", points: 30 }],
  tickets: preview ? [] : [
    { id: "t-101", title: "Can't see the #rules channel", user_id: "@mika", opened_at: now - 25 * MINUTE, channel_id: "1" },
    { id: "t-102", title: "Role <i>missing</i> after verifying", user_id: "@ada", opened_at: now - 3 * 60 * MINUTE, channel_id: "2" },
    { id: "t-103", title: "Ban appeal", user_id: "@noor", opened_at: now - 26 * 60 * MINUTE, channel_id: "3" },
  ],
  calls: new Map(),
  closedToday: 4,
  followUps: ["Ada", "Bex", "Cal", "Dax", "Eli", "Fern", "Gus"].map((name, index) => ({ id: `m-${index + 1}`, name, order: 7 - index, note: null })),
  waiting: [{ id: "w-1", name: "Hana" }],
  strikes: [{ id: "u-7", name: "Jo", case: 41 }, { id: "u-7", name: "Lu", case: 40 }],
  kit2: kit2Book(now),
  template: null,
  kit3: kit3Book(now),
  kit4Parts: kit4PartsBook(now),
});
const books = { live: fresh(false), preview: fresh(true) };
const bookOf = (preview: boolean) => (preview ? books.preview : books.live);
const templateOf = (book: Book) => (book.template ??= templateBook(Date.now(), TEMPLATE_MODE));

/** What the server tells a tab from before kits on a page that needs one: an ordinary Text, as the compiler writes one. */
const RELOAD_LINE: PageNode = { t: "Text", p: {}, c: [{ lit: "Reload this tab to see the whole page." }] };

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const SETTINGS_ONLY: PageTree = {
  v: 1, id: "index", title: { lit: "Settings" }, access: "guildAdmin", refresh: "off", data: [], methods: [], configKeys: [], sourceHash: "mock-generated",
  root: { t: "Page", p: { title: { lit: "Settings" } }, c: [{ t: "Settings" }] },
};

/**
 * A page that is only in bot_mochi's draft: its preview has it, and no server does until the draft is published. It is
 * the owner's own ("Only you"), so the draft looked at as a server admin differs from the owner's view of it.
 */
const GAME_NIGHT: PageTree = {
  v: 1, id: "game-night", title: { lit: "Game night" }, access: "owner", refresh: "off", data: [], methods: [], configKeys: [], sourceHash: "mock-game-night",
  root: { t: "Page", p: { title: { lit: "Game night" }, access: { lit: "owner" } }, c: [{ t: "Text", p: {}, c: [{ lit: "Pick a night, and mochi posts the sign-up in your server." }] }] },
};

/**
 * A test page, not one of the fixtures (`?mockPages=fixtures&page=follow-ups`), for rows keyed by who they are and the
 * focus after a window (e2e/discord-bot-page.spec.ts): members three to a page, each row with a form for a note, and a
 * note puts its member first; a list of one whose window's Done takes its row out, which leaves it empty; and strikes
 * whose rows repeat an id (a maker's slip), each with a Ban window, where "Add strike" puts one more with that id at the
 * top. "Clear every strike from this list" asks in a confirm whose action's words are too long for half its line.
 */
const FOLLOW_UPS: PageTree = {
  v: 1, kit: 2, id: "follow-ups", title: { lit: "Follow-ups" }, access: "guildAdmin", refresh: "live",
  data: [{ name: "followups", args: { page: { lit: 1 }, limit: { lit: 3 } } }, { name: "followups_waiting", args: {} }, { name: "followups_strikes", args: {} }],
  methods: ["followup_note", "followup_done", "followup_strike", "followup_ban", "followup_clear"], configKeys: [], sourceHash: "mock-follow-ups",
  root: { t: "Page", p: { title: { lit: "Follow-ups" }, access: { lit: "guildAdmin" } }, c: [
    { t: "Section", p: { title: { lit: "Members" } }, c: [
      { t: "List", p: { of: { data: 0, path: ["rows"] }, paged: { lit: true }, limit: { lit: 3 }, empty: { lit: "Nobody yet" } }, row: { t: "Section", p: {}, c: [
        { t: "Text", p: {}, c: [{ row: ["name"] }] },
        { t: "Text", p: { size: { lit: "sm" }, tone: { lit: "muted" } }, c: [{ row: ["last_line"] }] },
        { t: "Form", p: { action: { lit: "followup_note" }, args: { args: { id: { row: ["id"] } } }, submit: { lit: "Add" } }, c: [
          { t: "Field", p: { name: { lit: "note" }, label: { lit: "Note" }, type: { lit: "text" } } },
        ] },
      ] } },
    ] },
    { t: "Section", p: { title: { lit: "Waiting" } }, c: [
      { t: "List", p: { of: { data: 1, path: [] }, opens: { lit: "waiting" }, empty: { lit: "Nobody waiting" } }, row: { t: "Text", p: {}, c: [{ row: ["name"] }] } },
    ] },
    { t: "Section", p: { title: { lit: "Strikes" } }, c: [
      { t: "Button", p: { action: { lit: "followup_strike" }, label: { lit: "Add strike" } } },
      { t: "Button", p: { action: { lit: "followup_clear" }, label: { lit: "Clear every strike from this list" }, confirm: { lit: "Every strike on this list goes." } } },
      { t: "List", p: { of: { data: 2, path: [] }, empty: { lit: "No strikes" } }, row: { t: "Section", p: {}, c: [
        { t: "Text", p: {}, c: [{ row: ["name"] }, { lit: " · case " }, { row: ["case"] }] },
        { t: "Button", p: { action: { lit: "followup_ban" }, label: { lit: "Ban" }, tone: { lit: "danger" }, confirm: { lit: "They can't join again." }, args: { args: { member: { row: ["id"] }, case: { row: ["case"] } } } }, c: [
          { t: "Text", p: { title: { lit: true } }, c: [{ lit: "Ban " }, { row: ["name"] }, { lit: "?" }] },
        ] },
      ] } },
    ] },
    { t: "Window", p: { id: { lit: "waiting" }, title: { lit: "Waiting" } }, row: { t: "Section", p: {}, c: [
      { t: "Text", p: { title: { lit: true } }, c: [{ row: ["name"] }] },
      { t: "Button", p: { action: { lit: "followup_done" }, label: { lit: "Done" }, args: { args: { id: { row: ["id"] } } } } },
    ] } },
  ] },
};

// The activity fixture uses real page rows for the preview and for the pages they open.
let activityExamples = false;
export function setActivityExamplePages(enabled: boolean) { activityExamples = enabled; }
const memberGiveaways: PageTree = {
  ...SETTINGS_ONLY, id: "giveaways", title: { lit: "Giveaways" }, access: "member", sourceHash: "mock-member-giveaways",
  root: { t: "Page", p: { title: { lit: "Giveaways" } }, c: [{ t: "Text", p: {}, c: [{ lit: "No giveaways yet." }] }] },
};

/** The pages a bot has: its live ones, or (`preview`) its draft's. */
function pagesOf(bot: string, preview = false): Array<{ id: string; title: string; tree: PageTree }> {
  if (activityExamples && (bot === "bot_juniper" || bot === "bot_mochi")) {
    return [
      { id: "index", title: "Leaderboard", tree: LEADERBOARD_TREE },
      ...(bot === "bot_mochi" ? [{ id: "giveaways", title: "Giveaways", tree: memberGiveaways }] : []),
      { id: "settings", title: "Settings", tree: SETTINGS_ONLY },
    ];
  }
  if (bot !== "bot_mochi" && bot !== "b00000000000000aa") return [{ id: "index", title: "Settings", tree: SETTINGS_ONLY }];
  const kit = kitPages();
  const added = kit === "fixtures" ? [...KIT2_TREES, FOLLOW_UPS] : kit === "kit2" ? [MODERATION_TREE] : kit === "kit3" ? [GIVEAWAYS_TREE, ...KIT3_TREES]
    : kit === "kit4-parts" ? [...KIT4_PARTS_TREES] : kit === "kit4-forms" ? [...KIT4_FORMS_TREES] : kit === "template" ? [TEMPLATE_MODERATION_TREE] : kit === "kit5" ? [...KIT5_TREES] : replayTrees(kit);
  const pages = [
    { id: "index", title: "Leaderboard", tree: LEADERBOARD_TREE },
    { id: "tickets", title: "Tickets", tree: TICKETS_TREE },
    ...(preview ? [{ id: "game-night", title: "Game night", tree: GAME_NIGHT }] : []),
    ...added.map(tree => ({ id: tree.id, title: "lit" in tree.title ? String(tree.title.lit) : tree.id, tree })),
  ];
  // As the server sorts them (src/api/pages.ts): a given order low first, index counting as 0, then the rest by file.
  const rank = (page: { id: string; tree: PageTree }) => page.tree.order ?? (page.id === "index" ? 0 : Infinity);
  return added.length ? pages.map((page, at) => ({ page, at })).sort((a, b) => rank(a.page) - rank(b.page) || (rank(a.page) === Infinity ? a.page.id.localeCompare(b.page.id) : a.at - b.at)).map(({ page }) => page) : pages;
}

/**
 * The page file the mock camel-builder changes when it is asked about a bot's dashboard: the page `asked` names, else
 * the first one. Only a page the bot wrote itself has a file: the Settings page a bot is given has none (null).
 */
export async function mockPageFile(bot: string, asked = ""): Promise<string | null> {
  await mockPagesReady();
  const own = pagesOf(bot, true).filter(({ tree }) => tree !== SETTINGS_ONLY);
  const named = own.find(({ title }) => asked.toLowerCase().includes(title.toLowerCase())) ?? own[0];
  return named ? `/bot/ui/${named.id}.tsx` : null;
}

/** The version a page's data and calls are for; a request for another is `409 version_changed`. */
export const MOCK_PAGE_VERSION = { live: 1, preview: 2 };
const versionOf = (preview: boolean) => (preview ? MOCK_PAGE_VERSION.preview : MOCK_PAGE_VERSION.live);

function failing(name: string): boolean {
  const wanted = new URLSearchParams(globalThis.window?.location?.search ?? "").get("pagesFail");
  if (!wanted) return false;
  return wanted === "*" || wanted.split(",").includes(name);
}

const draftIs = (state: "broken" | "gaps"): boolean => new URLSearchParams(globalThis.window?.location?.search ?? "").get("pagesDraft") === state;

function checkDraft(preview: boolean) {
  if (preview && draftIs("broken")) throw new ApiError(400, "invalid_request", "Fix the draft before opening its preview");
}

/** The leaderboard after a change to its file: one more number and one more column, neither in the bot's data. */
function withGaps(page: PageTree): PageTree {
  const tree = structuredClone(page);
  const visit = (node: PageNode) => {
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child);
    if (node.t === "Section" && node.c?.some(child => isPageNode(child) && child.t === "Stat")) node.c.push({ t: "Stat", p: { label: { lit: "Best streak" }, value: { data: 0, path: ["bestStreak"] } } });
    const columns = node.t === "Table" ? node.p?.columns : undefined;
    if (columns && "lit" in columns && Array.isArray(columns.lit)) columns.lit.push({ key: "nat20s", label: "Natural 20s" });
  };
  visit(tree.root);
  return { ...tree, sourceHash: "mock-leaderboard-gaps" };
}

/** A page as a scope has it: the draft's leaderboard is the changed one under `?pagesDraft=gaps`. */
const treeIn = (tree: PageTree, preview: boolean): PageTree => (preview && tree === LEADERBOARD_TREE && draftIs("gaps") ? withGaps(tree) : tree);

function dataOf(book: Book, name: string, args: Record<string, unknown>, viewer: PageViewer): unknown {
  if (failing(name)) throw new ApiError(500, "handler_error", `Error in data "${name}": Cannot read properties of undefined (reading 'guild')`);
  if (kitPages() === "template" && isTemplateData(name)) return templateData(templateOf(book), name, args, viewer);
  if (isKit2Data(name)) return kit2Data(book.kit2, name, args, viewer);
  if (isKit3Data(name)) return kit3Data(book.kit3, name);
  switch (name) {
    case "week": {
      const players = book.scores.length;
      const total = book.scores.reduce((sum, row) => sum + row.points, 0);
      return { players, total, days: players ? DAYS.map((day, index) => ({ day, points: Math.round((total / 7) * (0.4 + ((index * 5) % 7) / 6)) })) : [] };
    }
    case "top": {
      const limit = typeof args.limit === "number" ? args.limit : 10;
      return [...book.scores].sort((a, b) => b.points - a.points).slice(0, limit);
    }
    case "stats": return { open: book.tickets.length, closedToday: book.closedToday, medianCloseMs: 47 * MINUTE };
    case "openTickets": return book.tickets;
    case "followups": {
      const limit = typeof args.limit === "number" ? args.limit : 3, page = typeof args.page === "number" ? args.page : 1;
      const rows = [...book.followUps].sort((a, b) => b.order - a.order)
        .map(({ id, name, note }) => ({ id, name, last_line: note === null ? "No notes yet" : `Last note: ${note}` }));
      return { rows: rows.slice((page - 1) * limit, page * limit), total: rows.length };
    }
    case "followups_waiting": return book.waiting;
    case "followups_strikes": return book.strikes;
    default: throw new ApiError(404, "not_found", `No data named "${name}"`);
  }
}

/**
 * For tests: every method call that reaches the mock, a repeated call id included (`window.mockCalls.pageCall`, as
 * db.ts counts others). A repeat changes nothing here, so only this count shows that one went out.
 */
function countPageCall() {
  const page = globalThis.window as unknown as { mockCalls?: Record<string, number> } | undefined;
  if (!page) return;
  const calls = (page.mockCalls ??= {});
  calls.pageCall = (calls.pageCall ?? 0) + 1;
}

function checkVersion(scope: PageScope, version: number) {
  if (version !== versionOf(scope.preview)) throw new ApiError(409, "version_changed", "This page was updated. Reload");
}

export const mockPages = {
  list(bot: string, viewer: PageViewer = "owner", preview = false): BotPageSummary[] {
    checkDraft(preview);
    return pagesOf(bot, preview).filter(({ tree }) => prunePage(tree, viewer, replayAccess(kitPages(), ITEM_ACCESS)))
      .map(({ id, title, tree }) => ({ id, title, access: tree.access, sourceHash: treeIn(tree, preview).sourceHash, ...(tree === SETTINGS_ONLY ? { generated: true } : {}) }));
  },
  /**
   * `knowsKits`: the tab says which kit it draws, as every page request of this build does (`kit=` and PAGE_KIT). One that does not
   * is from before kits, and a page that needs a newer kit starts with the server's line asking it to reload
   * (src/api/page-routes.ts, `RELOAD_LINE`).
   */
  page(bot: string, id: string, scope: PageScope, viewer: PageViewer = "owner", knowsKits = false): BotPageView {
    checkDraft(scope.preview);
    const found = pagesOf(bot, scope.preview).find(page => page.id === id);
    // As the server does: a page this person may not open answers as one that isn't there.
    const pruned = found ? prunePage(treeIn(found.tree, scope.preview), viewer, replayAccess(kitPages(), ITEM_ACCESS)) : null;
    if (!found || !pruned) throw new ApiError(404, "not_found", "That page isn't here anymore.");
    const tree = !knowsKits && (pruned.kit ?? 1) > 1 ? { ...pruned, root: { ...pruned.root, c: [RELOAD_LINE, ...(pruned.root.c ?? [])] } } : pruned;
    return {
      tree: structuredClone(tree), version: versionOf(scope.preview), config: { weekStart: "mon" },
      // Kit 5: where the server's pictures' signed links are; `?mockPictures=off`, uploads off (no bucket yet).
      pictureHost: KIT5_PICTURE_HOST, ...(kit5PicturesOff() ? { pictures: false } : {}),
      // The checker's warning is about a page somebody wrote: the generated Settings page has none.
      ...(scope.preview && found.tree !== SETTINGS_ONLY ? { warnings: ['ui/index.tsx: "rank" isn\'t a field of bot.data("top") (fields: user_id, points)'] } : {}),
    };
  },
  data(request: PageDataRequest, viewer: PageViewer = "owner"): PageDataResult[] {
    checkDraft(request.preview);
    checkVersion(request, request.version);
    const book = bookOf(request.preview);
    return request.fetches.map((fetch): PageDataResult => {
      try {
        // A recorded page's handlers answer as recorded (pages-replay.ts); a member asking for a manager's gets 403.
        const replayed = failing(fetch.name) ? undefined : replayData(kitPages(), fetch.name, fetch.args, viewer);
        if (replayed) return { ok: true, ...replayed };
        if (viewer === "member" && !["top", "week"].includes(fetch.name) && !isKit2Data(fetch.name) && !isKit3Data(fetch.name) && !isKit3PartsData(fetch.name)) throw new ApiError(403, "forbidden", "You no longer have access");
        // Kit 4's parts: answers with the server's names for the ids in them (`mentions`).
        if (isKit4PartsData(fetch.name) && !failing(fetch.name)) {
          const { value, mentions } = kit4PartsData(book.kit4Parts, fetch.name, Date.now(), fetch.args);
          return { ok: true, value: structuredClone(value), ...(mentions ? { mentions } : {}) };
        }
        // Kit 3: an answer with messages names the ids in them (`mentions`), as the server's does.
        if (isKit3PartsData(fetch.name) && !failing(fetch.name)) {
          const { value, mentions } = kit3PartsData(fetch.name, viewer, Date.now(), fetch.args);
          return { ok: true, value, ...(mentions ? { mentions } : {}) };
        }
        // Kit 4's form pages: the live preview's message, built from its args as the bot would post it.
        if (isKit4FormsData(fetch.name) && !failing(fetch.name)) {
          if (viewer === "member") throw new ApiError(403, "forbidden", "You no longer have access");
          const { value, mentions } = kit4FormsData(fetch.name, fetch.args);
          return { ok: true, value, ...(mentions ? { mentions } : {}) };
        }
        // Kit 5's pages: second actions, windows over windows.
        if (isKit5Data(fetch.name) && !failing(fetch.name)) {
          if (viewer === "member") throw new ApiError(403, "forbidden", "You no longer have access");
          const { value, mentions } = kit5Data(fetch.name, fetch.args);
          // Kit 5: and the signed links for the server's pictures in it, as the server adds them.
          const pictures = kit5PictureLinks(value, fetch.name);
          return { ok: true, value: structuredClone(value), ...(mentions ? { mentions } : {}), ...(pictures ? { pictures } : {}) };
        }
        return { ok: true, value: structuredClone(dataOf(book, fetch.name, fetch.args, viewer)) };
      } catch (error) {
        const e = error instanceof ApiError ? error : new ApiError(500, "handler_error", String(error));
        // As the server does: what the bot's code said, and its run, go to the owner's own view. Anyone else (a server
        // admin, a member, the owner looking as one) gets the plain sentence.
        // The bot's own no is its words for whoever asked (`refused`, src/api/page-routes.ts).
        if (viewer !== "owner") return { ok: false, error: { status: e.status, code: e.code, message: e.code === "handler_error" ? "Couldn't load this. Try again." : e.message } };
        if (e.code === "refused") return { ok: false, error: { status: 400, code: "refused", message: e.message } };
        return { ok: false, error: { status: e.status, code: e.code, message: e.message, runId: "run_mock_7f3a" } };
      }
    });
  },
  call(bot: string, request: PageCallRequest, viewer: PageViewer = "owner"): PageCallResponse {
    countPageCall();
    checkDraft(request.preview);
    checkVersion(request, request.version);
    const replayed = replayCall(kitPages(), request.method, request.args, viewer);
    if (replayed) return { ok: true, result: replayed };
    if (viewer === "member" && !isKit2Method(request.method) && !isKit3Method(request.method) && !isKit3PartsMethod(request.method) && !isKit4FormsMethod(request.method)) throw new ApiError(403, "forbidden", "You no longer have access");
    const book = bookOf(request.preview);
    const done = book.calls.get(request.id);
    if (done) return done;
    let result: unknown;
    // A kit 2 method that says no throws its words (400 refused) and keeps no answer: nothing changed. So does the
    // moderation template's.
    if (kitPages() === "template" && isTemplateMethod(request.method)) result = templateCall(templateOf(book), request.method, request.args, viewer);
    else if (isKit2Method(request.method)) result = kit2Call(book.kit2, request.method, request.args, viewer);
    // Kit 3's: a pick that isn't the server's is 400 field_invalid, and the method never runs.
    else if (isKit3Method(request.method)) result = kit3Call(book.kit3, request.method, request.args, viewer, request);
    else if (isKit3PartsMethod(request.method)) result = { ok: true };
    else if (isKit4PartsMethod(request.method)) result = kit4PartsCall(book.kit4Parts, request.method, request.args, viewer);
    // Kit 4's forms: a cell that isn't right is 400 field_invalid with its path (`questions.1.label`), and the method never runs.
    else if (isKit4FormsMethod(request.method)) result = kit4FormsCall(request.method, request.args, viewer, request);
    else if (isKit5Method(request.method)) result = kit5Call(request.method, request.args, viewer);
    else if ((bot === "bot_mochi" || bot === "b00000000000000aa") && request.method === "resetWeek") {
      book.scores = [];
      result = { ok: true };
    } else if ((bot === "bot_mochi" || bot === "b00000000000000aa") && request.method === "close") {
      if (typeof request.args.id !== "string") throw new ApiError(400, "invalid_request", 'close: "id" must be a string');
      if (!book.tickets.some(ticket => ticket.id === request.args.id)) throw new ApiError(404, "not_found", `No open ticket ${request.args.id}`);
      book.tickets = book.tickets.filter(ticket => ticket.id !== request.args.id);
      book.closedToday += 1;
      result = { ok: true };
    } else if ((bot === "bot_mochi" || bot === "b00000000000000aa") && request.method === "followup_note") {
      const member = book.followUps.find(one => one.id === request.args.id);
      if (!member) throw new ApiError(404, "not_found", `No member ${String(request.args.id)}`);
      member.note = typeof request.args.note === "string" && request.args.note ? request.args.note : "(empty)";
      member.order = Math.max(...book.followUps.map(one => one.order)) + 1;
      result = { ok: true };
    } else if ((bot === "bot_mochi" || bot === "b00000000000000aa") && request.method === "followup_done") {
      book.waiting = book.waiting.filter(one => one.id !== request.args.id);
      result = { ok: true };
    } else if ((bot === "bot_mochi" || bot === "b00000000000000aa") && request.method === "followup_strike") {
      book.strikes = [{ id: "u-7", name: "Kit", case: Math.max(0, ...book.strikes.map(one => one.case)) + 1 }, ...book.strikes];
      result = { ok: true };
    } else if ((bot === "bot_mochi" || bot === "b00000000000000aa") && request.method === "followup_ban") {
      // The strike the window was for, by its case: what the method got shows in which row leaves.
      if (!book.strikes.some(one => one.case === request.args.case)) throw new ApiError(404, "not_found", `No case ${String(request.args.case)}`);
      book.strikes = book.strikes.filter(one => one.case !== request.args.case);
      result = { ok: true };
    } else if ((bot === "bot_mochi" || bot === "b00000000000000aa") && request.method === "followup_clear") {
      book.strikes = [];
      result = { ok: true };
    } else throw new ApiError(404, "not_found", `No method named "${request.method}"`);
    const answer: PageCallResponse = { ok: true, result };
    book.calls.set(request.id, answer);
    return answer;
  },
  /** For tests: back to the starting data. */
  reset() {
    books.live = fresh(false);
    books.preview = fresh(true);
    resetKit4Forms();
    resetKit5();
  },
};
