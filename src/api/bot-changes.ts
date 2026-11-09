import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../db.ts";

/**
 * Who changed what on a bot (bot_changes, migrations/202611091807_bot_changes.sql), for the team's investigations of
 * bugs and abuse. Each path that changes a bot calls recordChange once the change is made, with the person who made it:
 * the signed-in user, or, for camel-builder and a shared bot's manager agent, the person it worked for. How it was made
 * (via) is set once where requests come in (changesVia): the web app's API, camel-builder's tools, the MCP endpoint and
 * Discord's commands. A detail is small: ids, and old and new values only when short (a name, an emoji, a voice).
 * Never a message, a prompt, code, a setting's value or a secret's value: secret and setting names only.
 *
 * Recording never throws and never fails the change: a failed write is a log line (bot_change_failed).
 */

/**
 * How a change was made: the web app, camel-builder's tools (its workers' too), a shared bot's manager agent, the MCP
 * endpoint (the ChatGPT app, or another MCP client), Discord (/camel add and remove, camelBot's Publish card).
 */
export type ChangeVia = "web" | "camel-builder" | "manager" | "mcp" | "discord";

export type BotChangeKind =
  // Made, and its name, description (never its text), picture (an emoji, its colour, or one uploaded), voice and pause.
  | "created" | "renamed" | "description" | "picture" | "voice" | "paused" | "resumed" | "schedule_resumed"
  // Its look in Discord's servers on Camel's app (display name, About me, avatar, banner; the name only by value), or cleared.
  | "look"
  // Its own Discord app: moved onto one or back to Camel's, the app's profile (picture, banner, About me, presence),
  // a new token (never the token), its settings (client secret set or removed, never the secret; intents turned on),
  // the app removed from under it.
  | "app_moved" | "app_profile" | "app_token" | "app_settings" | "app_removed"
  // A server's live settings (names only), its safety limits, secrets (names only), webhooks (names only, never their
  // URLs), the made-with line.
  | "settings" | "safety_limits" | "secret_set" | "secret_removed" | "webhook_added" | "webhook_rotated" | "webhook_removed" | "made_with"
  // Where it runs.
  | "channel_added" | "channel_removed"
  | "public_link_on" | "public_link_off" | "public_link_code" | "public_server_removed"
  // Its code: saved (its hash, never the code), released, rolled back, a version's label.
  | "code_saved" | "released" | "rolled_back" | "version_label"
  // Sharing (src/api/sharing.ts): on and off, named invites made and cancelled, editors joining, removed and leaving.
  | "shared" | "unshared" | "invite_made" | "invite_cancelled" | "editor_joined" | "editor_removed" | "editor_left";

export const BOT_CHANGES_RETENTION_DAYS = 90;
/** The longest string a detail keeps, and the most entries of a list. */
export const DETAIL_CHARS = 100;
const DETAIL_ENTRIES = 20;

const how = new AsyncLocalStorage<ChangeVia>();

/** Run `work` with the bot changes it makes recorded as made `via` this way. */
export function changesVia<T>(via: ChangeVia, work: () => T): T {
  return how.run(via, work);
}

/** How changes made now are made, as the nearest changesVia set it; null outside one. */
export const currentVia = (): ChangeVia | null => how.getStore() ?? null;

/** A detail kept small: strings cut to DETAIL_CHARS, lists to their first entries, two levels deep. */
function small(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > DETAIL_CHARS ? `${value.slice(0, DETAIL_CHARS - 1)}…` : value;
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value ?? null;
  if (depth >= 2 || typeof value !== "object") return null;
  if (Array.isArray(value)) return value.slice(0, DETAIL_ENTRIES).map(entry => small(entry, depth + 1));
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined).map(([key, entry]) => [key, small(entry, depth + 1)]));
}

/** An old and a new value, for a detail: undefined when they're the same (nothing changed). */
export function fromTo<T>(from: T, to: T): { from: T; to: T } | undefined {
  return from === to ? undefined : { from, to };
}

/**
 * Record one change to `bot` by `person` (null: nobody, as an automatic template update). Call it after the change is
 * made, outside its transaction. Never throws.
 */
