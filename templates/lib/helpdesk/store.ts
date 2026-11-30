// The help desk's tables, and the queries most files share. Every key starts with guild_id; Discord ids are TEXT; times
// are epoch ms. The word index (helpdesk_terms) is written by words.ts.
import type { Attachment, Ctx } from "camel-bots";
import { classifyRefusal, errorText, escapeMarkdown, fillTemplate, isBusy } from "../core/index.ts";
import { COPY, LIMITS } from "./config.ts";
import type { Asking } from "./ask.ts";
import type { HelpdeskCore } from "./settings.ts";

export const MIGRATIONS = [
  `create table if not exists helpdesk_notes (guild_id text not null, id integer not null, title text not null, body text not null,
    also text not null default '', source text not null default 'staff', source_channel text not null default '',
    source_message text not null default '', source_file text not null default '', author_id text not null default '',
    author_name text not null default '', created_at integer not null, updated_at integer not null, uses integer not null default 0,
    helpful integer not null default 0, unhelpful integer not null default 0, primary key (guild_id, id))`,
  "create index if not exists helpdesk_notes_message on helpdesk_notes (guild_id, source_message)",
  `create table if not exists helpdesk_state (guild_id text not null primary key, notes integer not null default 0,
    chars integer not null default 0, next_note integer not null default 1, seeded integer not null default 0,
    server_name text not null default '', name_at integer not null default 0, staff_down text not null default '',
    next_question integer not null default 1, ai_off text not null default '')`,
  `create table if not exists helpdesk_terms (guild_id text not null, term text not null, note_id integer not null,
    weight real not null, learned integer not null default 0, primary key (guild_id, term, note_id))`,
  "create index if not exists helpdesk_terms_note on helpdesk_terms (guild_id, note_id)",
  `create table if not exists helpdesk_questions (guild_id text not null, id integer not null, user_id text not null,
    user_name text not null, channel_id text not null, message_id text not null default '', text text not null,
    norm text not null, status text not null, mode text not null default '', quiet integer not null default 0,
    notes text not null default '[]', best integer not null default 0, best_conf real not null default 0,
    answer_id text not null default '', answer text not null default '',
    prompt text not null default '', rating integer not null default 0, cards text not null default '[]',
    card_lines text not null default '[]', card_done integer not null default 0,
    claimed_by text not null default '', staff_answer text not null default '', people_at integer not null default 0,
    handed_at integer not null default 0, handoff_at integer not null default 0, asked_at integer not null, answered_at integer not null default 0,
    primary key (guild_id, id))`,
  "create index if not exists helpdesk_questions_message on helpdesk_questions (guild_id, message_id)",
  "create index if not exists helpdesk_questions_answer on helpdesk_questions (guild_id, answer_id)",
  "create index if not exists helpdesk_questions_user on helpdesk_questions (guild_id, user_id, asked_at)",
  "create index if not exists helpdesk_questions_status on helpdesk_questions (guild_id, status, asked_at)",
  "create index if not exists helpdesk_questions_line on helpdesk_questions (status, asked_at)",
  "create table if not exists helpdesk_pings (guild_id text not null, user_id text not null, primary key (guild_id, user_id))",
  // A person's day: the checks run for them on `day`, and `told` (a day) when they were last told they had asked too much.
  `create table if not exists helpdesk_people (guild_id text not null, user_id text not null, day text not null default '',
    checks integer not null default 0, told text not null default '', primary key (guild_id, user_id))`,
  `create table if not exists helpdesk_days (guild_id text not null, day text not null, checked integer not null default 0,
    asked integer not null default 0, written integer not null default 0, quoted integer not null default 0,
    unsure integer not null default 0, unknown integer not null default 0, handed integer not null default 0,
    helpful integer not null default 0, unhelpful integer not null default 0, primary key (guild_id, day))`,
  "alter table helpdesk_questions add column edits integer not null default 0",
  "alter table helpdesk_questions add column prior_replies integer not null default 0",
  "alter table helpdesk_questions add column reply_to text default null",
  "alter table helpdesk_questions add column changed_reply text not null default ''",
  "alter table helpdesk_questions add column card_state text not null default '{}'",
];

export interface Note {
  id: number; title: string; body: string; also: string; source: string; source_channel: string; source_message: string;
  source_file: string; author_name: string; uses: number; helpful: number; unhelpful: number;
}

