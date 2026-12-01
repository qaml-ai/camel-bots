import { AsyncLocalStorage } from "node:async_hooks";
import type { Db, Sql } from "../db.ts";

/**
 * Who changed what on a bot (bot_changes, migrations/202611091807_bot_changes.sql), for the team's investigations of
 * bugs and abuse, and for its owner and editors (botHistory: the Editors tab's "See who changed what"). Each path that changes a bot calls recordChange once the change is made, with the person who made it:
 * the signed-in user, or, for camel-builder and a shared bot's manager agent, the person it worked for. How it was made
 * (via) is set once where requests come in (changesVia): the web app's API, camel-builder's tools, the MCP endpoint and
 * Discord's commands. A detail is small: ids, and old and new values only when short (a name, an emoji, a voice).
 * Never a message, a prompt, code, a setting's value or a secret's value: secret and setting names only.
 *
 * Recording never throws and never fails the change: a failed write is a log line (bot_change_failed). The exception is
 * recordChangeIn, for a change whose entry must commit with it (a rename that comes with a resume, src/api/bots.ts).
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
  | "picture_uploaded" | "picture_removed"
  | "image_asset_saved" | "image_asset_removed"
  // Its own Discord app: moved onto one or back to Camel's, the app's profile (picture, banner, About me, presence),
  // a new token (never the token), its settings (client secret set or removed, never the secret; intents turned on),
  // the app removed from under it.
  | "app_moved" | "app_profile" | "app_token" | "app_settings" | "app_removed"
  // A server's live settings (names only), its safety limits, secrets (names only), webhooks (names only, never their
  // URLs), the made-with line.
  | "settings" | "safety_limits" | "secret_set" | "secret_removed" | "webhook_added" | "webhook_rotated" | "webhook_removed" | "made_with"
  | "server_commands" | "server_forms"
  // Where it runs.
  | "channel_added" | "channel_removed"
  | "public_link_on" | "public_link_off" | "public_link_code" | "public_server_removed" | "public_text"
  // Its code: saved (its hash, never the code), released, rolled back, draft reset, a version's label.
  | "code_saved" | "released" | "rolled_back" | "draft_reset" | "version_label"
  // Sharing (src/api/sharing.ts): on and off, named invites made and cancelled, editors joining, removed and leaving.
  | "shared" | "unshared" | "invite_made" | "invite_cancelled" | "editor_joined" | "editor_removed" | "editor_left"
  | "transfer_sent" | "transfer_cancelled" | "transfer_declined" | "owner_changed"
  // Banned and unbanned by the camelBots team (src/app/bans.ts): the team's reason stays in the detail, never shown to its owner.
  | "banned" | "unbanned"
  // The team put back database steps its live version dropped (src/app/migration-repair.ts), or patched its sources
  // (src/app/source-repair.ts), as a new version; the team's reason stays in the detail, never shown to its owner.
  | "migrations_restored"
  | "sources_repaired";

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
  try { await recordChangeIn(db, bot, person, kind, detail); }
  catch (error) {
    console.error(JSON.stringify({ type: "bot_change_failed", bot, kind, error: (error as Error).message }));
  }
}

/** recordChange in the change's own transaction: the entry commits with the change or neither does. It throws. */
export async function recordChangeIn(sql: Db | Sql, bot: string, person: string | null | undefined, kind: BotChangeKind, detail: Record<string, unknown> | null = null): Promise<void> {
  const kept = detail && small(detail) as Record<string, unknown>;
  // The team's removal reason is kept here after the asset row is gone.
  if (kind === "image_asset_removed" && kept && detail?.team === true && typeof detail.reason === "string") {
    kept.reason = detail.reason.slice(0, 1000);
  }
  await sql.query("insert into bot_changes (bot, person, via, kind, detail) values ($1, $2, $3, $4, $5)",
    [bot, person ?? null, currentVia(), kind, kept && Object.keys(kept).length ? JSON.stringify(kept) : null]);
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

/**
 * The people a bot's history names: their display name, @username and picture, whether it's the viewer, and their
 * part in the bot now (its owner, an editor, or neither: someone who left, or who manages a server it's in). Never an id.
 */
export interface HistoryPerson { name: string | null; username: string | null; avatarUrl: string | null; you: boolean; role: "owner" | "editor" | null }

/**
 * One change as the people who work on the bot see it (GET /api/bots/:id/history): who, how, what, and the detail its
 * row keeps in words' terms: names for servers, channels and editors (never their ids), a setting's label for its key.
 * Codes' hashes, invite and app ids are left out.
 */
export interface HistoryChange {
  id: string;
  at: string;
  /** null: nobody (an automatic template update). */
  by: HistoryPerson | null;
  via: ChangeVia | null;
  kind: BotChangeKind;
  detail: Record<string, unknown>;
}

/** A page of a bot's history: 50 by default. */
export const HISTORY_PAGE = 50;

/**
 * A bot's changes for the people who work on it, newest first, a page at a time (`cursor`: the last id a page had).
 * Rows that repeat another are left out (the first join shares the bot and the last editor leaving unshares it: the
 * join and leave say it), and so is start-up's cleanup of empty shares. An editor (`access.role` collaborator) sees
 * neither the owner's invites nor secret names, as on the Editors tab and in Settings.
 */
export async function botHistory(db: Db, viewer: string, access: { bot: string; owner: string; role: "owner" | "collaborator" }, options: { cursor?: string | undefined; limit?: number } = {}): Promise<{ items: HistoryChange[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(options.limit ?? HISTORY_PAGE, 1), 200);
  const before = options.cursor && /^\d{1,18}$/.test(options.cursor) ? options.cursor : null;
  const owner = access.role === "owner";
  const [{ rows }, labels] = await Promise.all([
    db.query(`
      select c.id, c.at, c.person, c.via, c.kind, c.detail,
        u.name as person_name, u.username as person_username, u.avatar_url as person_avatar,
        exists (select 1 from bot_collaborators k where k.bot = c.bot and k.person = c.person) as person_editor,
        g.name as guild_name, ch.name as channel_name,
        c.detail->>'editor' as editor, e.name as editor_name, e.username as editor_username, e.avatar_url as editor_avatar,
        exists (select 1 from bot_collaborators k where k.bot = c.bot and k.person = c.detail->>'editor') as editor_editor,
        made.username as invite_username
      from bot_changes c
        left join users u on u.id = c.person
        left join discord_guilds g on g.guild = c.detail->>'guild'
        left join bot_channels ch on ch.channel = c.detail->>'channel'
        left join users e on e.id = c.detail->>'editor'
        -- A canceled invite's username, from the row that made it (an invite itself goes when the bot is unshared).
        left join lateral (select m.detail->>'username' as username from bot_changes m
          where c.kind = 'invite_cancelled' and m.bot = c.bot and m.kind = 'invite_made' and m.detail->>'invite' = c.detail->>'invite' limit 1) made on true
      where c.bot = $1 and ($2::bigint is null or c.id < $2)
        and not (c.kind = 'shared' and c.detail ? 'firstJoin')
        and not (c.kind = 'unshared' and (c.detail ? 'lastEditorLeft' or c.detail ? 'why'))
        and ($3 or c.kind not in ('invite_made', 'invite_cancelled'))
      order by c.id desc limit $4`, [access.bot, before, owner, limit + 1]),
    settingLabels(db, access.bot),
  ]);
  const person = (id: string | null, name: string | null, username: string | null, avatar: string | null, editor: boolean): HistoryPerson | null => id === null ? null : {
    name: name ?? null, username: username ?? null, avatarUrl: avatar ?? null, you: id === viewer,
    role: id === access.owner ? "owner" : editor ? "editor" : null,
  };
  const items = rows.slice(0, limit).map((row): HistoryChange => ({
    id: String(row.id), at: (row.at as Date).toISOString(),
    by: person(row.person, row.person_name, row.person_username, row.person_avatar, row.person_editor),
    via: row.via ?? null, kind: row.kind,
    detail: historyDetail(row.kind, row.detail ?? {}, {
      server: row.guild_name ?? null, channel: row.channel_name ?? null, labels, owner,
      editor: row.editor ? person(row.editor, row.editor_name, row.editor_username, row.editor_avatar, row.editor_editor) : null,
      invited: row.invite_username ?? null,
    }),
  }));
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}

/** The live version's settings by key, with their labels (a setting's key is the bot's code's word, its label the person's). */
async function settingLabels(db: Db, bot: string): Promise<Record<string, string>> {
  const { rows: [row] } = await db.query(`select v.manifest->'config' as config from bot_releases r
    join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1`, [bot]);
  const config = row?.config;
  if (!config || typeof config !== "object") return {};
  return Object.fromEntries(Object.entries(config as Record<string, { label?: unknown }>)
    .flatMap(([key, field]) => typeof field?.label === "string" && field.label.trim() ? [[key, field.label]] : []));
}

const changed = (value: unknown): value is { from: unknown; to: unknown } => !!value && typeof value === "object" && !Array.isArray(value) && "from" in value && "to" in value;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
/** Only what is set: no undefined keys, so the detail says exactly what the row did. */
const only = (detail: Record<string, unknown>) => Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined));
const on = (value: unknown) => value === true ? true : undefined;

