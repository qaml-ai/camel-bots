/**
 * Discord Activities: a bot's pages shown inside Discord (docs/design/pages.md §5). The contract between the server
 * (src/api/activity.ts), Discord's interactions (src/discord) and the shell (web/src/activity). Types only, plus the
 * few constants both sides need.
 *
 * The shell runs at https://<app id>.discordsays.com. Discord's proxy maps `/` there to bots.camelai.com/activity, so
 * the shell asks for `/api/session` and our server answers it at `/activity/api/session`. Opened straight from
 * bots.camelai.com/activity (tests, the mock), the shell adds the `/activity` itself (`activityBase`).
 */
import type { PageRights } from "./bot-ui.ts";

/**
 * A bot's "open in Discord" button: custom_id `act:<bot>:<page>`, the page empty for the bot's first page. Only
 * src/discord/validate.ts makes one (a bot asks with `{ type: "button", activity: true, page? }`), and the node answers
 * its press itself with LAUNCH_ACTIVITY before any bot code runs.
 */
export const ACTIVITY_BUTTON_PREFIX = "act:";
/** How long a press stays the presser's choice for the next Activity they start in that channel. */
export const ACTIVITY_LAUNCH_MS = 5 * 60_000;
/** How long a shell's bearer works. Renewing it is a new `authorize` with `prompt: "none"` and a new session. */
export const ACTIVITY_SESSION_MS = 60 * 60_000;
/** The OAuth scopes the shell asks for: who the person is, and their servers with their permissions (page rights). */
export const ACTIVITY_SCOPES = ["identify", "guilds"] as const;

/** The path prefix of our Activity routes as seen from the shell: none inside Discord (its proxy adds it). */
export function activityBase(hostname: string): "" | "/activity" {
  return hostname === "discordsays.com" || hostname.endsWith(".discordsays.com") ? "" : "/activity";
}

/** A bot the Activity can show, as the person sees it. */
export interface ActivityBot {
  id: string;
  name: string;
  avatarUrl: string | null;
  /**
   * For a bot with no picture: its emoji and the colour behind it (#rrggbb; null: the emoji's own), as the web shows
   * it. Optional for deploy safety.
   */
  avatarEmoji?: string | null;
  avatarColor?: string | null;
  rights: PageRights;
}

/** Why the Activity has nothing to show. */
export type ActivityEmpty =
  /** Started in a DM or a group DM: pages belong to a server. */
  | "dm"
  /** No bot in this server has a page this person may open. */
  | "no_bots";

/**
 * With `empty: "no_bots"`: what the shell may say to point the person somewhere, from what the session already read.
 * Nothing about anyone else: no other person's bots, names or counts.
 */
export interface ActivityNoBots {
  /** They manage this server (its owner, Administrator or Manage Server), as their own server list says. */
  manages: boolean;
  /**
   * Their own bots in this server on this app (they made them or help make them) with nothing to open yet, so they can
   * ask camel-builder for a page: by name, at most ACTIVITY_MINE_MAX. Each has `rights: "owner"`.
   */
  mine: ActivityBot[];
}
/** The most of a person's own bots without a page that a session lists (ActivityNoBots.mine). */
export const ACTIVITY_MINE_MAX = 5;

/** POST /activity/api/session. `code` is from `discordSdk.commands.authorize`; `app` and `instance` from the SDK. */
export interface ActivitySessionRequest {
  app: string;
  code: string;
  instance: string;
  /** The frame's ancestor origins, from `location.ancestorOrigins` where the browser has it: origins only, at most 5. Only logged. */
  ancestors?: string[];
}

export interface ActivitySessionResponse {
  /** The bearer: `Authorization: Bearer <session>` on every later request. */
  session: string;
  expiresAt: string;
  /** Discord's access token, only for `discordSdk.commands.authenticate`. Never stored by the shell. */
  accessToken: string;
  user: { id: string; name: string; avatarUrl: string | null; locale: string | null };
  /** Null in a DM or group DM. */
  guild: { id: string; name: string; iconUrl: string | null } | null;
  /** Null: the person picks one from GET /activity/api/bots, unless `empty` says there is none. */
  bot: ActivityBot | null;
  /** The page to open first: a button's page, else null for the bot's own first. */
  page: string | null;
  empty: ActivityEmpty | null;
  /** Set with `empty: "no_bots"`, else null. Optional for deploy safety: an older node sends none. */
  noBots?: ActivityNoBots | null;
}

/** GET /activity/api/bots: the bots in the session's server with a page this person may open. */
export interface ActivityBotsResponse {
  bots: ActivityBot[];
}

/** POST /activity/api/bot: show this bot. Also the Activity's bot for people who join later, if it has none yet. */
export interface ActivityChooseRequest {
  bot: string;
}

export interface ActivityChooseResponse {
  bot: ActivityBot;
  page: string | null;
}

/**
 * The page routes behind a session take the shapes of the members' routes (`/api/public-bots/:code/pages…`,
 * src/api/page-routes.ts), with the session's server as `guild`: GET /activity/api/pages, GET /activity/api/pages/:page,
 * POST /activity/api/pages/data, POST /activity/api/pages/call. The list answers `{ pages, imageKey }`.
 * The tree has `imageKey` beside `imageHost` too. An <img> can't send the bearer, so it uses
 * GET /activity/api/pages/img?u=…&k=<imageKey>. The key works only for that session's images.
 */
export interface ActivityPagesExtra {
  imageKey: string;
}

/** GET /activity/api/pages. */
export interface ActivityPagesResponse<Page = unknown> extends ActivityPagesExtra { pages: Page[] }