/**
 * A question someone asked, from the check to its end. `status`: waiting, answering, answered, quoted, unsure, unknown
 * (those two are the unanswered list), handed (passed to the staff), staff (only they can do it), limited, dismissed,
 * removed. `mode`: what it posted: notes, general, quote,
 * reply (a fixed one), private, agent ("" nothing).
 * `quiet`: asked in a help channel without addressing the bot. `cards`: its cards in the help requests channel, as JSON
 * [message id, kind] pairs (staff.ts). `card_state` keeps the channel by kind and staff action receipts.
 * `edits` counts re-asks and identifies the wording a turn used. `prior_replies` counts today's replaced
 * replies for the person's limit. `reply_to` is 'reply' for a Discord reply, '' for none, NULL from older versions.
 * The target id belongs to the pending prompt, which even older versions clear with the words. `changed_reply` identifies
 * only the bot's fixed changed-message notice.
 */
export interface Question {
  id: number; user_id: string; user_name: string; channel_id: string; message_id: string; text: string; norm: string;
  status: string; mode: string; quiet: number; notes: string; best: number; best_conf: number; answer_id: string;
  answer: string; prompt: string; rating: number; cards: string; card_lines: string; card_done: number;
  claimed_by: string; staff_answer: string; people_at: number; handed_at: number; handoff_at: number; asked_at: number;
  edits: number; prior_replies: number; reply_to: "reply" | "" | null; changed_reply: string; card_state: string;
}

/**
 * A server's state row with today's counts. `ai_off`: the hour (UTC) the bot's AI allowance ran out, so no AI is used
 * until the next one; it is set in every server's row at once, since the allowance is the bot's.
 */
export interface State { notes: number; chars: number; seeded: number; server_name: string; name_at: number; staff_down: string; ai_off: string; written: number; checked: number }

export const utcDay = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);
export const utcHour = (at = Date.now()) => new Date(at).toISOString().slice(0, 13);

/**
 * Asked privately (`faq ask`): by its mode, or by its shape (no message of its own, in a channel, not through another
 * module's agent), whatever mode its answer left. Its words are never posted, told or put in a note.
 */
export const askedPrivately = (q: Pick<Question, "mode" | "message_id" | "channel_id">) =>
  q.mode === "private" || (q.message_id === "" && q.mode !== "agent" && q.channel_id !== "");
export const agentKey = (guild: string, origin: string, kind: "message" | "interaction" | "retry") =>
  `hd-${kind}-${guild}-${origin}`;

/** While queued or answering, keep references for this attempt. Older turns kept only the earlier row number. */
export interface TurnState { key?: string; earlierId?: number; earlierEdits?: number; replyTo?: string; images?: Attachment[]; parent?: string; reask?: true }
export function turnState(prompt: string): TurnState {
  if (prompt === "reask") return { reask: true };
  if (prompt.startsWith("{")) return JSON.parse(prompt) as TurnState;
  return /^\d+$/.test(prompt) ? { earlierId: Number(prompt) } : {};
}

// Core can already have read a batch of timers when a clean retry starts. Give the retry its own timers.
export function turnTimerKey(id: number, key?: string): string {
  if (key?.startsWith("hd-retry-")) return `${id}-retry`;
  if (key?.startsWith("hd-edit-") || key?.startsWith("hd-redo-")) return `${id}-${key}`;
  return String(id);
}

export async function cancelTurnTimers(ctx: Ctx, guild: string, row: Question): Promise<void> {
  await ctx.sql.exec(`delete from core_timers where module = 'helpdesk' and guild = ?
    and kind in ('late', 'recheck', 'show', 'reask') and key = ?`, guild, turnTimerKey(row.id, turnState(row.prompt).key));
}

