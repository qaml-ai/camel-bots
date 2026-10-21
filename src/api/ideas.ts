import { randomBytes } from "node:crypto";
import type { Db } from "../db.ts";
import { ApiError, notFound } from "./http.ts";
import { START_ADD_ONS, START_SCREEN_SLUG } from "../shared/create-flow-steps.ts";

/**
 * Starting from an idea: a link such as `/new?prompt=<idea>&ref=<source>` (the sales site's, say) opens a new bot with
 * the idea as camel-builder's first message. Opening the link makes nothing: signed out, the idea waits in the sign-in
 * (oauth_states) and becomes a row here once Discord sends the person back; signed in, it becomes a row at once. The web
 * app's `/new?idea=<id>` reads it and makes its bot through `start`, once (a reload finds the bot made the first time).
 * The prompt is plain text: stored and sent as typed, never as HTML; the builder's budget applies to it as to any
 * message (it goes through the chat).
 */

/** The longest idea a link carries, in characters; longer is cut. */
export const MAX_IDEA = 2_000;
/** How long an idea can be started after its link was opened (and sign-in finished). */
const IDEA_MS = 24 * 3600_000;
/** A bot started from an idea, still being made: another `start` meanwhile waits for it, rather than make a second. */
const STARTING_MS = 2 * 60_000;

/** An idea from a link as plain text: control characters dropped (lines and tabs kept), trimmed, at most MAX_IDEA. */
export function cleanIdea(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "").trim();
  // Cut by code points, so an emoji is never split in half.
  const cut = [...text].slice(0, MAX_IDEA).join("").trim();
  return cut || null;
}

/** Where a link came from (`ref=discord-landing`): letters, digits, `.`, `_` and `-`, at most 64, lowercased; else null. */
export function cleanRef(value: string | null | undefined): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(value) ? value.toLowerCase() : null;
}

/**
 * The create flow a link without an idea opens (`/new`), with its start screen (`for`) and the add-ons it starts with
 * (`add`) when they're well formed (src/shared/create-flow-steps.ts), lowercased; anything else is dropped. What they
 * mean is the web app's (web/src/lib/start-screens.ts): it shows only the screens and add-ons it has.
 */
export function startPath(params: URLSearchParams): string {
  const screen = params.get("for")?.toLowerCase(), add = params.get("add")?.toLowerCase();
  const query = [
    ...(screen && START_SCREEN_SLUG.test(screen) ? [`for=${screen}`] : []),
    ...(add && START_ADD_ONS.test(add) ? [`add=${add}`] : []),
  ];
  return query.length ? `/new?${query.join("&")}` : "/new";
}

/** `made`: its bot was made (`botId`, null once that bot was deleted). */
export interface Idea { id: string; prompt: string; ref: string | null; made: boolean; botId: string | null }

export class Ideas {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  /** Keep the signed-in user's idea; its id goes in `/new?idea=`. Old ideas go as new ones come. */
  async add(owner: string, prompt: string, ref: string | null): Promise<string> {
    const id = randomBytes(24).toString("base64url");
    await this.db.query("delete from bot_ideas where created_at < now() - make_interval(secs => $1)", [(IDEA_MS * 7) / 1000]);
    await this.db.query("insert into bot_ideas (id, owner, prompt, ref) values ($1, $2, $3, $4)", [id, owner, prompt, ref]);
    return id;
  }

  /** The user's idea: its prompt, and the bot made from it already, if one was. Anyone else's, or an expired one, is a 404. */
  async get(owner: string, id: string): Promise<Idea> {
    const { rows } = await this.db.query(
      "select id, prompt, ref, made_at, bot from bot_ideas where id = $1 and owner = $2 and created_at > now() - make_interval(secs => $3)", [id, owner, IDEA_MS / 1000]);
    if (!rows[0]) throw notFound("This idea expired. Open its link again.");
    return { id: rows[0].id, prompt: rows[0].prompt, ref: rows[0].ref, made: rows[0].made_at !== null, botId: rows[0].bot };
  }

  /**
   * Make the idea's bot, once: `make` runs only for the call that claims it. A second call gets the bot the first made
   * (`created: false`); while the first is still making it, 409 idea_starting (try again in a moment); once that bot
   * was deleted, 410 idea_used. Should `make` fail, the idea can be started again.
   */
  async start(owner: string, id: string, make: (idea: Idea) => Promise<string>): Promise<{ idea: Idea; botId: string; created: boolean }> {
    const idea = await this.get(owner, id);
    const { rows } = await this.db.query(`
      update bot_ideas set claimed_at = now() where id = $1 and owner = $2 and made_at is null
        and (claimed_at is null or claimed_at < now() - make_interval(secs => $3)) returning id`, [id, owner, STARTING_MS / 1000]);
    if (!rows[0]) {
      const again = await this.get(owner, id);
      if (again.botId) return { idea: again, botId: again.botId, created: false };
      if (again.made) throw new ApiError(410, "idea_used", "The bot made from this idea was deleted. Open its link again to start over.");
      throw new ApiError(409, "idea_starting", "This bot is still being made. Try again in a moment.");
    }
    let botId: string;
    try {
      botId = await make(idea);
    } catch (error) {
      await this.db.query("update bot_ideas set claimed_at = null where id = $1", [id]);
      throw error;
    }
    await this.db.query("update bot_ideas set bot = $2, made_at = now() where id = $1", [id, botId]);
    return { idea: { ...idea, made: true, botId }, botId, created: true };
  }
}
