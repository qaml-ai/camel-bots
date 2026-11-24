import type { ActivityBot, ActivityBotsResponse, ActivityChooseResponse, ActivityNoBots, ActivitySessionResponse } from "@shared/activity";
import { PAGE_KIT } from "@shared/pages";
import type { BotPageSummary, BotPageView, PageScope } from "../pages";
import { ApiError } from "../types";
import { GUILDS, ME, PEBBLE_PICTURE } from "./db";

/**
 * The Discord Activity's server in mock mode (src/api/activity.ts on the real one): its session, the bots to pick
 * from and the one chosen, read from the page's address, so `activity.html?mock=seeded` runs without Discord.
 *
 * `?mockActivity=` says what Discord and the server answer:
 * - `member` (the default), `manager`, `owner`: mochi in Dice Goblins, with those rights;
 * - `picker`: no bot yet, three to pick from (mochi for a member, quizzy and pebble for a manager);
 * - `dm`: started in a DM; `none`: no bot here has a page for them (`none-manager`: and they run the server;
 *   `none-owner`, `none-owners`: their own one or two bots here have no page yet); `error`: the session is refused;
 * - `decline`: they close Discord's sign-in window.
 *
 * And: `mockActivityPage=<id>` (a button's page), `mockActivityMark=<id>` (the page the bot marked `activity`),
 * `mockActivityExpires=<seconds>` (how long a session lasts), `mockActivityRenew=fail` (renewing it is refused),
 * `mockActivityLocale=<Discord locale>`, `mockActivityBots=1` (one bot for them here: no Switch bot) and
 * `mockActivityStale` (pages need a newer build). `window.mockActivity` counts what reached it, for the tests.
 */
const params = new URLSearchParams(window.location.search);
export const mockActivityMode = params.get("mockActivity") ?? "member";
const pageParam = params.get("mockActivityPage");
const marked = params.get("mockActivityMark");
const expires = Number(params.get("mockActivityExpires")) || 60 * 60;
const renewFails = params.get("mockActivityRenew") === "fail";
const locale = params.get("mockActivityLocale") ?? "en-US";

const DICE_GOBLINS = GUILDS[1];
const rightsOf = (mode: string): ActivityBot["rights"] => (mode === "manager" ? "manager" : mode === "owner" ? "owner" : "member");
// Each way a bot is drawn: an emoji on its colour (mochi), a first letter (quizzy, an older node's answer), a picture.
const MOCHI: ActivityBot = { id: "bot_mochi", name: "mochi", avatarUrl: null, avatarEmoji: "🎲", avatarColor: null, rights: rightsOf(mockActivityMode) };
const PICKABLE: ActivityBot[] = [
  MOCHI,
  { id: "bot_quizzy", name: "quizzy", avatarUrl: null, rights: "manager" },
  { id: "bot_pebble", name: "Pebble", avatarUrl: PEBBLE_PICTURE, avatarEmoji: "🪨", avatarColor: "#3b82a0", rights: "manager" },
];
/** `mockActivityBots=1`: the server has only the session's bot for them, so no Switch bot. */
const oneBot = params.get("mockActivityBots") === "1";
/** `mockActivityStale`: every page needs a newer build than this one draws. */
const stale = params.has("mockActivityStale");

/** `none-…`: whether they run the server, and their own bots here with no page (src/api/activity.ts, `noBots`). */
const SHIFTS: ActivityBot = { id: "bot_shifts", name: "Shift Tracker", avatarUrl: null, avatarEmoji: "🕒", avatarColor: "#3b82a0", rights: "owner" };
const NO_BOTS: Record<string, ActivityNoBots> = {
  none: { manages: false, mine: [] },
  "none-manager": { manages: true, mine: [] },
  "none-owner": { manages: true, mine: [SHIFTS] },
  "none-owners": { manages: true, mine: [{ ...PICKABLE[2]!, rights: "owner" }, SHIFTS] },
};

/** What reached the mock server, read by e2e/activity.spec.ts. */
export interface MockActivityCalls { sessions: number; authorizations: number; authentications: number; links: string[]; bearers: string[] }
export const mockActivityCalls: MockActivityCalls = { sessions: 0, authorizations: 0, authentications: 0, links: [], bearers: [] };
(window as unknown as { mockActivity: MockActivityCalls }).mockActivity = mockActivityCalls;

/** The bot the session shows: set at the start, or once picked. */
let chosen: ActivityBot | null = ["member", "manager", "owner"].includes(mockActivityMode) ? MOCHI : null;

export const mockActivity = {
  session(code: string): ActivitySessionResponse {
    mockActivityCalls.sessions += 1;
    if (mockActivityMode === "error" || (renewFails && mockActivityCalls.sessions > 1)) throw new ApiError(403, "activity_refused", "This app can't open bots' pages.");
    if (!code) throw new ApiError(400, "invalid_request", "No code");
    const session = `mock-session-${mockActivityCalls.sessions}`;
    mockActivityCalls.bearers.push(session);
    const dm = mockActivityMode === "dm";
    return {
      session,
      expiresAt: new Date(Date.now() + expires * 1000).toISOString(),
      accessToken: `mock-access-${mockActivityCalls.sessions}`,
      user: { id: ME.id, name: ME.name, avatarUrl: null, locale },
      guild: dm ? null : { id: DICE_GOBLINS.id, name: DICE_GOBLINS.name, iconUrl: null },
      bot: chosen,
      page: chosen ? pageParam : null,
      empty: dm ? "dm" : NO_BOTS[mockActivityMode] ? "no_bots" : null,
      noBots: NO_BOTS[mockActivityMode] ?? null,
    };
  },
  bots(): ActivityBotsResponse {
    return { bots: oneBot ? [chosen ?? MOCHI] : PICKABLE };
  },
  choose(bot: string): ActivityChooseResponse {
    const found = PICKABLE.find(entry => entry.id === bot) ?? (chosen?.id === bot ? chosen : undefined);
    if (!found) throw new ApiError(404, "not_found", "That bot isn't here anymore.");
    chosen = found;
    return { bot: found, page: null };
  },
  /** The page routes behind the session (mock/index.ts): the chosen bot, as this person sees it. */
  pagesAt(scope: PageScope): { bot: string; viewer: "owner" | "guildAdmin" | "member" } {
    if (scope.preview || scope.as || scope.code) throw new ApiError(400, "invalid_request", "The Activity shows what is live only");
    if (!chosen) throw new ApiError(409, "no_bot", "Pick a bot first.");
    if (scope.guild !== null && scope.guild !== DICE_GOBLINS.id) throw new ApiError(403, "page_forbidden", "That isn't this Activity's server");
    return { bot: chosen.id, viewer: chosen.rights === "owner" ? "owner" : chosen.rights === "manager" ? "guildAdmin" : "member" };
  },
  /** The page list as the server sends it: with the bot's `activity` page marked. */
  marked(pages: BotPageSummary[]): BotPageSummary[] {
    return pages.map(page => (page.id === marked ? { ...page, activity: true as const } : page));
  },
  /** A page as the server sends it; with `mockActivityStale`, one of a kit newer than this build. */
  view(view: BotPageView): BotPageView {
    return stale ? { ...view, tree: { ...view.tree, kit: PAGE_KIT + 1 } } : view;
  },
};