/** Move an existing idle timer up on close. An older in-flight question first gets its timer here or at turn end. */
export async function forgetQuestion(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question): Promise<void> {
  let key = turnState(row.prompt).key;
  if (aiPending(row)) {
    if (!key && row.status === "answering") {
      const [late] = await ctx.sql.query<{ data: string | null }>(
        "select data from core_timers where module = 'helpdesk' and guild = ? and kind = 'late' and key = ?", guild, String(row.id));
      if (late) key = late.data ? JSON.parse(late.data) as string : `hd-${guild}-${row.user_id}`;
    }
    if (key) {
      await core.timers.set({ guild, kind: "forget", key, when: 0, sooner: true });
      return;
    }
  }
  if (!key) return;
  const [timer] = await ctx.sql.query("select 1 from core_timers where module = 'helpdesk' and guild = ? and kind = 'forget' and key = ? and due > ?",
    guild, key, Date.now());
  if (timer) await core.timers.set({ guild, kind: "forget", key, when: 0, sooner: true });
}
/** The SQL counterpart to askedPrivately, and the part of a shown row that a follow-up mark may surface. */
export const NOT_PRIVATE = "mode != 'private' and not (message_id = '' and mode != 'agent' and channel_id != '')";
export const MARKED_ROW = `id in (select value from json_each(?)) and asked_at >= ? and ${NOT_PRIVATE}`;
/**
 * Every reader that lists or counts kept questions takes this condition, with today's help channels bound as JSON
 * (`shownIn`): never a question kept quietly outside a help channel. Before a help channel's threads stopped counting
 * as the channel (security ruling 24), quiet questions in them, private threads included, were kept with the thread's
 * id, which is never a help channel; those are hidden until they're deleted at 30 days. A help channel taken off the
 * list hides its quiet questions the same way.
 */
export const SHOWN = "not (quiet = 1 and channel_id not in (select value from json_each(?)))";
export const shownIn = (helpChannels: readonly string[]) => JSON.stringify(helpChannels);
/** SHOWN for one row read by its id (the page's actions on a question). */
export const shownRow = (q: Pick<Question, "quiet" | "channel_id">, helpChannels: readonly string[]) => !(q.quiet === 1 && !helpChannels.includes(q.channel_id));
export const WAITING = "handed_at > 0 and handoff_at = 0 and card_done = 0";
export const helpRequest = (q: Pick<Question, "handed_at" | "handoff_at">) => q.handed_at > 0 && q.handoff_at === 0;
export const waiting = (q: Question) => helpRequest(q) && q.card_done === 0;
export const aiPending = (q: Question) => q.status === "waiting" || q.status === "answering";

// A queued or active prompt names its conversation and earlier question (0 for none). Once erased, it
// records why. The message id still identifies the public question on repeated events, even after its link is gone.
export const erasedLine = (q: Question) => q.prompt === "deleted" ? COPY.deletedMessage : q.prompt === "edited" ? COPY.editedMessage : "";
export const questionWords = (q: Question) => erasedLine(q) || q.text;
export const questionMessage = (q: Question) => q.prompt === "deleted" ? "" : q.message_id;
// staff_answer holds the block added to a bot reply, or this receipt when staff reached the asker in a separate post.
export const STAFF_POSTED = "posted";
export const replyBlock = (q: Pick<Question, "staff_answer">) => q.staff_answer === STAFF_POSTED ? "" : q.staff_answer;
export const staffAnswered = (q: Question) => Boolean(q.staff_answer);
// A new request starts with status "handed", even when Teach already reached the asker.
export const answerHandled = (q: Question, followUp: boolean) => followUp && !helpRequest(q) ? staffAnswered(q) : q.status === "answered";
/** Teach's form for a question: one asking for a title of the staff's own when it was asked privately (its words stay out). */
export const teachForm = (q: Pick<Question, "mode" | "message_id" | "channel_id">) => (askedPrivately(q) ? "helpdesk-teach-private" : "helpdesk-teach");
/** The ids in a JSON list (a question's notes). */
export const idList = (json: string): number[] => (JSON.parse(json || "[]") as unknown[]).map(Number).filter(Number.isInteger);
const first = <T>(rows: T[]): T | null => rows[0] ?? null;

/** Core recognizes both Discord's per-event action cap and camel's temporary backlog. */
export const discordBusy = (error: unknown) => classifyRefusal(errorText(error)) === "busy" || isBusy(error);

/**
 * A catch for a Discord call that may fail harmlessly (a message gone, a channel closed): logged. Discord or camel
 * saying wait is thrown instead, so core tries the event again later rather than taking it as a no.
 */
export const unlessBusy = (what: string) => (error: unknown) => {
  if (isBusy(error)) throw error;
  console.warn(`[helpdesk] ${what}: ${errorText(error)}`);
};

