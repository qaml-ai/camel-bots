import { hasTransferSchema, neverTransferred } from "../app/transfer-schema.ts";
import { createHash } from "node:crypto";
import type { Db } from "../db.ts";
import { opsEvent } from "../ops/events.ts";

/**
 * The camelAI community card (migrations/106_community_cards.sql): after someone's first bot goes live (its first
 * version), that bot's page invites them to the camelAI Discord for COMMUNITY_CARD_DAYS, until they join or dismiss
 * it. An A/B test: half of them (by a hash of their id, the same every time) never see it, the holdout. /api/me says
 * which bot and bucket (`communityCard`); the page tells the server what happened (POST /api/me/community-card), each
 * the first time only: a community_cards row, and an ops event (community_card_eligible, _shown, _join_clicked,
 * _dismissed) with the bucket and the bot. Nothing else about the person.
 */
export const COMMUNITY_CARD_DAYS = 7;
export const COMMUNITY_CARD_ACTIONS = ["eligible", "shown", "join_clicked", "dismissed"] as const;
export type CommunityCardAction = (typeof COMMUNITY_CARD_ACTIONS)[number];
export type CommunityBucket = "shown" | "holdout";
export interface CommunityCard { botId: string; bucket: CommunityBucket }

/** Their bucket: half shown, half holdout, by their id's hash (salted: no other split by id lines up with it). */
export const communityBucket = (user: string): CommunityBucket =>
  createHash("sha256").update(`community-card-v1:${user}`).digest()[0] < 128 ? "shown" : "holdout";

/** Their first live bot (the first to have a version) and when, as a select's column `first_live` on `users`. */
export const FIRST_LIVE_SQL = (transfers: boolean) => `(
  select json_build_object('bot', b.bot, 'at', min(v.created_at)) from app_bots b join bot_versions v using (bot)
  where b.owner = users.id and ${neverTransferred(transfers, "b.bot")} group by b.bot order by min(v.created_at), b.bot limit 1) as first_live`;
/** How their card was closed (joined, dismissed; null: it wasn't), as a select's column `community_closed` on `users`. */
export const COMMUNITY_CLOSED_SQL = "(select c.closed from community_cards c where c.user_id = users.id) as community_closed";

/**
 * The card for `user` (in either bucket), or null: no bot of theirs went live, the first did more than
 * COMMUNITY_CARD_DAYS ago, or they joined or dismissed it.
 */
export function communityCardOf(user: string, firstLive: { bot: string; at: string | Date } | null, closed: string | null, now = Date.now()): CommunityCard | null {
  if (!firstLive || closed) return null;
  if (now - new Date(firstLive.at).getTime() > COMMUNITY_CARD_DAYS * 86_400_000) return null;
  return { botId: firstLive.bot, bucket: communityBucket(user) };
}

/** The card for `user` now, from the database. */
export async function communityCard(db: Db, user: string): Promise<CommunityCard | null> {
  const { rows } = await db.query(`select ${FIRST_LIVE_SQL(await hasTransferSchema(db))}, ${COMMUNITY_CLOSED_SQL} from users where id = $1`, [user]);
  return rows[0] ? communityCardOf(user, rows[0].first_live, rows[0].community_closed) : null;
}

/** Each action's columns in community_cards, and its update of a row there already (only if not done yet). */
const WRITES: Record<CommunityCardAction, { columns: string; values: string; update: string | null }> = {
  eligible: { columns: "", values: "", update: null },
  shown: { columns: ", shown_at", values: ", now()", update: "shown_at = now() where community_cards.shown_at is null" },
  join_clicked: { columns: ", closed, closed_at", values: ", 'joined', now()", update: "closed = 'joined', closed_at = now() where community_cards.closed is null" },
  dismissed: { columns: ", closed, closed_at", values: ", 'dismissed', now()", update: "closed = 'dismissed', closed_at = now() where community_cards.closed is null" },
};

/**
 * What the page says happened with `user`'s card, kept the first time only (again, or when they have no card now,
 * changes nothing). The bucket and bot are the server's: shown and the closes count only for the shown bucket. The page
 * sends them without waiting on each other, so any may come first: whichever makes the row records eligible too.
 * Whether it was new.
 */
export async function recordCommunityCard(db: Db, user: string, action: CommunityCardAction): Promise<boolean> {
  const card = await communityCard(db, user);
  if (!card || (action !== "eligible" && card.bucket !== "shown")) return false;
  const { columns, values, update } = WRITES[action];
  const { rows } = await db.query(
    `insert into community_cards (user_id, bot, bucket${columns}) values ($1, $2, $3${values})
     on conflict (user_id) do ${update ? `update set ${update}` : "nothing"} returning (xmax = 0) as inserted`,
    [user, card.botId, card.bucket]);
  if (!rows[0]) return false;
  const detail = { bucket: card.bucket, bot: card.botId };
  if (rows[0].inserted && action !== "eligible") void opsEvent(db, "community_card_eligible", user, detail);
  void opsEvent(db, `community_card_${action}`, user, detail);
  return true;
}
