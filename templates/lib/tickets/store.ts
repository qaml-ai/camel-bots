// Tickets' tables, and every query on them. Everything is keyed by server first; Discord ids are text. A ticket is one
// row of tickets_tickets (guild_id, number), its lists and the other module's parts kept as JSON. No message of a
// ticket is stored: transcripts are read back from Discord when it closes.
import type { Ctx, Row as ButtonRow } from "camel-bots";
import type { TicketInfo } from "../core/index.ts";

/** A ticket's columns: who, where, its cards, its state, and people's words as JSON. */
const TICKET_COLUMNS = [
  "guild_id text not null", "number integer not null", "type text not null", "type_name text not null default ''", "opener_id text not null", "opener_name text not null default ''",
  "kind text not null default 'thread'", "channel_id text not null default ''", "parent_id text not null default ''", "message_id text not null default ''",
  "staff_message_id text not null default ''", "staff_channel_id text not null default ''", "closed_message_id text not null default ''",
  "status text not null default 'open'", "claimed_by text not null default ''", "answers text not null default '[]'", "members text not null default '[]'",
  "joined text not null default '[]'", "helpers text not null default '[]'", "pinged text not null default '[]'", "from_module text not null default ''",
  "ref text not null default ''", "extra text not null default '{}'", "notes text not null default '[]'", "priority integer not null default 1",
  "priority_by text not null default ''", "ai_state text not null default ''", "ai_answers integer not null default 0", "opened_at integer not null default 0",
  "asked_at integer not null default 0", "first_reply_at integer not null default 0", "first_reply_by text not null default ''", "last_at integer not null default 0",
  "last_side text not null default ''", "last_member_at integer not null default 0", "reminders integer not null default 0", "close_asked_at integer not null default 0",
  "reopens integer not null default 0", "renamed_at integer not null default 0", "checked_at integer not null default 0", "closed_at integer not null default 0",
  "closed_by text not null default ''", "close_reason text not null default ''", "outcome text not null default ''", "rating integer not null default 0",
  "rating_note text not null default ''", "summary text not null default ''", "transcript_message_id text not null default ''",
  "solved_by_ai integer not null default 0", "message_count integer not null default 0",
];

/** One `create table` for each table, then the indexes. Once a bot has shipped, add changes as new statements at the end. */
export const MIGRATIONS = [
  `create table if not exists tickets_tickets (${[...TICKET_COLUMNS, "primary key (guild_id, number)"].join(", ")})`,
  "create index if not exists tickets_tickets_opener on tickets_tickets (guild_id, opener_id, type, status)",
  "create index if not exists tickets_tickets_channel on tickets_tickets (guild_id, channel_id)",
  "create index if not exists tickets_tickets_queue on tickets_tickets (guild_id, status, priority, asked_at)",
  "create index if not exists tickets_tickets_closed on tickets_tickets (guild_id, closed_at)",
  "create table if not exists tickets_state (guild_id text primary key not null, next_number integer not null default 1, setup_by text not null default '', overflow text not null default '[]', ai_off_day text not null default '', burst text not null default '[]', made_channel text not null default '', made_roles text not null default '[]')",
  "create table if not exists tickets_pings (guild_id text not null, user_id text not null, type text not null, \"on\" integer not null default 1, primary key (guild_id, user_id, type))",
  "create table if not exists tickets_panels (guild_id text not null, message_id text not null, panel_id text not null, channel_id text not null, posted_by text not null default '', posted_at integer not null default 0, version text not null default '', primary key (guild_id, message_id))",
  "create table if not exists tickets_faq (guild_id text primary key not null, text text not null default '', channel_text text not null default '', channel_id text not null default '', read_at integer not null default 0)",
];

export type Answer = { label: string; value: string };
export type Note = { by: string; name: string; at: number; text: string };
/** What another module put on a ticket (tickets:open, tickets:update), and tickets' own extras. */
export type Extra = {
  heading?: string; lines?: string[]; rows?: ButtonRow[];
  /** The form's files kept on the welcome card, and those too big to keep. */
  files?: string[]; tooBig?: string[];
  /** The opener was timed out when it opened. */
  timedOut?: boolean;
  /** Opening's parts done: the staff told, and the staff warned about a parent where members can't write in threads (open.ts, finishOpen). */
  told?: boolean; warned?: boolean;
  /** The AI's hand-off sent the new ticket's ping before the staff card could be posted: the card then comes without one. */
  pingSent?: boolean;
  /** It was closed from inside the ticket (by someone who is in it). */
  closedHere?: boolean;
  /** Its thread or channel was deleted by hand: it was closed, and can't be reopened. */
  gone?: boolean;
  /** The AI's cards, by message id, so "I need a person" can take their buttons off. */
  ai?: Record<string, string>;
  /** Where the transcript file was posted, even if the Transcripts setting changes later. */
  transcriptChannel?: string;
};