export async function readState(ctx: Ctx, guild: string): Promise<State | null> {
  const state = first(await ctx.sql.query<State>(
    `select s.*, coalesce(d.written, 0) as written, coalesce(d.checked, 0) as checked
     from helpdesk_state s left join helpdesk_days d on d.guild_id = s.guild_id and d.day = ? where s.guild_id = ?`, utcDay(), guild));
  const hour = utcHour();
  if (state && await ctx.shared.kv.get<string>("helpdesk:ai-off") === hour) state.ai_off = hour;
  return state;
}

/** Note count and size, kept with every change to the notes. */
export async function refreshCounts(ctx: Ctx, guild: string): Promise<void> {
  await ctx.sql.exec(
    `update helpdesk_state set notes = (select count(*) from helpdesk_notes where guild_id = ?),
     chars = (select coalesce(sum(length(title) + length(body) + length(also)), 0) from helpdesk_notes where guild_id = ?) where guild_id = ?`,
    guild, guild, guild);
}

/** The help requests channel that stopped working ("" when it works): answers stop offering it. */
export async function setStaffDown(ctx: Ctx, guild: string, channel: string): Promise<void> {
  await ctx.sql.exec("update helpdesk_state set staff_down = ? where guild_id = ?", channel, guild);
}

export function allNotes(ctx: Ctx, guild: string): Promise<Note[]> {
  return ctx.sql.query<Note>("select * from helpdesk_notes where guild_id = ? order by id", guild);
}

export async function getNote(ctx: Ctx, guild: string, id: number): Promise<Note | null> {
  return first(await ctx.sql.query<Note>("select * from helpdesk_notes where guild_id = ? and id = ?", guild, id));
}

/** Notes by id, in the order given. */
export async function notesById(ctx: Ctx, guild: string, ids: readonly number[]): Promise<Note[]> {
  const rows = ids.length ? await ctx.sql.query<Note>("select * from helpdesk_notes where guild_id = ? and id in (select value from json_each(?))", guild, JSON.stringify(ids)) : [];
  return ids.flatMap(id => rows.filter(row => row.id === id));
}

export function notesFromMessage(ctx: Ctx, guild: string, message: string): Promise<Note[]> {
  return ctx.sql.query<Note>("select * from helpdesk_notes where guild_id = ? and source_message = ? order by id", guild, message);
}

const BUMP = {
  uses: "update helpdesk_notes set uses = uses + 1 where guild_id = ? and id in (select value from json_each(?))",
  helpful: "update helpdesk_notes set helpful = helpful + 1 where guild_id = ? and id in (select value from json_each(?))",
  unhelpful: "update helpdesk_notes set unhelpful = unhelpful + 1 where guild_id = ? and id in (select value from json_each(?))",
} as const;

/** Add to notes' use and rating counts. */
export async function bumpNotes(ctx: Ctx, guild: string, ids: readonly number[], column: keyof typeof BUMP): Promise<void> {
  if (ids.length) await ctx.sql.exec(BUMP[column], guild, JSON.stringify(ids));
}

export async function getQuestion(ctx: Ctx, guild: string, id: number): Promise<Question | null> {
  return first(await ctx.sql.query<Question>("select * from helpdesk_questions where guild_id = ? and id = ?", guild, id));
}

/** The manager page's follow-up marks, keyed by question id. Each value is the user who marked it. */
export async function questionChecks(ctx: Ctx, guild: string): Promise<Record<string, string>> {
  return (await ctx.kv.get<Record<string, string>>(`helpdesk:checks:${guild}`)) ?? {};
}

export const checkedIds = (checks: Record<string, string>) => JSON.stringify(Object.keys(checks).map(Number));

/** Release the claim while preserving the card's other history. */
export function withoutClaim(q: Pick<Question, "claimed_by" | "card_lines">): string[] {
  const claim = fillTemplate(COPY.onIt, { staff: escapeMarkdown(q.claimed_by) });
  return (JSON.parse(q.card_lines || "[]") as string[]).filter(line => line !== claim);
}

