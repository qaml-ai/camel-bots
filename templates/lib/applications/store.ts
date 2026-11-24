// Applications' tables, and every query on them. Every key starts with guild_id; Discord ids are text. Numbers come from
// applications_state's counter (rows get deleted, so max + 1 could hand one out twice). JSON columns are parsed here.
import type { Ctx, SqlValue } from "camel-bots";
import { DEFAULT_POSITIONS, contentHash, contentOf, type CodePosition, type Content, type Question } from "./positions.ts";

export const MIGRATIONS = [
  "create table if not exists applications_positions (guild_id text not null, id text not null, open integer not null default 1, give_roles text not null default '[]', take_roles text not null default '[]', required_roles text not null default '[]', reviewer_roles text not null default '[]', review_channel text, min_account_days integer not null default 0, min_member_days integer not null default 0, sort integer not null default 0, removed integer not null default 0, custom text, based_on text, updated_at integer not null default 0, primary key (guild_id, id))",
  `create table if not exists applications_apps (guild_id text not null, number integer not null, position_id text not null, position_name text not null, emoji text not null default '',
    user_id text not null, user_name text not null default '', status text not null, questions text not null, step integer not null default 0, changing integer not null default -1,
    question_messages text not null default '{}', held text, told_waiting integer not null default 0, thread_id text not null default '', check_message_id text not null default '',
    sent_message_id text not null default '', review_channel text not null default '', review_message_id text not null default '', announce_channel text not null default '',
    announce_message_id text not null default '', pinged text not null default '[]', facts text, started_at integer not null, last_at integer not null, sent_at integer,
    decided_at integer, decided_by text not null default '', reason text not null default '', reapply_at integer, given_roles text not null default '[]',
    taken_roles text not null default '[]', failed_roles text not null default '[]', outcome text, ai text, nudged integer not null default 0,
    reminded integer not null default 0, reopened_by text not null default '', reopened_at integer, answers_deleted_at integer, updated_at integer not null default 0,
    primary key (guild_id, number))`,
  "create index if not exists applications_apps_thread on applications_apps (guild_id, thread_id)",
  "create index if not exists applications_apps_user on applications_apps (guild_id, user_id)",
  "create index if not exists applications_apps_status on applications_apps (guild_id, status)",
  "create table if not exists applications_answers (guild_id text not null, number integer not null, question_id text not null, text text not null default '', files text, message_id text not null default '', hash text, at integer not null, primary key (guild_id, number, question_id))",
  "create index if not exists applications_answers_hash on applications_answers (guild_id, hash)",
  "create table if not exists applications_votes (guild_id text not null, number integer not null, user_id text not null, vote integer not null, at integer not null, primary key (guild_id, number, user_id))",
  "create table if not exists applications_notes (guild_id text not null, number integer not null, id integer not null, user_id text not null, text text not null, at integer not null, primary key (guild_id, number, id))",
  "create table if not exists applications_pings (guild_id text not null, user_id text not null, at integer not null, primary key (guild_id, user_id))",
  "create table if not exists applications_panels (guild_id text not null, channel_id text not null, message_id text not null, version text not null, at integer not null, primary key (guild_id, channel_id))",
  "create table if not exists applications_state (guild_id text not null primary key, next_number integer not null default 1, setup_by text not null default '', made_channel text not null default '')",
];

const list = (json: string | null | undefined): string[] => (json ? JSON.parse(json) as string[] : []);

// Positions -----------------------------------------------------------------------------------------------------------

/** A position as a server has it: its words (the code's, or the server's own copy) and what it does there. */
export interface Position extends Content {
  id: string;
  open: boolean;
  giveRoles: string[];
  takeRoles: string[];
  requiredRoles: string[];
  /** Its own reviewers, instead of the usual ones (empty: the usual). */
  reviewerRoles: string[];
  reviewChannel: string | null;
  minAccountDays: number;
  minMemberDays: number;
  sort: number;
  removed: boolean;
  /** "code": the code's words; "own": the server's copy of a code position; "server": made in Discord. */
  origin: "code" | "own" | "server";
  /** For "own": the hash of the code's words it was copied from. */
  basedOn: string | null;
}