export interface Ticket {
  guild_id: string; number: number; type: string; type_name: string;
  opener_id: string; opener_name: string;
  /** How it was made: a private thread or a private channel. */
  kind: "thread" | "channel";
  channel_id: string; parent_id: string;
  /** The welcome card, the staff card (and its channel), and the closed card. */
  message_id: string; staff_message_id: string; staff_channel_id: string; closed_message_id: string;
  /** People let in who aren't staff (the opener, add-member's); staff added to its thread; staff who wrote in it. */
  members: string[]; joined: string[]; helpers: string[];
  /** Who is pinged for it: its type's ping list when it opened (or moved), else the server's owner. */
  pinged: string[];
  from_module: string; ref: string; extra: Extra;
  answers: Answer[]; notes: Note[];
  status: "open" | "closed"; claimed_by: string;
  /** 0-3 (PRIORITIES), set by "ai" or "staff". */
  priority: number; priority_by: string;
  /** "" no triage yet, "waiting" an AI answer is coming, "answering" it answered, "off" no more AI here. */
  ai_state: string; ai_answers: number;
  /** When staff were asked: its opening, or the AI's hand-off (0 while the AI answers first). */
  asked_at: number; opened_at: number;
  first_reply_at: number; first_reply_by: string;
  /** Who wrote last ("member": it waits on staff), and since when it waits on that side. */
  last_side: "member" | "staff" | "bot" | ""; last_at: number; last_member_at: number;
  reminders: number; close_asked_at: number; reopens: number; renamed_at: number;
  /** When the daily sweep last found its thread or channel there. */
  checked_at: number;
  /** While a close request is out, `close_reason` holds the reason staff gave with it. */
  closed_at: number; closed_by: string; close_reason: string; outcome: string;
  /** 0 not rated; -1 not asked (the opener left). */
  rating: number; rating_note: string; summary: string;
  transcript_message_id: string; solved_by_ai: number; message_count: number;
}
type Fields = Partial<Omit<Ticket, "guild_id" | "number">>;

/** A ticket as other modules see it (the bus's events, the registry's reads). */
export function info(t: Ticket): TicketInfo {
  return {
    number: t.number, type: t.type, opener: t.opener_id, channel: t.channel_id, from: t.from_module || null, ref: t.ref || null,
    status: t.status, claimedBy: t.claimed_by || null, outcome: t.outcome || null, rating: t.rating > 0 ? t.rating : null,
  };
}

/** A JSON list stored as text; [] when it is missing or broken. */
function list(text?: unknown) {
  try { return JSON.parse(String(text ?? "[]")); } catch { return []; }
}

const JSON_FIELDS = ["answers", "members", "joined", "helpers", "pinged", "notes", "extra"] as const;

function parsed(row: Record<string, unknown> | undefined): Ticket | null {
  if (!row) return null;
  const ticket: Record<string, unknown> = { ...row };
  for (const key of JSON_FIELDS) {
    try { ticket[key] = JSON.parse(String(row[key])); } catch { ticket[key] = key === "extra" ? {} : []; }
  }
  return ticket as unknown as Ticket;
}

/** The columns writes may name: their SQL is built only from these fixed names, never from values (those are `?`). */
const NAMES: readonly string[] = [
  ...TICKET_COLUMNS.map(column => column.split(" ")[0]!),
  "next_number", "setup_by", "overflow", "ai_off_day", "burst", "made_channel", "made_roles",
];

/** Column names and values for a write: lists and objects as JSON. */
function columns(fields: object): [string[], Array<string | number>] {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  for (const [key] of entries) if (!NAMES.includes(key)) throw new Error(`tickets: no column ${key}`);
  return [entries.map(([key]) => key), entries.map(([, value]) => (typeof value === "object" ? JSON.stringify(value) : value))];
}