/** Set a mark, or clear it with an empty user id. A repeated press keeps the first marker. */
export async function setQuestionCheck(ctx: Ctx, guild: string, row: Question, by: string, helpChannels: readonly string[]): Promise<boolean> {
  const { id } = row;
  const checks = await questionChecks(ctx, guild);
  if (Boolean(checks[id]) === Boolean(by)) return true;
  delete checks[id];
  // Fixed SQL mirrors SHOWN and NOT_PRIVATE above. A question can also age out before the daily sweep.
  const kept = await ctx.sql.query<{ id: number }>(
    `select id from helpdesk_questions where guild_id = ?
     and not (quiet = ? and channel_id not in (select value from json_each(?)))
     and id in (select value from json_each(?)) and asked_at >= ?
     and mode != ? and not (message_id = ? and mode != ? and channel_id != ?)`,
    guild, 1, shownIn(helpChannels), checkedIds(checks), Date.now() - LIMITS.keepMs, "private", "", "agent", "");
  if (by && kept.length >= LIMITS.markedQuestions) return false;
  const next = Object.fromEntries(kept.map(row => [row.id, checks[row.id]!]));
  if (by) next[id] = by;
  await ctx.kv.set(`helpdesk:checks:${guild}`, next);
  // A pruned mark releases the same work as one cleared by hand. Read only those rows, not every kept card.
  const pruned = Object.keys(checks).filter(key => !next[key]).map(Number);
  const released = pruned.length ? await ctx.sql.query<Pick<Question, "id" | "claimed_by" | "card_lines" | "handed_at" | "handoff_at">>(
    "select id, claimed_by, card_lines, handed_at, handoff_at from helpdesk_questions where guild_id = ? and id in (select value from json_each(?)) and claimed_by != ''",
    guild, JSON.stringify(pruned)) : [];
  if (!by && row.claimed_by) released.push(row);
  const claims = released.filter(q => !helpRequest(q)).map(q => [q.id, withoutClaim(q)]);
  if (claims.length) {
    await ctx.sql.exec(`update helpdesk_questions set claimed_by = '', card_lines = json_extract(j.value, '$[1]')
      from json_each(?) j where guild_id = ? and helpdesk_questions.id = json_extract(j.value, '$[0]')`, JSON.stringify(claims), guild);
  }
  if (pruned.length) {
    await ctx.sql.exec(`delete from helpdesk_questions where guild_id = ? and prompt = ?
      and not (handed_at > ? and handoff_at = ? and card_done = ?) and id in (select value from json_each(?))`,
      guild, "deleted", 0, 0, 0, JSON.stringify(pruned));
  }
  return true;
}

/** A deleted question stays only while someone still has a follow-up to do. */
export async function dropFinishedDeletion(ctx: Ctx, guild: string, row: Question, helpChannels: readonly string[]): Promise<void> {
  if (row.prompt !== "deleted" || waiting(row)) return;
  if (shownRow(row, helpChannels) && !askedPrivately(row) && row.asked_at >= Date.now() - LIMITS.keepMs && (await questionChecks(ctx, guild))[row.id]) return;
  await ctx.sql.exec("delete from helpdesk_questions where guild_id = ? and id = ?", guild, row.id);
}

const BY = {
  message_id: "select * from helpdesk_questions where guild_id = ? and message_id = ?",
  answer_id: "select * from helpdesk_questions where guild_id = ? and answer_id = ?",
} as const;

/** The question a message asked (`message_id`), or whose answer it is (`answer_id`). */
export async function questionBy(ctx: Ctx, guild: string, column: keyof typeof BY, message: string): Promise<Question | null> {
  return first(await ctx.sql.query<Question>(BY[column], guild, message));
}

/** A Discord reply the help desk recorded, including a changed-message notice still waiting for Discord. */
export async function recordedReply(ctx: Ctx, guild: string, message: string): Promise<boolean> {
  const [recorded] = await ctx.sql.query(
    `select 1 from helpdesk_questions where guild_id = ? and answer_id = ?
     union all select 1 from helpdesk_questions where guild_id = ? and changed_reply = ?
     union all select 1 from core_timers where module = 'helpdesk' and guild = ? and kind = 'show'
       and json_extract(data, '$.changed') = 1 and json_extract(data, '$.message') = ? limit 1`,
    guild, message, guild, message, guild, message);
  return Boolean(recorded);
}

/** askerToday gives an eligible answer priority at any age. A different recorded answer or a changed-message notice supplies no context. */
export async function replyContext(ctx: Ctx, q: Asking, recent: Question | null): Promise<Question | null> {
  if (!q.replyTo || recent?.answer_id === q.replyTo) return recent;
  return await recordedReply(ctx, q.guild, q.replyTo) ? null : recent;
}