/** A row's detail as `botHistory` gives it: per kind, what its words need and nothing else. */
function historyDetail(kind: BotChangeKind, detail: Record<string, unknown>, names: {
  server: string | null; channel: string | null; editor: HistoryPerson | null; invited: string | null; labels: Record<string, string>; owner: boolean;
}): Record<string, unknown> {
  const where = () => ({ server: typeof detail.guild === "string" ? names.server : undefined });
  switch (kind) {
    case "picture_uploaded": case "picture_removed": return only({ ...where(), id: typeof detail.id === "string" ? detail.id : undefined, preview: on(detail.preview) });
    case "image_asset_saved": return only({ name: typeof detail.name === "string" ? detail.name : undefined,
      replaced: typeof detail.replaced === "boolean" ? detail.replaced : undefined });
    case "image_asset_removed": return only({ name: typeof detail.name === "string" ? detail.name : undefined, team: on(detail.team) });
    case "public_text": return only({ kind: detail.kind === "terms" || detail.kind === "privacy" ? detail.kind : undefined,
      chars: typeof detail.chars === "number" ? detail.chars : undefined, reset: on(detail.reset) });
    case "created": return only({ name: typeof detail.name === "string" ? detail.name : undefined });
    case "renamed": case "app_removed": return only({ name: changed(detail.name) ? detail.name : undefined });
    case "picture": {
      const uploaded = changed(detail.uploaded) ? (detail.uploaded.from === null ? "added" : detail.uploaded.to === null ? "removed" : "changed") : undefined;
      return only({ emoji: changed(detail.emoji) ? detail.emoji : undefined, color: changed(detail.color) ? detail.color : undefined, uploaded });
    }
    case "voice": return only({ voice: changed(detail.voice) ? detail.voice : undefined });
    case "schedule_resumed": return only({ schedule: typeof detail.schedule === "string" ? detail.schedule : undefined });
    case "look": return only({ fields: detail.fields === undefined ? undefined : strings(detail.fields), displayName: changed(detail.displayName) ? detail.displayName : undefined, cleared: on(detail.cleared) });
    case "app_moved": {
      const side = (app: unknown) => app === "camel" ? "camel" : "own";
      return only({ app: changed(detail.app) ? { from: side(detail.app.from), to: side(detail.app.to) } : undefined, name: changed(detail.name) ? detail.name : undefined });
    }
    case "app_profile": return { fields: strings(detail.fields) };
    case "app_settings": return only({
      clientSecret: detail.clientSecret === "set" || detail.clientSecret === "removed" ? detail.clientSecret : undefined,
      messageContent: detail.messageContent === "on" ? "on" : undefined, serverMembers: detail.serverMembers === "on" ? "on" : undefined,
    });
    // `manager`: someone who manages that server changed it there (Server settings), not its owner or an editor.
    case "settings": return only({ ...where(), fields: strings(detail.fields).map(key => names.labels[key] ?? key), reset: on(detail.reset), manager: on(detail.rights === "manager") });
    case "server_commands": case "server_forms": return { ...where(), names: strings(detail.names) };
    case "safety_limits": return only({ raised: typeof detail.raised === "string" ? detail.raised : undefined });
    // Only the owner sees secret names in history.
    case "secret_set": case "secret_removed": return only({
      secret: names.owner && typeof detail.name === "string" ? detail.name : undefined,
      why: kind === "secret_removed" && typeof detail.why === "string" && ["editor_left", "editor_removed", "unshared", "editor_banned"].includes(detail.why) ? detail.why : undefined,
    });
    case "webhook_added": case "webhook_rotated": case "webhook_removed": return only({ webhook: typeof detail.name === "string" ? detail.name : undefined });
    case "made_with": return only({ shown: typeof detail.shown === "boolean" ? detail.shown : undefined });
    case "channel_added": case "channel_removed": return only({
      ...where(), channel: typeof detail.channel === "string" ? names.channel : undefined,
      channels: Array.isArray(detail.channels) ? detail.channels.length : undefined, all: on(detail.all), leftServer: on(detail.leftServer),
    });
    case "released": return only({
      version: typeof detail.version === "number" ? detail.version : undefined, label: typeof detail.label === "string" ? detail.label : undefined,
      again: on(detail.again), heal: on(detail.heal), templateUpdate: on(detail.templateUpdate),
    });
    case "rolled_back": return only({ version: typeof detail.version === "number" ? detail.version : undefined, copyOf: typeof detail.copyOf === "number" ? detail.copyOf : undefined });
    case "draft_reset": return only({ target: typeof detail.target === "string" ? detail.target : undefined, version: typeof detail.version === "number" ? detail.version : undefined });
    // The team's: its version and that it was the team's, never its reason.
    case "migrations_restored":
    case "sources_repaired": return only({ version: typeof detail.version === "number" ? detail.version : undefined, byTeam: true });
    // A label of null: its name was removed.
    case "version_label": return only({ version: typeof detail.version === "number" ? detail.version : undefined, label: typeof detail.label === "string" ? detail.label : null });
    case "unshared": return only({ editors: typeof detail.editors === "number" ? detail.editors : undefined });
    case "invite_made": return only({ username: typeof detail.username === "string" ? detail.username : undefined });
    case "invite_cancelled": return only({ username: names.invited ?? undefined });
    case "transfer_sent": case "transfer_cancelled": case "transfer_declined": case "owner_changed":
    case "editor_removed": return { editor: names.editor };
    default: return {};
  }
}
