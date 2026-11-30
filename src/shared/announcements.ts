/**
 * Announcements in the chat with camel-builder (web/src/lib/announcement.ts). Bars above the message box wait for
 * LiveBar and close on their button or dismissal. Windows show once per account. The server says who gets each now
 * (/api/me's announcements, src/api/announcements.ts) and keeps what happened in user_announcements. Each has an id
 * for its row and ops events, and a time it ends by itself.
 *
 * No imports: the web app imports this file too, as `@shared/announcements`.
 */

/** Voice bots' launch (October 2026): a bot can join a voice channel, listen, and answer out loud. */
export const VOICE_ANNOUNCEMENT = "voice-2026-10";
/** The voice announcement ends by itself at the start of 2026-11-10 (UTC), three weeks after the launch. */
export const VOICE_ANNOUNCEMENT_ENDS = Date.parse("2026-11-10T00:00:00Z");

export const INVITE_ANNOUNCEMENT = "invite-2026-10";
/** Ended early with the plans launch (2026-11-30), so returning builders see the new plans, not this bar. */
export const INVITE_ANNOUNCEMENT_ENDS = Date.parse("2026-11-30T00:00:00Z");

export const CREATOR_ANNOUNCEMENT = "creator-2026-11";
/** Ended early with the plans launch (2026-11-30), like the invite bar. */
export const CREATOR_ANNOUNCEMENT_ENDS = Date.parse("2026-11-30T00:00:00Z");

export const DASHBOARDS_ANNOUNCEMENT = "dashboards-2026-11";
export const DASHBOARDS_ANNOUNCEMENT_ENDS = Date.parse("2026-12-03T00:00:00Z");

/** Updated camelBot plans (December 2026): shown once to pre-rollout builders who already published a bot. */
export const PLANS_ANNOUNCEMENT = "plans-2026-12";
export const PLANS_ANNOUNCEMENT_ENDS = Date.parse("2027-01-15T00:00:00Z");
export const PLANS_ANNOUNCEMENT_BEFORE = "2026-11-30T02:30:00Z";

export const ANNOUNCEMENTS = [PLANS_ANNOUNCEMENT, DASHBOARDS_ANNOUNCEMENT, CREATOR_ANNOUNCEMENT, INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT] as const;
export type Announcement = (typeof ANNOUNCEMENTS)[number];
/** A window shows at most once per account, even if it wasn't closed before the page left. */
export const WINDOW_ANNOUNCEMENTS = [PLANS_ANNOUNCEMENT, DASHBOARDS_ANNOUNCEMENT] as const;
export type WindowAnnouncement = (typeof WINDOW_ANNOUNCEMENTS)[number];
export const isWindowAnnouncement = (id: string): id is WindowAnnouncement => WINDOW_ANNOUNCEMENTS.some(announcement => announcement === id);
/** When each stops showing, in epoch ms. */
export const ANNOUNCEMENT_ENDS: Record<Announcement, number> = {
  [PLANS_ANNOUNCEMENT]: PLANS_ANNOUNCEMENT_ENDS,
  [DASHBOARDS_ANNOUNCEMENT]: DASHBOARDS_ANNOUNCEMENT_ENDS,
  [CREATOR_ANNOUNCEMENT]: CREATOR_ANNOUNCEMENT_ENDS,
  [INVITE_ANNOUNCEMENT]: INVITE_ANNOUNCEMENT_ENDS,
  [VOICE_ANNOUNCEMENT]: VOICE_ANNOUNCEMENT_ENDS,
};

/** What the page tells the server: it showed, its button, its dismissal. Windows show once; bars stay until closed. */
export const ANNOUNCEMENT_ACTIONS = ["shown", "tried", "dismissed"] as const;
export type AnnouncementAction = (typeof ANNOUNCEMENT_ACTIONS)[number];

/** Whether `announcement` is still running at `now` (before its end). */
export const announcementRunning = (announcement: Announcement, now: number): boolean => now < ANNOUNCEMENT_ENDS[announcement];

/** What the server knows of someone for its announcements, and which of them they closed (Try it or ×). */
export interface AnnouncementFacts {
  /** A bot of theirs went live (it has a first version). */
  liveBot: boolean;
  /** The account was created before the plans rollout (`PLANS_ANNOUNCEMENT_BEFORE`). */
  existingAccount?: boolean;
  /** The monthly free tier / new plans rollout covers this account. */
  plansLive?: boolean;
  creatorOffer?: boolean;
  /** A bot of theirs joins voice calls already (its live version's manifest has `listen: true`). */
  voiceBot: boolean;
  /** A bot of theirs has had a ui/ file, in its saved code or draft. */
  ownPage: boolean;
  /** The one-time saved-page backfill finished. */
  pagesKnown?: boolean;
  /** The signed-in web app first loaded at least 12 hours ago. */
  webBefore: boolean;
  /** Every announcement with a user_announcements row, whether closed or not. */
  shown: readonly string[];
  closed: readonly string[];
}
/** Each announcement's audience, before shown/closed and the end date are checked. */
const AUDIENCE: Record<Announcement, (facts: AnnouncementFacts) => boolean> = {
  [PLANS_ANNOUNCEMENT]: (facts) => facts.plansLive === true && facts.liveBot && facts.existingAccount === true,
  [DASHBOARDS_ANNOUNCEMENT]: (facts) => facts.pagesKnown === true && facts.liveBot && !facts.ownPage && facts.webBefore,
  [CREATOR_ANNOUNCEMENT]: (facts) => facts.creatorOffer === true,
  [INVITE_ANNOUNCEMENT]: (facts) => facts.liveBot,
  [VOICE_ANNOUNCEMENT]: (facts) => facts.liveBot && !facts.voiceBot,
};

/** The announcements someone gets at `now`: theirs by AUDIENCE, still running, and not closed. */
export function announcementsFor(facts: AnnouncementFacts, now: number): Announcement[] {
  return ANNOUNCEMENTS.filter((announcement) => !facts.closed.includes(announcement)
    && !(isWindowAnnouncement(announcement) && facts.shown.includes(announcement))
    && announcementRunning(announcement, now) && AUDIENCE[announcement](facts));
}