/** The oldest question waiting for a turn, across every server. */
export async function oldestWaiting(ctx: Ctx): Promise<(Question & { guild_id: string }) | null> {
  return first(await ctx.sql.query<Question & { guild_id: string }>(OLDEST_WAITING));
}
const OLDEST_WAITING = `select * from helpdesk_questions where status = 'waiting' and ${NOT_PRIVATE}
    and text != '' and prompt not in ('edited', 'deleted') order by asked_at, id limit 1`;

export interface Asker {
  /** Their questions today it replied to (perPerson). */
  replied: number;
  /** Checks run for them today (checksPerPerson), and whether they were told today that they had asked too much. */
  checks: number; told: boolean;
  /** The answer they replied to, or their latest question for context. */
  earlier: Question | null;
}

const SAME_CHANNEL = `guild_id = ? and user_id = ? and channel_id = ? and (${NOT_PRIVATE}) = ?`;

/** Recheck the source of a finished turn, including turns started before this version recorded edit counts. */
export async function contextIntact(ctx: Ctx, guild: string, q: Question, id: number, edits: number): Promise<boolean> {
  const [row] = await ctx.sql.query(CONTEXT_INTACT, guild, q.user_id, q.channel_id, askedPrivately(q) ? 0 : 1, id, edits);
  return Boolean(row);
}
const CONTEXT_INTACT = `select 1 from helpdesk_questions where ${SAME_CHANNEL} and id = ? and edits = ?
    and text != '' and prompt not in ('edited', 'deleted')`;

// An explicit reply can still thank the bot for an edited question. Its text is already empty.
// Private answers stream, so only earlier commands, which have no editable Discord source, may supply their context.
const ASKER_TODAY = `select (select coalesce(sum(prior_replies + (mode <> '')), 0) from helpdesk_questions where guild_id = ? and user_id = ? and asked_at >= ?) as replied,
  coalesce((select checks from helpdesk_people where guild_id = ? and user_id = ? and day = ?), 0) as checks,
  coalesce((select told = ? from helpdesk_people where guild_id = ? and user_id = ?), 0) as told, q.*
  from (select 1) left join (select * from helpdesk_questions where ${SAME_CHANNEL} and (asked_at >= ? or answer_id = ?) and id != ?
    and (? = 0 or message_id = '') and (text != '' or answer_id = ?)
    order by (answer_id = ?) desc, asked_at desc, id desc limit 1) q`;

/** Daily limits count all of the member's questions in this server. Context stays in the channel and visibility of this ask. */
export async function askerToday(ctx: Ctx, q: Asking, since: number): Promise<Asker> {
  const guild = q.guild, user = q.user.id;
  const [row] = await ctx.sql.query<Question & { replied: number; checks: number; told: number }>(ASKER_TODAY,
    guild, user, Date.parse(utcDay()), guild, user, utcDay(), utcDay(), guild, user,
    guild, user, q.channel, q.private ? 0 : 1, since, q.replyTo, q.edit?.row.id ?? 0, q.private, q.replyTo, q.replyTo);
  return { replied: row!.replied, checks: row!.checks, told: row!.told === 1, earlier: row!.id === null ? null : row! };
}

const QUEUED_EARLIER = `select text, edits from helpdesk_questions where ${SAME_CHANNEL} and id = ?
  and (case when ? = '' then asked_at >= ? else answer_id = ? end) and text != '' and prompt not in ('edited', 'deleted')`;

/** A public question getting its place in line re-reads the earlier words, including for rows queued before this rule. */
export async function queuedEarlier(ctx: Ctx, q: Question & { guild_id: string }, queued: TurnState): Promise<Pick<Question, "text" | "edits"> | null> {
  const { earlierId } = queued;
  if (!earlierId || earlierId === q.id || (!q.edits && earlierId > q.id)) return null;
  const target = q.reply_to === "reply" ? queued.replyTo ?? "" : "";
  const [row] = await ctx.sql.query<Pick<Question, "text" | "edits">>(QUEUED_EARLIER,
    q.guild_id, q.user_id, q.channel_id, 1, earlierId, target, Date.now() - LIMITS.followUpMs, target);
  return row ?? null;
}

