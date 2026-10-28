// Tickets' table, and every query on it. A ticket is keyed by server and number (numbers count up in each server);
// `answers` keeps its form's answers and `members` who was let in (JSON), so its messages can be made again.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  "create table if not exists tickets_tickets (guild_id text not null, number integer not null, type text not null, opener_id text not null, opener_name text not null default '', kind text not null default 'thread', channel_id text not null default '', message_id text not null default '', status text not null default 'open', claimed_by text not null default '', answers text not null default '[]', members text not null default '[]', opened_at integer not null default 0, closed_at integer not null default 0, closed_by text not null default '', primary key (guild_id, number))",
  "create index if not exists tickets_tickets_opener on tickets_tickets (guild_id, opener_id, type, status)",
  "create index if not exists tickets_tickets_channel on tickets_tickets (guild_id, channel_id)",
];

/** A form's answer, with its question's label as it was asked. */
export type Answer = { label: string; value: string };

export interface Ticket {
  number: number;
  /** Its type's id (config.ts). */
  type: string;
  opener_id: string;
  opener_name: string;
  /** How it was made: a private thread, or a private channel. */
  kind: "thread" | "channel";
  channel_id: string;
  /** Its first message (with Claim and Close). */
  message_id: string;
  status: "open" | "closed";
  /** Who claimed it; "" while nobody has. */
  claimed_by: string;
  answers: Answer[];
  /** Who was let in: its opener, and those `ticket add-member` added. */
  members: string[];
  opened_at: number;
  closed_at: number;
  closed_by: string;
}

type Row = Omit<Ticket, "answers" | "members"> & { answers: string; members: string };

function parsed(row: Row | undefined): Ticket | null {
  if (!row) return null;
  const list = (text: string) => { try { const value = JSON.parse(text); return Array.isArray(value) ? value : []; } catch { return []; } };
  return { ...row, answers: list(row.answers), members: list(row.members) };
}

/** The number the server's next ticket gets. */
export async function nextNumber(ctx: Ctx, guild: string): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number }>("select coalesce(max(number), 0) + 1 as n from tickets_tickets where guild_id = ?", guild);
  return row?.n ?? 1;
}

export async function insertTicket(ctx: Ctx, guild: string, ticket: Ticket): Promise<void> {
  await ctx.sql.exec(
    `insert into tickets_tickets (guild_id, number, type, opener_id, opener_name, kind, channel_id, message_id, status, claimed_by, answers, members, opened_at, closed_at, closed_by)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, ticket.number, ticket.type, ticket.opener_id, ticket.opener_name, ticket.kind, ticket.channel_id, ticket.message_id, ticket.status,
    ticket.claimed_by, JSON.stringify(ticket.answers), JSON.stringify(ticket.members), ticket.opened_at, ticket.closed_at, ticket.closed_by,
  );
}

export async function getTicket(ctx: Ctx, guild: string, number: number): Promise<Ticket | null> {
  const [row] = await ctx.sql.query<Row>(
    `select number, type, opener_id, opener_name, kind, channel_id, message_id, status, claimed_by, answers, members, opened_at, closed_at, closed_by
     from tickets_tickets where guild_id = ? and number = ?`, guild, number);
  return parsed(row);
}

/** The ticket a channel or thread is, or null. */
export async function ticketIn(ctx: Ctx, guild: string, channel: string): Promise<Ticket | null> {
  const [row] = await ctx.sql.query<Row>(
    `select number, type, opener_id, opener_name, kind, channel_id, message_id, status, claimed_by, answers, members, opened_at, closed_at, closed_by
     from tickets_tickets where guild_id = ? and channel_id = ? order by number desc limit 1`, guild, channel);
  return parsed(row);
}

/** The channels of someone's open tickets of a type. */
export async function openTicketsOf(ctx: Ctx, guild: string, user: string, type: string): Promise<string[]> {
  const rows = await ctx.sql.query<{ channel_id: string }>(
    "select channel_id from tickets_tickets where guild_id = ? and opener_id = ? and type = ? and status = 'open' order by number", guild, user, type);
  return rows.map(row => row.channel_id);
}

/** Claim an open ticket nobody has claimed: false when it was closed or claimed already. */
export async function claimTicket(ctx: Ctx, guild: string, number: number, user: string): Promise<boolean> {
  const done = await ctx.sql.exec("update tickets_tickets set claimed_by = ? where guild_id = ? and number = ? and status = 'open' and claimed_by = ''", user, guild, number);
  return done.changes > 0;
}

/** Close an open ticket: false when it was closed already (a second click). */
export async function closeTicket(ctx: Ctx, guild: string, number: number, user: string, at: number): Promise<boolean> {
  const done = await ctx.sql.exec("update tickets_tickets set status = 'closed', closed_by = ?, closed_at = ? where guild_id = ? and number = ? and status = 'open'", user, at, guild, number);
  return done.changes > 0;
}

export async function setMembers(ctx: Ctx, guild: string, number: number, members: readonly string[]): Promise<void> {
  await ctx.sql.exec("update tickets_tickets set members = ? where guild_id = ? and number = ?", JSON.stringify(members), guild, number);
}