export async function insertTicket(ctx: Ctx, guild: string, number: number, fields: Fields): Promise<void> {
  const [keys, values] = columns(fields);
  const statement = `insert into tickets_tickets (guild_id, number, ${keys.join(", ")}) values (?, ?, ${keys.map(() => "?").join(", ")})`;
  await ctx.sql.exec(statement, guild, number, ...values);
}

/** The conditions a conditional write may add, so two clicks can't both win. */
const ONLY = {
  open: " and status = 'open'", closed: " and status = 'closed'", unclaimed: " and claimed_by = ''",
  /** The AI is still on (so only the first "I need a person" ends it), and a close request is still out. */
  aiOn: " and ai_state in ('waiting', 'answering')", asked: " and close_asked_at <> 0",
} as const;

/** Change a ticket, in the database and in `t`. `only`: if it still is so (false when it wasn't, and `t` is left). */
export async function save(ctx: Ctx, t: Ticket, fields: Fields, only?: keyof typeof ONLY): Promise<boolean> {
  const [keys, values] = columns(fields);
  if (!keys.length) return true;
  const statement = `update tickets_tickets set ${keys.map(key => `${key} = ?`).join(", ")} where guild_id = ? and number = ?${only ? ONLY[only] : ""}`;
  if (!(await ctx.sql.exec(statement, ...values, t.guild_id, t.number)).changes) return false;
  Object.assign(t, fields);
  return true;
}

export async function getTicket(ctx: Ctx, guild: string, number: number): Promise<Ticket | null> {
  return parsed((await ctx.sql.query("select * from tickets_tickets where guild_id = ? and number = ?", guild, number))[0]);
}

/** The ticket a thread or channel is (`open`: only an open one; the message handler's one query). */
export async function ticketIn(ctx: Ctx, guild: string, channel: string, open = false): Promise<Ticket | null> {
  const rows = await ctx.sql.query("select * from tickets_tickets where guild_id = ? and channel_id = ? and (status = 'open' or ?) order by number desc limit 1", guild, channel, open ? 0 : 1);
  return parsed(rows[0]);
}

/**
 * How long (ms) someone still waits to open another ticket, without starting the wait. Core's `cooldown` can only
 * check and start in one go, so this reads its row; core should offer a read-only check.
 */
export async function cooldownLeft(ctx: Ctx, guild: string, user: string): Promise<number> {
  const [row] = await ctx.sql.query<{ until: number }>("select until from core_cooldowns where guild = ? and module = 'tickets' and name = 'open' and user_id = ?", guild, user);
  return Math.max(0, (row?.until ?? 0) - Date.now());
}

/** Someone's open tickets of a type. */
export async function openOf(ctx: Ctx, guild: string, user: string, type: string): Promise<Ticket[]> {
  const rows = await ctx.sql.query("select * from tickets_tickets where guild_id = ? and opener_id = ? and type = ? and status = 'open' order by number", guild, user, type);
  return rows.map(row => parsed(row)!);
}

/**
 * What the queue and the stats read of a ticket: numbers, ids and names, never people's words (answers and notes run
 * to kilobytes a ticket). A query returns 1 MB at most, so they are read 500 at a time, newest first, up to 5,000.
 * Column names only: SQL is never built from values.
 */
const QUEUE_COLUMNS = ["number", "type", "type_name", "opener_name", "channel_id", "claimed_by", "priority", "last_side", "last_at", "asked_at", "close_asked_at"] as const;
const STATS_COLUMNS = ["number", "type", "status", "opened_at", "closed_at", "asked_at", "first_reply_at", "first_reply_by", "rating", "solved_by_ai", "helpers", "closed_by", "opener_id", "claimed_by"] as const;
export type QueueRow = Pick<Ticket, (typeof QUEUE_COLUMNS)[number]>;
export type StatsRow = Pick<Ticket, (typeof STATS_COLUMNS)[number]>;

async function pages(ctx: Ctx, guild: string, columns: readonly string[], where: string, ...params: number[]): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  const statement = `select ${columns.join(", ")} from tickets_tickets where guild_id = ? and number < ? and ${where} order by number desc limit 500`;
  for (let before = Number.MAX_SAFE_INTEGER; rows.length < 5000;) {
    const page = await ctx.sql.query<Record<string, unknown> & { number: number }>(statement, guild, before, ...params);
    rows.push(...page);
    if (page.length < 500) break;
    before = page[page.length - 1]!.number;
  }
  return rows;
}