/** One more check run for them today. */
export async function countCheck(ctx: Ctx, guild: string, user: string): Promise<void> {
  await ctx.sql.exec(
    `insert into helpdesk_people (guild_id, user_id, day, checks) values (?, ?, ?, 1) on conflict (guild_id, user_id)
     do update set checks = case when day = excluded.day then checks + 1 else 1 end, day = excluded.day`, guild, user, utcDay());
}

/** They were told today that they had asked too much. */
export async function markTold(ctx: Ctx, guild: string, user: string): Promise<void> {
  await ctx.sql.exec(
    "insert into helpdesk_people (guild_id, user_id, told) values (?, ?, ?) on conflict (guild_id, user_id) do update set told = excluded.told", guild, user, utcDay());
}

export interface NewQuestion {
  user: { id: string; name: string }; channel: string; message: string; text: string; norm: string; status: string; mode: string;
  quiet?: boolean; notes?: readonly number[]; best?: number; bestConf?: number; answer?: string; answerId?: string; handedAt?: number;
  replyTo?: string | null;
}

/**
 * The next question's number in this server. Deleting a committed question leaves the counter alone.
 * Rolling back its event also rolls back the counter. The server's state row must exist.
 */
export async function nextQuestionId(ctx: Ctx, guild: string): Promise<number> {
  const [next] = await ctx.sql.query<{ id: number }>("update helpdesk_state set next_question = next_question + 1 where guild_id = ? returning next_question - 1 as id", guild);
  return next!.id;
}

