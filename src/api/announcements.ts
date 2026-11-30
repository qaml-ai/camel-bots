import { hasTransferSchema } from "../app/transfer-schema.ts";
import { CREATOR_OFFER_SQL } from "../app/creator-sql.ts";
import type { Db } from "../db.ts";
import { opsEvent } from "../ops/events.ts";
import { announcementRunning, announcementsFor, isWindowAnnouncement, PLANS_ANNOUNCEMENT_BEFORE, type Announcement, type AnnouncementAction } from "../shared/announcements.ts";

export const PAGES_BACKFILL_DONE_KEY = "bot_pages_backfill_done";

/**
 * Announcements (src/shared/announcements.ts) on the server: who gets each now (/api/me's `announcements`), and what the
 * page says happened (POST /api/me/announcement), each the first time only: a user_announcements row
 * (migrations/110_user_announcements.sql) and an ops event (announcement_shown, _tried, _dismissed) with the
 * announcement's id. Nothing else about the person. Everyone it's for sees it: no holdout.
 */

/**
 * What announcementsFor needs, as a select's columns on `users`: `announcement_live_bot` (a bot of theirs has a
 * version), voice use, own pages, the saved-page backfill, prior web visits and shown/closed announcements. Each is an index lookup
 * (app_bots_owner or a primary key); the first web visit is on the users row already.
 * MCP consent can create sessions through Auth too. They have no origin column; logout deletes them and expired
 * rows aren't pruned today. app_booted_at instead records the first signed-in web app load (/api/me/booted), kept
 * for good. It measures an actual web visit at least 12 hours old, not an MCP connection or a visit count.
 */
export const ANNOUNCEMENT_SQL = (transfers: boolean) => `
  ${CREATOR_OFFER_SQL(transfers)} as announcement_creator_offer,
  (users.created_at < '${PLANS_ANNOUNCEMENT_BEFORE}'::timestamptz
    and exists (select 1 from app_bots b join bot_releases r using (bot) where b.owner = users.id and r.released_at < '${PLANS_ANNOUNCEMENT_BEFORE}'::timestamptz)) as announcement_existing_account,
  exists (select 1 from app_bots b join bot_versions v using (bot) where b.owner = users.id) as announcement_live_bot,
  exists (select 1 from app_bots b join bot_releases r using (bot) join bot_versions v on v.bot = r.bot and v.version = r.version
    where b.owner = users.id and v.manifest @> '{"listen": true}') as announcement_voice_bot,
  exists (select 1 from app_bots b where b.owner = users.id and b.page_made_at is not null) as announcement_own_page,
  exists (select 1 from ops_state where key = '${PAGES_BACKFILL_DONE_KEY}') as announcement_pages_known,
  coalesce(users.app_booted_at < now() - interval '12 hours', false) as announcement_web_before,
  array(select a.announcement from user_announcements a where a.user_id = users.id) as announcements_shown,
  array(select a.announcement from user_announcements a where a.user_id = users.id and a.closed is not null) as announcements_closed`;

export interface AnnouncementOptions { plansLive?: boolean }

/** The announcements for a `users` row selected with ANNOUNCEMENT_SQL. */
export function announcementsOf(
  row: { announcement_creator_offer?: boolean; announcement_existing_account?: boolean; announcement_live_bot?: boolean; announcement_voice_bot?: boolean; announcement_own_page?: boolean; announcement_pages_known?: boolean; announcement_web_before?: boolean; announcements_shown?: string[]; announcements_closed?: string[] } | undefined,
  now = Date.now(),
  options?: AnnouncementOptions,
): Announcement[] {
  if (!row) return [];
  return announcementsFor({
    creatorOffer: !!row.announcement_creator_offer,
    existingAccount: !!row.announcement_existing_account,
    plansLive: options?.plansLive === true,
    liveBot: !!row.announcement_live_bot,
    voiceBot: !!row.announcement_voice_bot,
    ownPage: !!row.announcement_own_page,
    pagesKnown: !!row.announcement_pages_known,
    webBefore: !!row.announcement_web_before,
    shown: row.announcements_shown ?? [],
    closed: row.announcements_closed ?? [],
  }, now);
}

/** The announcements `user` gets now, from the database. */
export async function announcements(db: Db, user: string, options?: AnnouncementOptions): Promise<Announcement[]> {
  const { rows } = await db.query(`select ${ANNOUNCEMENT_SQL(await hasTransferSchema(db))} from users where id = $1`, [user]);
  return announcementsOf(rows[0], Date.now(), options);
}

/**
 * What the page says happened with `announcement` for `user`, kept the first time only: again, or when they don't get
 * it now (closed, ended, not theirs), it changes nothing, except closing a window that showed already. Try it or ×
 * arriving first for an eligible person makes the row and records shown too. Whether it was new.
 */
export async function recordAnnouncement(db: Db, user: string, announcement: Announcement, action: AnnouncementAction, options?: AnnouncementOptions): Promise<boolean> {
  const eligible = (await announcements(db, user, options)).includes(announcement);
  // A window leaves the audience as soon as it shows. Its button or dismissal can still close that existing row.
  const closingWindow = !eligible && isWindowAnnouncement(announcement) && action !== "shown" && announcementRunning(announcement, Date.now());
  if (!eligible && !closingWindow) return false;
  const { rows } = closingWindow
    ? await db.query(
      `update user_announcements set closed = $3, closed_at = now()
       where user_id = $1 and announcement = $2 and closed is null returning false as inserted`,
      [user, announcement, action])
    : action === "shown"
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
