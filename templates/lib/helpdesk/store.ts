// The help desk's tables, and the queries most files share. Every key starts with guild_id; Discord ids are TEXT; times
// are epoch ms. The word index (helpdesk_terms) is written by words.ts.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  `create table if not exists helpdesk_notes (guild_id text not null, id integer not null, title text not null, body text not null,
    also text not null default '', source text not null default 'staff', source_channel text not null default '',
    source_message text not null default '', source_file text not null default '', author_id text not null default '',
    author_name text not null default '', created_at integer not null, updated_at integer not null, uses integer not null default 0,
    helpful integer not null default 0, unhelpful integer not null default 0, primary key (guild_id, id))`,
  "create index if not exists helpdesk_notes_message on helpdesk_notes (guild_id, source_message)",
  `create table if not exists helpdesk_state (guild_id text not null primary key, notes integer not null default 0,
    chars integer not null default 0, next_note integer not null default 1, seeded integer not null default 0,
    server_name text not null default '', name_at integer not null default 0, staff_down text not null default '')`,
  `create table if not exists helpdesk_terms (guild_id text not null, term text not null, note_id integer not null,
    weight real not null, learned integer not null default 0, primary key (guild_id, term, note_id))`,
  "create index if not exists helpdesk_terms_note on helpdesk_terms (guild_id, note_id)",
  `create table if not exists helpdesk_questions (guild_id text not null, id integer not null, user_id text not null,
    user_name text not null, channel_id text not null, message_id text not null default '', text text not null,
    norm text not null, status text not null, mode text not null default '', quiet integer not null default 0,
    notes text not null default '[]', best integer not null default 0, best_conf real not null default 0,
    answer_id text not null default '', answer text not null default '',
    prompt text not null default '', rating integer not null default 0, card_id text not null default '',
    card_kind text not null default '', card_lines text not null default '[]', card_done integer not null default 0,
    claimed_by text not null default '', staff_answer text not null default '', people_at integer not null default 0,
    handed_at integer not null default 0, asked_at integer not null, answered_at integer not null default 0,
    primary key (guild_id, id))`,
  "create index if not exists helpdesk_questions_message on helpdesk_questions (guild_id, message_id)",
  "create index if not exists helpdesk_questions_answer on helpdesk_questions (guild_id, answer_id)",
  "create index if not exists helpdesk_questions_user on helpdesk_questions (guild_id, user_id, asked_at)",
  "create index if not exists helpdesk_questions_status on helpdesk_questions (guild_id, status, asked_at)",
  "create index if not exists helpdesk_questions_line on helpdesk_questions (status, asked_at)",
  "create table if not exists helpdesk_pings (guild_id text not null, user_id text not null, primary key (guild_id, user_id))",
  `create table if not exists helpdesk_days (guild_id text not null, day text not null, checked integer not null default 0,
    asked integer not null default 0, written integer not null default 0, quoted integer not null default 0,
    unsure integer not null default 0, unknown integer not null default 0, handed integer not null default 0,
    helpful integer not null default 0, unhelpful integer not null default 0, primary key (guild_id, day))`,
];

export interface Note {
  id: number; title: string; body: string; also: string; source: string; source_channel: string; source_message: string;
  source_file: string; author_name: string; uses: number; helpful: number; unhelpful: number;
}
const NOTE = "id, title, body, also, source, source_channel, source_message, source_file, author_name, uses, helpful, unhelpful";
/** Fixed statements (column lists joined in once, here). */
const NOTES_SQL = {
  all: `select ${NOTE} from helpdesk_notes where guild_id = ? order by id`,
  one: `select ${NOTE} from helpdesk_notes where guild_id = ? and id = ?`,
  ids: `select ${NOTE} from helpdesk_notes where guild_id = ? and id in (select value from json_each(?))`,
  message: `select ${NOTE} from helpdesk_notes where guild_id = ? and source_message = ? order by id`,
} as const;
const BUMP_SQL = {
  uses: "update helpdesk_notes set uses = uses + 1 where guild_id = ? and id in (select value from json_each(?))",
  helpful: "update helpdesk_notes set helpful = helpful + 1 where guild_id = ? and id in (select value from json_each(?))",
  unhelpful: "update helpdesk_notes set unhelpful = unhelpful + 1 where guild_id = ? and id in (select value from json_each(?))",
} as const;

/**
 * A question someone asked, from the check to its end. `status`: waiting, answering, answered, quoted, unsure, unknown
 * (those two are the unanswered list), handed (passed to the staff), staff (only they can do it), safety, limited,
 * dismissed, removed. `mode`: what it posted: notes, general, quote, reply (a fixed one), private, agent ("" nothing).
 */
export interface Question {
  id: number; user_id: string; user_name: string; channel_id: string; message_id: string; text: string; norm: string;
  status: string; mode: string; quiet: number; notes: string; best: number; best_conf: number; answer_id: string;
  answer: string; prompt: string; rating: number; card_id: string; card_kind: string; card_lines: string; card_done: number;
  claimed_by: string; staff_answer: string; people_at: number; handed_at: number; asked_at: number;
}
const QUESTION = `id, user_id, user_name, channel_id, message_id, text, norm, status, mode, quiet, notes, best, best_conf,
  answer_id, answer, prompt, rating, card_id, card_kind, card_lines, card_done, claimed_by, staff_answer, people_at, handed_at, asked_at`;
const QUESTIONS_SQL = {
  one: `select ${QUESTION} from helpdesk_questions where guild_id = ? and id = ?`,
  answer: `select ${QUESTION} from helpdesk_questions where guild_id = ? and answer_id = ?`,
  message: `select ${QUESTION} from helpdesk_questions where guild_id = ? and message_id = ?`,
  last: `select ${QUESTION} from helpdesk_questions where guild_id = ? and user_id = ? and asked_at >= ? order by asked_at desc, id desc limit 1`,
  waiting: `select guild_id as guild, ${QUESTION} from helpdesk_questions where status = 'waiting' order by asked_at, id limit 1`,
  unanswered: `select ${QUESTION}, times from (select ${QUESTION}, count(*) over (partition by norm) as times,
      row_number() over (partition by norm order by asked_at desc, id desc) as place
    from helpdesk_questions where guild_id = ? and status in ('unknown', 'unsure') and asked_at >= ?) where place = 1 order by asked_at desc, id desc`,
} as const;

/** A server's state row with today's counts. */
export interface State { notes: number; chars: number; seeded: number; server_name: string; name_at: number; staff_down: string; written: number; checked: number }

export const utcDay = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);
export const dayStart = (at = Date.now()) => Date.parse(`${utcDay(at)}T00:00:00Z`);
/** The ids in a JSON list (a question's notes). */
export const idList = (json: string): number[] => (JSON.parse(json || "[]") as unknown[]).map(Number).filter(Number.isInteger);

export async function readState(ctx: Ctx, guild: string): Promise<State | null> {
  const [row] = await ctx.sql.query<State>(
    `select s.notes, s.chars, s.seeded, s.server_name, s.name_at, s.staff_down, coalesce(d.written, 0) as written, coalesce(d.checked, 0) as checked
     from helpdesk_state s left join helpdesk_days d on d.guild_id = s.guild_id and d.day = ? where s.guild_id = ?`, utcDay(), guild);
  return row ?? null;
}

/** Note count and size, kept with every change to the notes. */
export async function refreshCounts(ctx: Ctx, guild: string): Promise<void> {
  await ctx.sql.exec(
    `update helpdesk_state set notes = (select count(*) from helpdesk_notes where guild_id = ?),
     chars = (select coalesce(sum(length(title) + length(body) + length(also)), 0) from helpdesk_notes where guild_id = ?) where guild_id = ?`,
    guild, guild, guild);
}

export async function setStaffDown(ctx: Ctx, guild: string, channel: string): Promise<void> {
  await ctx.sql.exec("update helpdesk_state set staff_down = ? where guild_id = ?", channel, guild);
}

export async function allNotes(ctx: Ctx, guild: string): Promise<Note[]> {
  return ctx.sql.query<Note>(NOTES_SQL.all, guild);
}

export async function getNote(ctx: Ctx, guild: string, id: number): Promise<Note | null> {
  const [row] = await ctx.sql.query<Note>(NOTES_SQL.one, guild, id);
  return row ?? null;
}

export async function notesById(ctx: Ctx, guild: string, ids: readonly number[]): Promise<Note[]> {
  if (!ids.length) return [];
  const rows = await ctx.sql.query<Note>(NOTES_SQL.ids, guild, JSON.stringify(ids));
  return ids.map(id => rows.find(row => row.id === id)).filter((row): row is Note => row !== undefined);
}

export async function notesFromMessage(ctx: Ctx, guild: string, message: string): Promise<Note[]> {
  return ctx.sql.query<Note>(NOTES_SQL.message, guild, message);
}

export async function countNotes(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>("select notes as n from helpdesk_state where guild_id = ?", guild);
  return row?.n ?? 0;
}

/** Add to the notes' use and rating counts. */
export async function bumpNotes(ctx: Ctx, guild: string, ids: readonly number[], column: "uses" | "helpful" | "unhelpful"): Promise<void> {
  if (!ids.length) return;
  await ctx.sql.exec(BUMP_SQL[column], guild, JSON.stringify(ids));
}

export async function getQuestion(ctx: Ctx, guild: string, id: number): Promise<Question | null> {
  const [row] = await ctx.sql.query<Question>(QUESTIONS_SQL.one, guild, id);
  return row ?? null;
}

export async function questionByMessage(ctx: Ctx, guild: string, message: string): Promise<Question | null> {
  const [row] = await ctx.sql.query<Question>(QUESTIONS_SQL.message, guild, message);
  return row ?? null;
}

/** The oldest question waiting for a turn, across every server. */
export async function oldestWaiting(ctx: Ctx): Promise<(Question & { guild: string }) | null> {
  const [row] = await ctx.sql.query<Question & { guild: string }>(QUESTIONS_SQL.waiting);
  return row ?? null;
}

export async function questionByAnswer(ctx: Ctx, guild: string, answer: string): Promise<Question | null> {
  const [row] = await ctx.sql.query<Question>(QUESTIONS_SQL.answer, guild, answer);
  return row ?? null;
}

/** Their newest question since `since`. */
export async function lastQuestion(ctx: Ctx, guild: string, user: string, since: number): Promise<Question | null> {
  const [row] = await ctx.sql.query<Question>(QUESTIONS_SQL.last, guild, user, since);
  return row ?? null;
}

/** How many of their questions today it answered or replied to (perPerson). */
export async function repliedToday(ctx: Ctx, guild: string, user: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>(
    "select count(*) as n from helpdesk_questions where guild_id = ? and user_id = ? and asked_at >= ? and mode <> ''", guild, user, dayStart());
  return row?.n ?? 0;
}

export interface NewQuestion {
  user: { id: string; name: string }; channel: string; message: string; text: string; norm: string; status: string; mode: string;
  quiet?: boolean; notes?: readonly number[]; best?: number; bestConf?: number; answer?: string;
}

/** A new question row; its id (1, 2, 3… per server). */
export async function addQuestion(ctx: Ctx, guild: string, q: NewQuestion): Promise<number> {
  const [row] = await ctx.sql.query<{ id: number }>(
    `insert into helpdesk_questions (guild_id, id, user_id, user_name, channel_id, message_id, text, norm, status, mode, quiet, notes, best, best_conf, answer, asked_at)
     values (?, (select coalesce(max(id), 0) + 1 from helpdesk_questions where guild_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning id`,
    guild, guild, q.user.id, q.user.name, q.channel, q.message, q.text, q.norm, q.status, q.mode, q.quiet ? 1 : 0,
    JSON.stringify(q.notes ?? []), q.best ?? 0, q.bestConf ?? 0, q.answer ?? "", Date.now());
  return row!.id;
}

export type QuestionChange = Partial<Pick<Question, "status" | "mode" | "notes" | "answer_id" | "answer" | "prompt" | "rating"
  | "card_id" | "card_kind" | "card_lines" | "card_done" | "claimed_by" | "staff_answer" | "people_at" | "handed_at">> & { answered_at?: number };
const CHANGEABLE: readonly string[] = ["status", "mode", "notes", "answer_id", "answer", "prompt", "rating", "card_id", "card_kind", "card_lines",
  "card_done", "claimed_by", "staff_answer", "people_at", "handed_at", "answered_at"];

export async function updateQuestion(ctx: Ctx, guild: string, id: number, change: QuestionChange): Promise<void> {
  const keys = Object.keys(change).filter(key => CHANGEABLE.includes(key));
  if (!keys.length) return;
  const set = keys.map(key => `${key} = ?`).join(", ");
  const sql = `update helpdesk_questions set ${set} where guild_id = ? and id = ?`;
  await ctx.sql.exec(sql, ...keys.map(key => (change as Record<string, string | number>)[key]!), guild, id);
}

/** Today's counts, added to. */
export type DayCounts = Partial<Record<"checked" | "asked" | "written" | "quoted" | "unsure" | "unknown" | "handed" | "helpful" | "unhelpful", number>>;
const DAY_COLUMNS = ["checked", "asked", "written", "quoted", "unsure", "unknown", "handed", "helpful", "unhelpful"] as const;

export async function bumpDay(ctx: Ctx, guild: string, counts: DayCounts): Promise<void> {
  const values = DAY_COLUMNS.map(column => counts[column] ?? 0);
  if (values.every(value => value === 0)) return;
  await ctx.sql.exec(
    `insert into helpdesk_days (guild_id, day, checked, asked, written, quoted, unsure, unknown, handed, helpful, unhelpful)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (guild_id, day) do update set checked = checked + excluded.checked,
     asked = asked + excluded.asked, written = written + excluded.written, quoted = quoted + excluded.quoted, unsure = unsure + excluded.unsure,
     unknown = unknown + excluded.unknown, handed = handed + excluded.handed, helpful = helpful + excluded.helpful, unhelpful = unhelpful + excluded.unhelpful`,
    guild, utcDay(), ...values);
}

/** The counts of the last 7 days (the weekly summary, the settings page). */
export async function weekCounts(ctx: Ctx, guild: string): Promise<{ asked: number; answered: number; helpful: number; unhelpful: number; unanswered: number }> {
  const since = Date.now() - 7 * 86_400_000;
  const [days] = await ctx.sql.query<{ asked: number; answered: number; helpful: number; unhelpful: number }>(
    `select coalesce(sum(asked), 0) as asked, coalesce(sum(written + quoted), 0) as answered, coalesce(sum(helpful), 0) as helpful,
     coalesce(sum(unhelpful), 0) as unhelpful from helpdesk_days where guild_id = ? and day >= ?`, guild, utcDay(since));
  const [open] = await ctx.sql.query<{ n: number }>(
    "select count(*) as n from helpdesk_questions where guild_id = ? and status in ('unknown', 'unsure') and asked_at >= ?", guild, since);
  return { asked: days?.asked ?? 0, answered: days?.answered ?? 0, helpful: days?.helpful ?? 0, unhelpful: days?.unhelpful ?? 0, unanswered: open?.n ?? 0 };
}

/** The unanswered questions since `since`, one per wording (the newest), with how often each was asked. */
export async function unansweredGroups(ctx: Ctx, guild: string, since: number): Promise<Array<Question & { times: number }>> {
  return ctx.sql.query<Question & { times: number }>(QUESTIONS_SQL.unanswered, guild, since);
}

/** Mark the unanswered questions worded the same way. */
export async function closeSameWording(ctx: Ctx, guild: string, norm: string, status: "answered" | "dismissed"): Promise<void> {
  await ctx.sql.exec("update helpdesk_questions set status = ? where guild_id = ? and norm = ? and status in ('unknown', 'unsure')", status, guild, norm);
}