/** A new question row, with the id nextQuestionId gave. */
export async function addQuestion(ctx: Ctx, guild: string, id: number, q: NewQuestion): Promise<void> {
  await ctx.sql.exec(
    `insert into helpdesk_questions (guild_id, id, user_id, user_name, channel_id, message_id, text, norm, status, mode, quiet, notes, best, best_conf, answer, answer_id, handed_at, asked_at, reply_to)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, id, q.user.id, q.user.name, q.channel, q.message, q.text, q.norm, q.status, q.mode, q.quiet ? 1 : 0,
    JSON.stringify(q.notes ?? []), q.best ?? 0, q.bestConf ?? 0, q.answer ?? "", q.answerId ?? "", q.handedAt ?? 0, Date.now(), q.replyTo ? "reply" : "");
}

/** The only update that can store new wording. All other changes can only erase it. */
export async function beginReask(ctx: Ctx, guild: string, row: Question, text: string, norm: string, at: number, quiet: boolean): Promise<void> {
  const prior = utcDay(row.asked_at) === utcDay(at) ? row.prior_replies + Number(Boolean(row.mode)) : 0;
  const prompt = JSON.stringify({ reask: true, parent: turnState(row.prompt).parent });
  await ctx.sql.exec(
    `update helpdesk_questions set text = ?, norm = ?, edits = edits + 1, prior_replies = ?, asked_at = ?,
     status = 'answering', quiet = ?, prompt = ?, reply_to = case when reply_to = '' then '' else null end, changed_reply = '', card_state = '{}',
     answer = '', mode = '', notes = '[]', best = 0, best_conf = 0,
     rating = 0 where guild_id = ? and id = ?`, text, norm, prior, at, quiet ? 1 : 0, prompt, guild, row.id);
}

export type QuestionChange = Partial<Omit<Question, "id" | "user_id" | "user_name" | "channel_id" | "message_id" | "text" | "norm" | "asked_at" | "edits" | "prior_replies" | "reply_to">>
  & { text?: ""; norm?: ""; asked_at?: never; answered_at?: number; reply_to?: "reply" | "" };

/** Change a question's row. The column names are the typed keys its callers wrote, never people's input. */
export async function updateQuestion(ctx: Ctx, guild: string, id: number, change: QuestionChange): Promise<void> {
  const keys = Object.keys(change);
  if (!keys.length) return;
  const sql = `update helpdesk_questions set ${keys.map(key => `${key} = ?`).join(", ")} where guild_id = ? and id = ?`;
  await ctx.sql.exec(sql, ...keys.map(key => (change as Record<string, string | number>)[key]!), guild, id);
}

const DAY = ["checked", "asked", "written", "quoted", "unsure", "unknown", "handed", "helpful", "unhelpful"] as const;
/** Today's counts, added to. */
export type DayCounts = Partial<Record<(typeof DAY)[number], number>>;

export async function bumpDay(ctx: Ctx, guild: string, counts: DayCounts): Promise<void> {
  if (!DAY.some(column => counts[column])) return;
  await ctx.sql.exec(
    `insert into helpdesk_days (guild_id, day, checked, asked, written, quoted, unsure, unknown, handed, helpful, unhelpful)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (guild_id, day) do update set checked = checked + excluded.checked,
     asked = asked + excluded.asked, written = written + excluded.written, quoted = quoted + excluded.quoted, unsure = unsure + excluded.unsure,
     unknown = unknown + excluded.unknown, handed = handed + excluded.handed, helpful = helpful + excluded.helpful, unhelpful = unhelpful + excluded.unhelpful`,
    guild, utcDay(), ...DAY.map(column => counts[column] ?? 0));
}

// Statements made of fixed pieces only (SHOWN is fixed text with its own `?`): every value is a bound parameter.
const WEEK_SQL = `select coalesce(sum(asked), 0) as asked, coalesce(sum(written + quoted), 0) as answered, coalesce(sum(helpful), 0) as helpful,
  coalesce(sum(unhelpful), 0) as unhelpful, (select count(*) from helpdesk_questions where guild_id = ? and status in ('unknown', 'unsure')
  and asked_at >= ? and ${SHOWN}) as unanswered from helpdesk_days where guild_id = ? and day >= ?`;
// An erased question has no wording to share with another one. SQLite keeps its integer id distinct from text.
export const WORDING = "case when text = '' then id else norm end";
const UNANSWERED_SQL = `select * from (select *, count(*) over (partition by ${WORDING}) as times, row_number() over (partition by ${WORDING} order by asked_at desc, id desc) as place
  from helpdesk_questions where guild_id = ? and status in ('unknown', 'unsure') and asked_at >= ? and ${SHOWN}) where place = 1 order by asked_at desc, id desc`;

/** The last 7 days (the weekly summary, the settings page). `helpChannels`: today's, for SHOWN. */
export async function weekCounts(ctx: Ctx, guild: string, helpChannels: readonly string[]): Promise<{ asked: number; answered: number; helpful: number; unhelpful: number; unanswered: number }> {
  const since = Date.now() - 7 * 86_400_000;
  const [week] = await ctx.sql.query<{ asked: number; answered: number; helpful: number; unhelpful: number; unanswered: number }>(
    WEEK_SQL, guild, since, shownIn(helpChannels), guild, utcDay(since));
  return week!;
}

/** The unanswered questions since `since`, one per wording (the newest), with how often each was asked. `helpChannels`: today's, for SHOWN. */
export function unansweredGroups(ctx: Ctx, guild: string, since: number, helpChannels: readonly string[]): Promise<Array<Question & { times: number }>> {
  return ctx.sql.query<Question & { times: number }>(UNANSWERED_SQL, guild, since, shownIn(helpChannels));
}

const SAME_OPEN = `guild_id = ? and ${WORDING} = ? and status in ('unknown', 'unsure') and ${SHOWN}`;
const CLOSE_SQL = `update helpdesk_questions set status = ? where ${SAME_OPEN}`;
const FORGET_SAME_SQL = `update core_timers set due = ? where module = 'helpdesk' and guild = ? and kind = 'forget' and due > ?
  and key in (select case when json_valid(prompt) then json_extract(prompt, '$.key') end
  from helpdesk_questions where ${SAME_OPEN})`;

/**
 * Close the unanswered questions worded the same way, returning how many changed: only those the lists show (SHOWN,
 * with today's `helpChannels`), so the count is the one the window gave. Hidden ones are left to age out.
 */
export async function closeSameWording(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, status: "answered" | "dismissed", helpChannels: readonly string[]): Promise<number> {
  const wording = row.text ? row.norm : row.id, shown = shownIn(helpChannels), now = Date.now();
  // A wording can close many questions. Move just their live timers in one write, then wake core's alarm once.
  const moved = await ctx.sql.exec(FORGET_SAME_SQL, now, guild, now, guild, wording, shown);
  if (moved.changes) {
    const [first] = await ctx.sql.query<{ key: string }>("select key from core_timers where module = 'helpdesk' and guild = ? and kind = 'forget' and due = ? limit 1", guild, now);
    await core.timers.set({ guild, kind: "forget", key: first!.key, when: 0, sooner: true });
  }
  const { changes } = await ctx.sql.exec(CLOSE_SQL, status, guild, wording, shown);
  return changes;
}