type PositionRow = {
  id: string; open: number; give_roles: string; take_roles: string; required_roles: string; reviewer_roles: string; review_channel: string | null;
  min_account_days: number; min_member_days: number; sort: number; removed: number; custom: string | null; based_on: string | null;
};

/** The code's version of a position, or undefined for one made in Discord. */
export const codePosition = (id: string): CodePosition | undefined => DEFAULT_POSITIONS.find(code => code.id === id);

/** Whether the code's version changed since this server copied it. */
export const changedSince = (position: Position) => position.origin === "own" && position.basedOn !== contentHash(codePosition(position.id)!);

function toPosition(code: CodePosition | undefined, row: PositionRow | undefined, index: number): Position | null {
  const custom = row?.custom ? JSON.parse(row.custom) as Content : null;
  const words = custom ?? (code ? contentOf(code) : null);
  if (!words) return null;
  return {
    ...words, id: code?.id ?? row!.id,
    open: row ? row.open === 1 : code?.open ?? true,
    giveRoles: list(row?.give_roles), takeRoles: list(row?.take_roles), requiredRoles: list(row?.required_roles), reviewerRoles: list(row?.reviewer_roles),
    reviewChannel: row?.review_channel || null,
    minAccountDays: row?.min_account_days ?? code?.minAccountDays ?? 0, minMemberDays: row?.min_member_days ?? code?.minMemberDays ?? 0,
    sort: row?.sort ?? index, removed: row?.removed === 1,
    origin: !code ? "server" : custom ? "own" : "code", basedOn: row?.based_on ?? null,
  };
}

/** The code's positions as a server that changed none of them has them. */
export const defaultPositions = (): Position[] => DEFAULT_POSITIONS.map((code, index) => toPosition(code, undefined, index)!);

/** Every position of a server, removed ones too (their waiting applications can still be decided), in panel order. */
export async function listPositions(ctx: Ctx, guild: string): Promise<Position[]> {
  const rows = await ctx.sql.query<PositionRow>("select * from applications_positions where guild_id = ?", guild);
  const byId = new Map(rows.map(row => [row.id, row]));
  const found = [
    ...DEFAULT_POSITIONS.map((code, index) => toPosition(code, byId.get(code.id), index)),
    ...rows.filter(row => !codePosition(row.id)).map(row => toPosition(undefined, row, 0)),
  ];
  return found.filter((position): position is Position => position !== null).sort((a, b) => a.sort - b.sort);
}

