/**
 * Announcements: a bar above the message box in the chat with camel-builder (web/src/lib/announcement.ts) that tells
 * builders about something new, until they try it or close it. One at a time, and the chat's own bar (LiveBar: changes
 * not live, not in a channel) goes first. The server says who gets each now (/api/me's `announcements`,
 * src/api/announcements.ts) and keeps, per account, what happened (user_announcements): closed on one device, it's
 * closed on all of them. Each has an id, which names its row and its ops events, and a time it ends by itself.
 *
 * No imports: the web app imports this file too, as `@shared/announcements`.
 */

/** Voice bots' launch (October 2026): a bot can join a voice channel, listen, and answer out loud. */
export const VOICE_ANNOUNCEMENT = "voice-2026-10";
/** The voice announcement ends by itself at the start of 2026-11-10 (UTC), three weeks after the launch. */
export const VOICE_ANNOUNCEMENT_ENDS = Date.parse("2026-11-10T00:00:00Z");

export const INVITE_ANNOUNCEMENT = "invite-2026-10";
export const INVITE_ANNOUNCEMENT_ENDS = Date.parse("2027-01-01T00:00:00Z");

export const CREATOR_ANNOUNCEMENT = "creator-2026-11";
export const CREATOR_ANNOUNCEMENT_ENDS = Date.parse("2027-03-01T00:00:00Z");

export const ANNOUNCEMENTS = [CREATOR_ANNOUNCEMENT, INVITE_ANNOUNCEMENT, VOICE_ANNOUNCEMENT] as const;
export type Announcement = (typeof ANNOUNCEMENTS)[number];
/** When each stops showing, in epoch ms. */
export const ANNOUNCEMENT_ENDS: Record<Announcement, number> = { [CREATOR_ANNOUNCEMENT]: CREATOR_ANNOUNCEMENT_ENDS, [INVITE_ANNOUNCEMENT]: INVITE_ANNOUNCEMENT_ENDS, [VOICE_ANNOUNCEMENT]: VOICE_ANNOUNCEMENT_ENDS };

/** What the page tells the server: the bar showed, its button (Try it), its ×. The button and × close it for good. */
export const ANNOUNCEMENT_ACTIONS = ["shown", "tried", "dismissed"] as const;
export type AnnouncementAction = (typeof ANNOUNCEMENT_ACTIONS)[number];

/** Whether `announcement` is still running at `now` (before its end). */
export const announcementRunning = (announcement: Announcement, now: number): boolean => now < ANNOUNCEMENT_ENDS[announcement];

/** What the server knows of someone for its announcements, and which of them they closed (Try it or ×). */
export interface AnnouncementFacts {
  /** A bot of theirs went live (it has a first version). */
  liveBot: boolean;
  creatorOffer?: boolean;
  /** A bot of theirs joins voice calls already (its live version's manifest has `listen: true`). */
  voiceBot: boolean;
  closed: readonly string[];
}
/** Invite: builders with a live bot. Voice: the same, with none that uses voice yet. */
const AUDIENCE: Record<Announcement, (facts: AnnouncementFacts) => boolean> = {
  [CREATOR_ANNOUNCEMENT]: (facts) => facts.creatorOffer === true,
  [INVITE_ANNOUNCEMENT]: (facts) => facts.liveBot,
  [VOICE_ANNOUNCEMENT]: (facts) => facts.liveBot && !facts.voiceBot,
};

/** The announcements someone gets at `now`: theirs by AUDIENCE, still running, and not closed. */
export function announcementsFor(facts: AnnouncementFacts, now: number): Announcement[] {
  return ANNOUNCEMENTS.filter((announcement) => !facts.closed.includes(announcement) && announcementRunning(announcement, now) && AUDIENCE[announcement](facts));
}