/** A server's open tickets, for the queue. */
export async function queueRows(ctx: Ctx, guild: string): Promise<QueueRow[]> {
  return (await pages(ctx, guild, QUEUE_COLUMNS, "status = 'open'")) as QueueRow[];
}

/** A server's open tickets and those opened or closed since `since` (all time: 0), for the stats. */
export async function statsRows(ctx: Ctx, guild: string, since: number): Promise<StatsRow[]> {
  const rows = await pages(ctx, guild, STATS_COLUMNS, "(status = 'open' or opened_at >= ? or closed_at >= ?)", since, since);
  return rows.map(row => ({ ...row, helpers: list(row.helpers) })) as StatsRow[];
}

/** The stats' counts and ratings, exact however many tickets there are (`statsRows` stops at 5,000): the types given, open now or opened or closed since `since`. */
export interface Counts { opened: number; closed: number; open: number; solved: number; rated: number; stars: number }

export async function statsCounts(ctx: Ctx, guild: string, types: readonly string[] | null, since: number): Promise<Counts> {
  // Only the fixed text and one `?` for each type are built into the statement; the values are all parameters.
  const closedSince = "status = 'closed' and closed_at >= ?";
  const statement = `select count(case when opened_at >= ? then 1 end) as opened, count(case when ${closedSince} then 1 end) as closed, count(case when status = 'open' then 1 end) as open,
      count(case when opened_at >= ? and solved_by_ai = 1 then 1 end) as solved, count(case when ${closedSince} and rating > 0 then 1 end) as rated,
      coalesce(sum(case when ${closedSince} and rating > 0 then rating end), 0) as stars
    from tickets_tickets where guild_id = ?${types === null ? "" : ` and type in (${types.map(() => "?").join(", ")})`} and (status = 'open' or opened_at >= ? or closed_at >= ?)`;
  const [row] = await ctx.sql.query<Counts>(statement, since, since, since, since, since, guild, ...(types ?? []), since, since);
  return row!;
}

export interface State {
  next_number: number; setup_by: string; overflow: string[];
  /** The UTC hour the bot ran out of AI. */
  ai_off_day: string;
  /** When its recent tickets opened (the last 10 minutes'). */
  burst: number[];
  /** The staff channel the bot made, and the roles it let in there. */
  made_channel: string; made_roles: string[];
}

export async function getState(ctx: Ctx, guild: string): Promise<State> {
  const [row] = await ctx.sql.query<Record<string, string>>("select * from tickets_state where guild_id = ?", guild);
  return {
    next_number: row ? Number(row.next_number) : 1, setup_by: row?.setup_by ?? "", ai_off_day: row?.ai_off_day ?? "", made_channel: row?.made_channel ?? "",
    overflow: list(row?.overflow), burst: list(row?.burst), made_roles: list(row?.made_roles),
  };
}

/** Change a server's state (its row is made with the first change). */
export async function saveState(ctx: Ctx, guild: string, fields: Partial<State>): Promise<void> {
  const [keys, values] = columns(fields);
  const statement = `insert into tickets_state (guild_id, ${keys.join(", ")}) values (?, ${keys.map(() => "?").join(", ")})
    on conflict (guild_id) do update set ${keys.map(key => `${key} = excluded.${key}`).join(", ")}`;
  await ctx.sql.exec(statement, guild, ...values);
}

export async function countOpen(ctx: Ctx, guild: string): Promise<number> {
  return (await ctx.sql.query<{ n: number }>("select count(*) as n from tickets_tickets where guild_id = ? and status = 'open'", guild))[0]?.n ?? 0;
}

/** Who asked to be pinged for a type (or for any, with `type` null), oldest first. */
export async function pingList(ctx: Ctx, guild: string, type: string | null): Promise<string[]> {
  const rows = await ctx.sql.query<{ user_id: string }>("select user_id from tickets_pings where guild_id = ? and \"on\" = 1 and (type = ? or ? is null) group by user_id order by min(rowid) limit 10", guild, type, type);
  return rows.map(row => row.user_id);
}