export async function recordChange(db: Db, bot: string, person: string | null | undefined, kind: BotChangeKind, detail: Record<string, unknown> | null = null): Promise<void> {
  try {
    const kept = detail && small(detail) as Record<string, unknown>;
    await db.query("insert into bot_changes (bot, person, via, kind, detail) values ($1, $2, $3, $4, $5)",
      [bot, person ?? null, currentVia(), kind, kept && Object.keys(kept).length ? JSON.stringify(kept) : null]);
  } catch (error) {
    console.error(JSON.stringify({ type: "bot_change_failed", bot, kind, error: (error as Error).message }));
  }
}

export async function pruneBotChanges(db: Db): Promise<void> {
  await db.query(`delete from bot_changes where at < now() - interval '${BOT_CHANGES_RETENTION_DAYS} days'`);
}

/** A change as the team's tools show it: names are read now (and untrusted: people pick them). */
export interface BotChangeRow {
  id: number;
  at: string;
  bot: string;
  botName: string | null;
  person: string | null;
  personName: string | null;
  via: ChangeVia | null;
  kind: BotChangeKind;
  detail: Record<string, unknown> | null;
  /** The detail in words, with the server, channel and editor it names. */
  summary: string;
}

/** Changes newest first: one bot's, or one person's across bots, or both; `before`: older than that id (to page). */
export async function listChanges(db: Db, filter: { bot?: string | undefined; person?: string | undefined; before?: number | undefined; limit?: number | undefined }): Promise<BotChangeRow[]> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
  const { rows } = await db.query(`
    select c.id, c.at, c.bot, d.name as bot_name, c.person, u.name as person_name, c.via, c.kind, c.detail,
      g.name as guild_name, ch.name as channel_name, e.name as editor_name
    from bot_changes c
      left join discord_bots d on d.bot = c.bot
      left join users u on u.id = c.person
      left join discord_guilds g on g.guild = c.detail->>'guild'
      left join bot_channels ch on ch.channel = c.detail->>'channel'
      left join users e on e.id = c.detail->>'editor'
    where ($1::text is null or c.bot = $1) and ($2::text is null or c.person = $2) and ($3::bigint is null or c.id < $3)
    order by c.id desc limit $4`, [filter.bot ?? null, filter.person ?? null, filter.before ?? null, limit]);
  return rows.map(row => ({
    id: Number(row.id), at: (row.at as Date).toISOString(), bot: row.bot, botName: row.bot_name ?? null,
    person: row.person ?? null, personName: row.person_name ?? null, via: row.via ?? null, kind: row.kind, detail: row.detail ?? null,
    summary: summarize(row.detail ?? {}, { guild: row.guild_name, channel: row.channel_name, editor: row.editor_name }),
  }));
}

const quoted = (value: unknown) => typeof value === "string" ? JSON.stringify(value) : value === null ? "none" : String(value);

/** A detail in one line: `name: "old" → "new"`, a server and channel by name, an editor by name and id. */
export function summarize(detail: Record<string, unknown>, names: { guild?: string | null; channel?: string | null; editor?: string | null } = {}): string {
  return Object.entries(detail).map(([key, value]) => {
    if (key === "guild") return `server: ${names.guild ? `${quoted(names.guild)} (${value})` : value}`;
    if (key === "channel") return `channel: ${names.channel ? `#${names.channel} (${value})` : value}`;
    if (key === "editor") return `editor: ${names.editor ? `${quoted(names.editor)} (${value})` : value}`;
    if (value && typeof value === "object" && !Array.isArray(value) && "from" in value && "to" in value) {
      return `${key}: ${quoted((value as { from: unknown }).from)} → ${quoted((value as { to: unknown }).to)}`;
    }
    if (Array.isArray(value)) return `${key}: ${value.map(entry => typeof entry === "string" ? entry : JSON.stringify(entry)).join(", ")}`;
    if (value === true) return key;
    return `${key}: ${typeof value === "object" ? JSON.stringify(value) : quoted(value)}`;
  }).join("; ");
}
