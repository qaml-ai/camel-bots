import { z } from "zod";
import { PAGE_KIT, type PageTree } from "@shared/pages";

/**
 * What the web app asks of the pages routes (docs/design/pages.md §4, "API routes"; P4 builds them) and what comes
 * back. The tree arrives already pruned for the viewer.
 */

/**
 * What every page request carries (docs/design/pages.md, Kit 2): the kit this build draws. The server tells a tab that
 * sends none (one loaded before kits) to reload when a page needs a newer kit.
 */
export const PAGE_KIT_QUERY = `kit=${PAGE_KIT}`;

/** Which server and which build a page is for: a live one in a server, or the draft (`preview`) on the test server. */
export interface PageScope {
  /** Live: the server. Preview: null, and the server uses the bot's test server (it answers 400 or 404 to any other). */
  guild: string | null;
  preview: boolean;
  /**
   * The preview only, and its owner only: look at the draft with only a server admin's rights, or as the test server's member (Sam) would.
   * It only ever hides things. The live routes answer 400 to it.
   */
  as?: PageAs;
  /**
   * A public bot's code (`/b/<code>/dashboard`): the pages are asked for by it (`/api/public-bots/:code/pages…`), never
   * by the bot's id, which a member of its server doesn't get. Live only: no preview, no `as`. Whatever bot id is given
   * with it is only the cache's name for the bot (`public:<code>`).
   */
  code?: string;
}
/** The name a public bot's pages go by in the cache and the page hooks, for the bot id nobody there has. */
export const publicPagesId = (code: string) => `public:${code}`;
/** Who the owner looks at their preview as. "owner" is the same as leaving it out. */
export type PageAs = "owner" | "admin" | "member";
/** `as` the way it is sent and kept in the cache: left out for the owner's own view. The one place that says so. */
export const viewedAs = (as?: PageAs): Exclude<PageAs, "owner"> | undefined => (as && as !== "owner" ? as : undefined);

/**
 * `GET /api/bots/:id/pages`: the pages this viewer can open. `generated` is on the Settings page made from the bot's
 * settings, which a bot has while its code has no page of its own. `sourceHash` is the page's change id, the same as
 * its tree's: new whenever the page's file changes, so one read of the list tells which pages did.
 *
 * The server always sends `access` and `sourceHash`. They are optional here because a node from before them answers
 * this page for the minutes of a deploy (types.ts, the ops rows): its list still reads. Without `access` a page gets
 * no audience mark, and without `sourceHash` nothing says it changed. Neither is made up for by reading every page.
 */
export const botPageSummarySchema = z.object({
  id: z.string(), title: z.string(), access: z.enum(["owner", "guildAdmin", "member"]).optional(), sourceHash: z.string().optional(),
  generated: z.boolean().optional(),
});
export type BotPageSummary = z.infer<typeof botPageSummarySchema>;

/** `GET /api/bots/:id/pages/:page`: the pruned tree, the version it is for and the settings values it reads. */
export interface BotPageView {
  tree: PageTree;
  /** Sent back with every data and call request: a mismatch is `409 version_changed`. */
  version: number;
  /** The `config.KEY`s the tree reads, resolved for the server. */
  config: Record<string, unknown>;
  /** Preview only: what the builder should fix (a missing field, a member method). */
  warnings?: string[];
  imageHost?: string;
}
export const botPageViewSchema = z.object({
  tree: z.custom<PageTree>(value => typeof value === "object" && value !== null && (value as PageTree).v === 1),
  version: z.number(),
  config: z.record(z.string(), z.unknown()),
  warnings: z.array(z.string()).optional(),
  imageHost: z.string().optional(),
});

/** What a failed fetch or method says. The bot's own message and the run id are for the owner. */
export interface PageError {
  status: number;
  code: string;
  message: string;
  runId?: string;
  retryAfterMs?: number;
}
export const pageErrorSchema = z.object({
  status: z.number(), code: z.string(), message: z.string(), runId: z.string().optional(), retryAfterMs: z.number().optional(),
});

/** `POST /api/bots/:id/pages/data`: `{guild, preview, version, fetches}` (at most 30), answered per fetch. */
export interface PageDataRequest extends PageScope {
  version: number;
  fetches: Array<{ name: string; args: Record<string, unknown> }>;
}
export type PageDataResult = { ok: true; value: unknown } | { ok: false; error: PageError };
export const pageDataResultSchema = z.union([
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: pageErrorSchema }),
]);

/** `POST /api/bots/:id/pages/call`: `{guild, preview, version, id, method, args}`. `id` is made once per click. */
export interface PageCallRequest extends PageScope {
  version: number;
  id: string;
  method: string;
  args: Record<string, unknown>;
}
export const pageCallResponseSchema = z.object({ ok: z.literal(true), result: z.unknown().optional() });
export type PageCallResponse = z.infer<typeof pageCallResponseSchema>;

/** A failed request, as the page shows it. */
export function pageErrorOf(error: unknown): PageError {
  if (typeof error === "object" && error !== null && "status" in error && "code" in error) {
    const e = error as { status: number; code: string; message?: string; retryAfter?: number; runId?: string };
    return { status: e.status, code: e.code, message: e.message ?? "", ...(e.runId ? { runId: e.runId } : {}), ...(typeof e.retryAfter === "number" ? { retryAfterMs: e.retryAfter * 1000 } : {}) };
  }
  return { status: 0, code: "network", message: error instanceof Error ? error.message : "" };
}