/** Someone's ping rows: the types they're pinged for (`on` 1), or were offered pings for (0). */
export async function pingRows(ctx: Ctx, guild: string, user: string): Promise<Array<{ type: string; on: number }>> {
  return ctx.sql.query("select type, \"on\" from tickets_pings where guild_id = ? and user_id = ?", guild, user);
}

/** Turn someone's pings on or off for these types (`on` null: their row is deleted). `keep`: a row they have stays. */
export async function setPings(ctx: Ctx, guild: string, user: string, types: readonly string[], on: boolean | null, keep = false): Promise<void> {
  for (const type of types) {
    if (on === null) await ctx.sql.exec("delete from tickets_pings where guild_id = ? and user_id = ? and type = ?", guild, user, type);
    else await ctx.sql.exec("insert into tickets_pings (guild_id, user_id, type, \"on\") values (?, ?, ?, ?) on conflict (guild_id, user_id, type) do update set \"on\" = case when ? then \"on\" else excluded.\"on\" end", guild, user, type, on ? 1 : 0, keep ? 1 : 0);
  }
}

export type PanelRow = { message_id: string; panel_id: string; channel_id: string; posted_at: number; version: string };

/** A server's posted panels, newest first. */
export async function listPanels(ctx: Ctx, guild: string): Promise<PanelRow[]> {
  return ctx.sql.query("select message_id, panel_id, channel_id, posted_at, version from tickets_panels where guild_id = ? order by posted_at desc", guild);
}

export async function dropPanel(ctx: Ctx, guild: string, message: string): Promise<void> {
  await ctx.sql.exec("delete from tickets_panels where guild_id = ? and message_id = ?", guild, message);
}

export async function savePanel(ctx: Ctx, guild: string, panel: PanelRow, by = ""): Promise<void> {
  await ctx.sql.exec(
    `insert into tickets_panels (guild_id, message_id, panel_id, channel_id, posted_by, posted_at, version) values (?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, message_id) do update set version = excluded.version`,
    guild, panel.message_id, panel.panel_id, panel.channel_id, by, panel.posted_at, panel.version);
}

export type Faq = { text: string; channel_text: string; channel_id: string; read_at: number };

export async function getFaq(ctx: Ctx, guild: string): Promise<Faq> {
  const [row] = await ctx.sql.query<Faq>("select text, channel_text, channel_id, read_at from tickets_faq where guild_id = ?", guild);
  return row ?? { text: "", channel_text: "", channel_id: "", read_at: 0 };
}

export async function saveFaq(ctx: Ctx, guild: string, faq: Faq): Promise<void> {
  await ctx.sql.exec(
    `insert into tickets_faq (guild_id, text, channel_text, channel_id, read_at) values (?, ?, ?, ?, ?)
     on conflict (guild_id) do update set text = excluded.text, channel_text = excluded.channel_text, channel_id = excluded.channel_id, read_at = excluded.read_at`,
    guild, faq.text, faq.channel_text, faq.channel_id, faq.read_at);
}

/** The retention sweep, across every server: words wiped `words` after closing, rows deleted after `rows`. */
export async function forgetOld(ctx: Ctx, now: number, retention: { words: number; rows: number }): Promise<void> {
  // Everything in `extra` goes (other modules' heading and lines, file names, the AI's answers) but the module's own buttons.
  await ctx.sql.exec(
    `update tickets_tickets set answers = '[]', notes = '[]', close_reason = '', rating_note = '', summary = '',
       extra = case when json_type(extra, '$.rows') is null then '{}' else json_object('rows', json_extract(extra, '$.rows')) end
     where status = 'closed' and closed_at < ? and (answers <> '[]' or notes <> '[]' or close_reason <> '' or rating_note <> '' or summary <> ''
       or exists (select 1 from json_each(tickets_tickets.extra) where key <> 'rows'))`,
    now - retention.words);
  await ctx.sql.exec("delete from tickets_tickets where status = 'closed' and closed_at < ?", now - retention.rows);
}

/** Open tickets quiet for a while, the longest unchecked first (the sweep checks their thread or channel still exists, 25 a day). */
export async function quietTickets(ctx: Ctx, before: number): Promise<Ticket[]> {
  return (await ctx.sql.query("select * from tickets_tickets where status = 'open' and last_at < ? order by checked_at, last_at limit 25", before)).map(row => parsed(row)!);
}
