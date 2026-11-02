import { CREATOR_OFFER_SQL } from "../app/creator-sql.ts";
import type { Db } from "../db.ts";
import { opsEvent } from "../ops/events.ts";
import { announcementsFor, type Announcement, type AnnouncementAction } from "../shared/announcements.ts";

/**
 * Announcements (src/shared/announcements.ts) on the server: who gets each now (/api/me's `announcements`), and what the
 * page says happened (POST /api/me/announcement), each the first time only: a user_announcements row
 * (migrations/110_user_announcements.sql) and an ops event (announcement_shown, _tried, _dismissed) with the
 * announcement's id. Nothing else about the person. Everyone it's for sees it: no holdout.
 */

/**
 * What announcementsFor needs, as a select's columns on `users`: `announcement_live_bot` (a bot of theirs has a
 * version), `announcement_voice_bot` (one's live version listens in voice) and `announcements_closed`. Each is an
 * index lookup per bot (app_bots by owner, then a primary key).
 */
export const ANNOUNCEMENT_SQL = `
  ${CREATOR_OFFER_SQL} as announcement_creator_offer,
  exists (select 1 from app_bots b join bot_versions v using (bot) where b.owner = users.id) as announcement_live_bot,
  exists (select 1 from app_bots b join bot_releases r using (bot) join bot_versions v on v.bot = r.bot and v.version = r.version
    where b.owner = users.id and v.manifest @> '{"listen": true}') as announcement_voice_bot,
  array(select a.announcement from user_announcements a where a.user_id = users.id and a.closed is not null) as announcements_closed`;

/** The announcements for a `users` row selected with ANNOUNCEMENT_SQL. */
export function announcementsOf(row: { announcement_creator_offer?: boolean; announcement_live_bot?: boolean; announcement_voice_bot?: boolean; announcements_closed?: string[] } | undefined, now = Date.now()): Announcement[] {
  if (!row) return [];
  return announcementsFor({ creatorOffer: !!row.announcement_creator_offer, liveBot: !!row.announcement_live_bot, voiceBot: !!row.announcement_voice_bot, closed: row.announcements_closed ?? [] }, now);
}

/** The announcements `user` gets now, from the database. */
export async function announcements(db: Db, user: string): Promise<Announcement[]> {
  const { rows } = await db.query(`select ${ANNOUNCEMENT_SQL} from users where id = $1`, [user]);
  return announcementsOf(rows[0]);
}

/**
 * What the page says happened with `announcement` for `user`, kept the first time only: again, or when they don't get
 * it now (closed, ended, not theirs), it changes nothing. Try it or × first (the page sends shown without waiting, so
 * either may arrive first) makes the row and records shown too. Whether it was new.
 */
export async function recordAnnouncement(db: Db, user: string, announcement: Announcement, action: AnnouncementAction): Promise<boolean> {
  if (!(await announcements(db, user)).includes(announcement)) return false;
  const { rows } = action === "shown"
    ? await db.query(
      `insert into user_announcements (user_id, announcement) values ($1, $2) on conflict (user_id, announcement) do nothing returning true as inserted`,
      [user, announcement])
    : await db.query(
      `insert into user_announcements (user_id, announcement, closed, closed_at) values ($1, $2, $3, now())
       on conflict (user_id, announcement) do update set closed = $3, closed_at = now() where user_announcements.closed is null
       returning (xmax = 0) as inserted`,
      [user, announcement, action]);
  if (!rows[0]) return false;
  const detail = { announcement };
  // One after the other, so shown is always the earlier event.
  void (async () => {
    if (rows[0].inserted && action !== "shown") await opsEvent(db, "announcement_shown", user, detail);
    await opsEvent(db, `announcement_${action}`, user, detail);
  })();
  return true;
}