export async function savePosition(ctx: Ctx, guild: string, p: Position): Promise<void> {
  const custom = p.origin === "code" ? null : JSON.stringify(contentOf(p));
  // One row a position: replace it whole, which is shorter than naming every column twice.
  await ctx.sql.exec(
    `insert or replace into applications_positions (guild_id, id, open, give_roles, take_roles, required_roles, reviewer_roles, review_channel, min_account_days, min_member_days, sort, removed, custom, based_on, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, p.id, p.open, JSON.stringify(p.giveRoles), JSON.stringify(p.takeRoles), JSON.stringify(p.requiredRoles), JSON.stringify(p.reviewerRoles), p.reviewChannel,
    p.minAccountDays, p.minMemberDays, p.sort, p.removed, custom, p.origin === "own" ? p.basedOn : null, Date.now(),
  );
}

// Applications --------------------------------------------------------------------------------------------------------

export type Status = "drafting" | "waiting" | "interview" | "accepted" | "denied" | "withdrawn" | "cancelled" | "expired";

/** What the review card says about the applicant, worked out once at Send. */
export interface Facts { avatar: string; joinedAt: number | null; before: number; lastOutcome: string; lastAt: number }

/** AI notes and the free flags, per question id (ai.ts). `state` "off": AI notes were off, the free flags only. */
export interface Notes {
  state: "off" | "reading" | "done" | "failed";
  why?: "budget" | "time";
  /** 0 to 4 (shown as 1 to 5). */
  overall?: number;
  summary?: string;
  /** 0 to 3: doesn't answer it, weak, fair, strong. */
  fit: Record<string, number>;
  flags: Record<string, string[]>;
}

/** At a decision: they had left, the position gives no role, the thread was gone, verification said no, take-aways it couldn't take. */
export interface Outcome { left?: boolean; noRole?: boolean; threadGone?: boolean; grantFailed?: boolean; takeFailed?: string[]; /** Still held from a Reopen that couldn't take them back, and not given by the position now. */ kept?: string[] }

export interface App {
  guild_id: string; number: number; position_id: string; position_name: string; emoji: string; user_id: string; user_name: string; status: Status;
  /** The questions as they were when it started: changes to the position don't reach it. */
  questions: Question[];
  /** The question being asked (its index); questions.length at the check card. */
  step: number;
  /** A question being changed from the check card, or -1. */
  changing: number;
  /** Every question message posted in the thread: message id → question index (replies and old buttons find theirs). */
  question_messages: Record<string, number>;
  /** A held non-answer: which question, and what was said. */
  held: { i: number; text: string } | null;
  told_waiting: number; thread_id: string; check_message_id: string; sent_message_id: string;
  review_channel: string; review_message_id: string; announce_channel: string; announce_message_id: string;
  /** Who the card pinged when it was first posted (user ids, and the role as "&id"). */
  pinged: string[];
  facts: Facts | null;
  started_at: number;
  /** The last answer (or the start): Time to finish runs from here. */
  last_at: number;
  sent_at: number | null; decided_at: number | null; decided_by: string; reason: string;
  /** null: the usual wait after a no; 0: they may apply now; -1: never for this position. */
  reapply_at: number | null;
  given_roles: string[]; taken_roles: string[]; failed_roles: string[];
  /** What else the decision ran into, for the card's role lines. */
  outcome: Outcome | null;
  ai: Notes | null; nudged: number; reminded: number; reopened_by: string; reopened_at: number | null; answers_deleted_at: number | null;
}

const JSON_FIELDS = ["questions", "question_messages", "held", "pinged", "facts", "given_roles", "taken_roles", "failed_roles", "outcome", "ai"];

function toApp(row: Record<string, SqlValue>): App {
  const app: Record<string, unknown> = { ...row };
  for (const field of JSON_FIELDS) app[field] = typeof row[field] === "string" ? JSON.parse(row[field] as string) : null;
  return app as unknown as App;
}

const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

/**
 * Every column an application changes after it starts, in this order (the position, person and questions never do).
 * Written whole: a statement built from field names (`update … set ${key} = ?`) is what templates must not do, and the
 * draft lint (src/api/draft-lint.ts) says so, so this stays one fixed statement.
 */
const WRITE = "update applications_apps set status = ?, step = ?, changing = ?, question_messages = ?, held = ?, told_waiting = ?, thread_id = ?, check_message_id = ?, sent_message_id = ?, review_channel = ?, review_message_id = ?, announce_channel = ?, announce_message_id = ?, pinged = ?, facts = ?, last_at = ?, sent_at = ?, decided_at = ?, decided_by = ?, reason = ?, reapply_at = ?, given_roles = ?, taken_roles = ?, failed_roles = ?, outcome = ?, ai = ?, nudged = ?, reminded = ?, reopened_by = ?, reopened_at = ?, answers_deleted_at = ?, updated_at = ? where guild_id = ? and number = ?";
const WRITE_IF = `${WRITE} and status in (?, ?)`;
const written = (a: App): SqlValue[] => [
  a.status, a.step, a.changing, json(a.question_messages), json(a.held), a.told_waiting, a.thread_id, a.check_message_id, a.sent_message_id, a.review_channel,
  a.review_message_id, a.announce_channel, a.announce_message_id, json(a.pinged), json(a.facts), a.last_at, a.sent_at, a.decided_at, a.decided_by, a.reason,
  a.reapply_at, json(a.given_roles), json(a.taken_roles), json(a.failed_roles), json(a.outcome), json(a.ai), a.nudged, a.reminded, a.reopened_by, a.reopened_at,
  a.answers_deleted_at,
];

/**
 * Change an application, and the copy of it in hand: whether it changed. With `when` (one or two statuses), only while
 * its status is one of those: of two reviewers deciding at once, one wins.
 */
export async function saveApp(ctx: Ctx, app: App, changes: Partial<App>, when?: readonly Status[]): Promise<boolean> {
  const params = [...written({ ...app, ...changes }), Date.now(), app.guild_id, app.number];
  const done = when ? await ctx.sql.exec(WRITE_IF, ...params, when[0]!, when[1] ?? when[0]!) : await ctx.sql.exec(WRITE, ...params);
  if (done.changes) Object.assign(app, changes);
  return done.changes > 0;
}

/** The next application number in a server. */
export async function nextNumber(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>(
    "insert into applications_state (guild_id, next_number) values (?, 2) on conflict (guild_id) do update set next_number = applications_state.next_number + 1 returning next_number - 1 as n", guild);
  return row!.n;
}

/** A new draft. */
export async function insertApp(ctx: Ctx, guild: string, app: Pick<App, "number" | "position_id" | "position_name" | "emoji" | "user_id" | "user_name" | "questions">): Promise<void> {
  const now = Date.now();
  await ctx.sql.exec(
    "insert into applications_apps (guild_id, number, position_id, position_name, emoji, user_id, user_name, status, questions, started_at, last_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, 'drafting', ?, ?, ?, ?)",
    guild, app.number, app.position_id, app.position_name, app.emoji, app.user_id, app.user_name, JSON.stringify(app.questions), now, now, now);
}

export async function deleteApp(ctx: Ctx, guild: string, number: number): Promise<void> {
  await ctx.sql.exec("delete from applications_apps where guild_id = ? and number = ?", guild, number);
}

export async function getApp(ctx: Ctx, guild: string, number: number): Promise<App | null> {
  const [row] = await ctx.sql.query("select * from applications_apps where guild_id = ? and number = ?", guild, number);
  return row ? toApp(row) : null;
}

/** The hot path: a draft or waiting application in this thread, or null (one indexed query). */
export async function appInThread(ctx: Ctx, guild: string, thread: string): Promise<App | null> {
  const [row] = await ctx.sql.query("select * from applications_apps where guild_id = ? and thread_id = ? and status in ('drafting', 'waiting')", guild, thread);
  return row ? toApp(row) : null;
}

/** Someone's applications here, newest first. */
export async function appsOf(ctx: Ctx, guild: string, user: string): Promise<App[]> {
  return (await ctx.sql.query("select * from applications_apps where guild_id = ? and user_id = ? order by number desc", guild, user)).map(toApp);
}

/** A server's applications waiting for a decision (or in interview), oldest first. */
export async function waitingApps(ctx: Ctx, guild: string): Promise<App[]> {
  return (await ctx.sql.query("select * from applications_apps where guild_id = ? and status in ('waiting', 'interview') order by number limit 500", guild)).map(toApp);
}

/** Waiting applications with no review card, oldest first: what Post the cards again posts. */
export async function cardless(ctx: Ctx, guild: string, from = 0): Promise<App[]> {
  return (await ctx.sql.query("select * from applications_apps where guild_id = ? and number >= ? and status in ('waiting', 'interview') and review_message_id = '' order by number limit 100", guild, from)).map(toApp);
}

export async function countDrafts(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>("select count(*) as n from applications_apps where guild_id = ? and status = 'drafting'", guild);
  return row?.n ?? 0;
}

/** Counts by status and position, of applications sent since `since`. */
export async function sentSince(ctx: Ctx, guild: string, since: number): Promise<Array<{ position_id: string; status: Status; n: number }>> {
  return ctx.sql.query("select position_id, status, count(*) as n from applications_apps where guild_id = ? and sent_at >= ? group by position_id, status", guild, since);
}

// Answers, votes, notes -----------------------------------------------------------------------------------------------

export interface Answer {
  question_id: string;
  text: string;
  /** A file answer: the files' names, and a link to the message (Discord's file links expire in a day). */
  files: { names: string[]; link: string } | null;
  message_id: string;
  hash: string | null;
  at: number;
}

export async function listAnswers(ctx: Ctx, guild: string, number: number): Promise<Map<string, Answer>> {
  const rows = await ctx.sql.query<Answer & { files: string | null }>("select question_id, text, files, message_id, hash, at from applications_answers where guild_id = ? and number = ?", guild, number);
  return new Map(rows.map(row => [row.question_id, { ...row, files: row.files ? JSON.parse(row.files) : null }]));
}

export async function saveAnswer(ctx: Ctx, guild: string, number: number, answer: Answer): Promise<void> {
  await ctx.sql.exec(
    "insert or replace into applications_answers (guild_id, number, question_id, text, files, message_id, hash, at) values (?, ?, ?, ?, ?, ?, ?, ?)",
    guild, number, answer.question_id, answer.text, answer.files ? JSON.stringify(answer.files) : null, answer.message_id, answer.hash, answer.at,
  );
}

export async function clearAnswer(ctx: Ctx, guild: string, number: number, question: string): Promise<void> {
  await ctx.sql.exec("delete from applications_answers where guild_id = ? and number = ? and question_id = ?", guild, number, question);
}

/** What people wrote about an application: its answers, votes and notes. */
export async function deleteWritten(ctx: Ctx, guild: string, number: number): Promise<void> {
  await ctx.sql.exec("delete from applications_answers where guild_id = ? and number = ?", guild, number);
  await ctx.sql.exec("delete from applications_votes where guild_id = ? and number = ?", guild, number);
  await ctx.sql.exec("delete from applications_notes where guild_id = ? and number = ?", guild, number);
}

/** Other members' answers with these hashes ("same as Cy's answer"): the hash, whose, and when. */
export async function copiesOf(ctx: Ctx, guild: string, user: string, hashes: string[]): Promise<Array<{ hash: string; user_name: string; at: number }>> {
  if (!hashes.length) return [];
  return ctx.sql.query(
    `select a.hash, p.user_name, a.at from applications_answers a join applications_apps p on p.guild_id = a.guild_id and p.number = a.number
     where a.guild_id = ? and a.hash in (select value from json_each(?)) and p.user_id != ? order by a.at`, guild, JSON.stringify(hashes), user);
}

export type Vote = { user_id: string; vote: number };
export async function listVotes(ctx: Ctx, guild: string, number: number): Promise<Vote[]> {
  return ctx.sql.query("select user_id, vote from applications_votes where guild_id = ? and number = ? order by at", guild, number);
}

export async function setVote(ctx: Ctx, guild: string, number: number, user: string, vote: number | null): Promise<void> {
  if (vote === null) await ctx.sql.exec("delete from applications_votes where guild_id = ? and number = ? and user_id = ?", guild, number, user);
  else await ctx.sql.exec("insert or replace into applications_votes (guild_id, number, user_id, vote, at) values (?, ?, ?, ?, ?)", guild, number, user, vote, Date.now());
}

export type Note = { id: number; user_id: string; text: string; at: number };
export async function listNotes(ctx: Ctx, guild: string, number: number): Promise<Note[]> {
  return ctx.sql.query("select id, user_id, text, at from applications_notes where guild_id = ? and number = ? order by id desc", guild, number);
}

export async function addNote(ctx: Ctx, guild: string, number: number, user: string, text: string): Promise<void> {
  await ctx.sql.exec(
    "insert into applications_notes (guild_id, number, id, user_id, text, at) values (?, ?, (select coalesce(max(id), 0) + 1 from applications_notes where guild_id = ? and number = ?), ?, ?, ?)",
    guild, number, guild, number, user, text, Date.now());
}

// The ping list, panels and the server's state -------------------------------------------------------------------------

export async function listPings(ctx: Ctx, guild: string): Promise<string[]> {
  return (await ctx.sql.query<{ user_id: string }>("select user_id from applications_pings where guild_id = ? order by at", guild)).map(row => row.user_id);
}

/** Put someone on the ping list (or take them off): whether they are on it now. */
export async function setPing(ctx: Ctx, guild: string, user: string, on: boolean): Promise<boolean> {
  if (on) await ctx.sql.exec("insert into applications_pings (guild_id, user_id, at) values (?, ?, ?) on conflict do nothing", guild, user, Date.now());
  else await ctx.sql.exec("delete from applications_pings where guild_id = ? and user_id = ?", guild, user);
  return on;
}

export type Panel = { channel_id: string; message_id: string; version: string };
export async function listPanels(ctx: Ctx, guild: string): Promise<Panel[]> {
  return ctx.sql.query("select channel_id, message_id, version from applications_panels where guild_id = ? order by at", guild);
}

export async function savePanel(ctx: Ctx, guild: string, panel: Panel): Promise<void> {
  await ctx.sql.exec(
    "insert or replace into applications_panels (guild_id, channel_id, message_id, version, at) values (?, ?, ?, ?, ?)",
    guild, panel.channel_id, panel.message_id, panel.version, Date.now());
}

export async function setPanelVersion(ctx: Ctx, guild: string, channel: string, version: string): Promise<void> {
  await ctx.sql.exec("update applications_panels set version = ? where guild_id = ? and channel_id = ?", version, guild, channel);
}

export async function dropPanel(ctx: Ctx, guild: string, channel: string): Promise<void> {
  await ctx.sql.exec("delete from applications_panels where guild_id = ? and channel_id = ?", guild, channel);
}

export type State = { setup_by: string; made_channel: string };
export async function getState(ctx: Ctx, guild: string): Promise<State> {
  const [row] = await ctx.sql.query<State>("select setup_by, made_channel from applications_state where guild_id = ?", guild);
  return row ?? { setup_by: "", made_channel: "" };
}

export async function setState(ctx: Ctx, guild: string, changes: Partial<State>): Promise<void> {
  const state = { ...(await getState(ctx, guild)), ...changes };
  await ctx.sql.exec(
    "insert into applications_state (guild_id, setup_by, made_channel) values (?, ?, ?) on conflict (guild_id) do update set setup_by = excluded.setup_by, made_channel = excluded.made_channel",
    guild, state.setup_by, state.made_channel);
}

export type Forgotten = Pick<App, "number" | "status" | "user_name" | "thread_id" | "review_channel" | "review_message_id">;

/**
 * Delete everything about a member: their applications, and the answers, votes and notes on them. What was deleted.
 * One statement a table, however many applications they have (each would otherwise cost calls of its own).
 */
export async function forgetMember(ctx: Ctx, guild: string, user: string): Promise<Forgotten[]> {
  const apps = await ctx.sql.query<Forgotten>(
    "select number, status, user_name, thread_id, review_channel, review_message_id from applications_apps where guild_id = ? and user_id = ? order by number desc", guild, user);
  await ctx.sql.exec("delete from applications_answers where guild_id = ? and number in (select number from applications_apps where guild_id = ? and user_id = ?)", guild, guild, user);
  await ctx.sql.exec("delete from applications_votes where guild_id = ? and number in (select number from applications_apps where guild_id = ? and user_id = ?)", guild, guild, user);
  await ctx.sql.exec("delete from applications_notes where guild_id = ? and number in (select number from applications_apps where guild_id = ? and user_id = ?)", guild, guild, user);
  await ctx.sql.exec("delete from applications_apps where guild_id = ? and user_id = ?", guild, user);
  await ctx.sql.exec("delete from applications_pings where guild_id = ? and user_id = ?", guild, user);
  return apps;
}
