/** The creator program (docs/creators.md), shared with the web app. No server imports. */
import { creditsOfCostUsd } from "./paywall.ts";

export type CreatorsMode = "off" | "team" | "on";
export const DEFAULT_CREATORS_MODE: CreatorsMode = "on";
export const CREATOR_PLATFORMS = ["tiktok", "youtube", "instagram", "x", "other"] as const;
export type CreatorPlatform = typeof CREATOR_PLATFORMS[number];
export const CREATOR_PLATFORM_NAMES: Record<CreatorPlatform, string> = { tiktok: "TikTok", youtube: "YouTube", instagram: "Instagram", x: "X", other: "Other" };
export const VIDEO_AUTHOR_CHECKS = ["link", "lookup", "unchecked"] as const;
export type VideoAuthorCheck = typeof VIDEO_AUTHOR_CHECKS[number];
export interface CreatorProfile { platform: CreatorPlatform; handle: string; url: string; key: string }
export const CREATORS = {
  maxProfiles: 3,
  /** Days someone has to be active, with a published bot, before anything links to the offer: their first day and two returns (user_days). A soft limit: anyone sent to /creators can apply. */
  minActiveDays: 3,
  /** Free AI a UTC day while a creator's limits run, at cost: camel-builder, and each bot. Everyone else has $1 of each. */
  builderDailyUsd: 5,
  botDailyUsd: 5,
  /** Limits run this long after the team approves a video: the application's, then each weekly one. Videos don't stack. */
  weekDays: 7,
  /** How long after signing up someone can still type a creator's code. */
  codeWindowDays: 14,
  /** A person from a creator's code only counts as a maker with a Discord account at least this old when they claimed it. */
  makerAccountAgeDays: 7,
  /** The DM that limits are ending, this many days before: time to film this week's video. Not sent while a video waits for the team. */
  endingNoticeDays: 2,
};
/**
 * The camelCreator role in the camelAI Discord (docs/creators.md#discord-role): on while a creator's limits run, off when they
 * end. camelBot finds the role by its name, case aside, so the team makes and places it in Discord.
 */
export const CREATOR_ROLE = { guild: "1223823540038668450", name: "camelCreator", invite: "https://discord.gg/7aMc7s9V3h" };
/** What the limits read as, in credits (a free day for everyone else is 175). */
export const CREATOR_DAILY_CREDITS = Math.round(creditsOfCostUsd(CREATORS.builderDailyUsd));

export const CREATOR_CODE = /^[A-Z0-9]{3,20}$/;
/** Codes that would read as ours. */
export const RESERVED_CREATOR_CODES: readonly string[] = ["ADMIN", "CAMEL", "CAMELAI", "CAMELBOT", "CAMELBOTS", "CAMELRUN", "DISCORD", "FREE", "HELP", "MOD", "OFFICIAL", "STAFF", "SUPPORT", "TEAM"];
/** Upper-case a code as typed. */
export const creatorCode = (input: string) => input.trim().toUpperCase();

/** A link as people type it, "tiktok.com/@sky" given its https://, or null when it isn't a web link of at most 500 characters. */
export function creatorLink(value: string): string | null {
  const typed = value.trim(), link = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
  try {
    const url = new URL(link);
    return link.length <= 500 && ["https:", "http:"].includes(url.protocol) && url.hostname.includes(".") ? link : null;
  } catch {
    return null;
  }
}

const PROFILE_HANDLE = /^[A-Za-z0-9._-]{1,50}$/;
const profileHost = (url: URL) => url.hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
const reservedHandle = (platform: CreatorPlatform, handle: string) =>
  (platform === "instagram" ? ["p", "reel", "reels", "explore"] : platform === "x" ? ["home", "i", "search"] : []).includes(handle.toLowerCase());

/** A profile claim, with one key across spelling, tracking and alternate host names. */
export function creatorProfile(platform: CreatorPlatform, input: string): CreatorProfile | null {
  const typed = input.trim();
  let handle = typed.replace(/^@/, ""), youtubePath = false;
  if (typed.includes(".") && typed.includes("/") || /^(?:(?:www|m)\.)?(?:tiktok\.com|youtube\.com|instagram\.com|x\.com|twitter\.com)(?:[/?#]|$)/i.test(typed)) {
    const link = creatorLink(typed);
    if (!link) return null;
    const url = new URL(link), host = profileHost(url), path = url.pathname.replace(/\/+$/, "");
    if (url.username || url.password) return null;
    if (host === "tiktok.com" || host === "youtube.com") {
      platform = host === "tiktok.com" ? "tiktok" : "youtube";
      const match = path.match(platform === "tiktok" ? /^\/@([^/]+)$/ : /^\/(?:@([^/]+)|((?:c|user|channel)\/[^/]+))$/);
      if (!match) return null;
      handle = match[1] ?? match[2];
      youtubePath = platform === "youtube" && !!match[2];
    } else if (host === "instagram.com" || host === "x.com" || host === "twitter.com") {
      platform = host === "instagram.com" ? "instagram" : "x";
      const match = path.match(/^\/([^/]+)$/);
      if (!match) return null;
      handle = match[1];
    } else {
      handle = url.host.toLowerCase() + path;
      return { platform: "other", handle, url: `https://${handle}`, key: `other:${handle.toLowerCase()}` };
    }
  } else if (platform === "other") return null;
  if (!CREATOR_PLATFORMS.includes(platform) || !PROFILE_HANDLE.test(youtubePath ? handle.split("/")[1] : handle) || reservedHandle(platform, handle)) return null;
  const url = platform === "tiktok" ? `https://www.tiktok.com/@${handle}`
    : platform === "youtube" ? `https://www.youtube.com/${youtubePath ? "" : "@"}${handle}`
    : platform === "instagram" ? `https://www.instagram.com/${handle}` : `https://x.com/${handle}`;
  return { platform, handle, url, key: `${platform}:${handle.toLowerCase()}` };
}

/** The profile a video added (its `new_profile` key), named as the video's author spelled it; null when it added none. */
export function videoNewProfile(key: string | null, author: string | null): Pick<CreatorProfile, "platform" | "handle" | "url"> | null {
  if (!key || !author) return null;
  const profile = creatorProfile(key.split(":", 1)[0] as CreatorPlatform, author);
  return profile ? { platform: profile.platform, handle: profile.handle, url: profile.url } : null;
}

/** Only accounts named in the video URL itself; short links and watch IDs need a lookup. */
export function videoAccount(value: string): { platform: CreatorPlatform; handle: string } | null {
  const link = creatorLink(value);
  if (!link) return null;
  const url = new URL(link), host = profileHost(url);
  let platform: CreatorPlatform, match: RegExpMatchArray | null;
  if (host === "tiktok.com") { platform = "tiktok"; match = url.pathname.match(/^\/@([^/]+)\/video\/[^/]+(?:\/|$)/); }
  else if (host === "x.com" || host === "twitter.com") { platform = "x"; match = url.pathname.match(/^\/([^/]+)\/status\/[^/]+(?:\/|$)/); }
  else if (host === "youtube.com") { platform = "youtube"; match = url.pathname.match(/^\/@([^/]+)\/.+/); }
  else if (host === "instagram.com") { platform = "instagram"; match = url.pathname.match(/^\/([^/]+)\/(?:reel|p)\/[^/]+(?:\/|$)/); }
  else return null;
  return match && PROFILE_HANDLE.test(match[1]) && !reservedHandle(platform, match[1]) && !url.username && !url.password
    ? { platform, handle: match[1] } : null;
}

/** One key for a video's public URL, without tracking parameters or alternate YouTube forms. */
export function creatorVideoKey(value: string): string {
  const url = new URL(value);
  let host = url.host.toLowerCase().replace(/^(www\.|m\.)/, "");
  let path = url.pathname.replace(/\/+$/, "");
  let video = host === "youtube.com" && path === "/watch" ? url.searchParams.get("v") : null;
  const short = host === "youtu.be" ? path.match(/^\/([^/]+)$/) : host === "youtube.com" ? path.match(/^\/shorts\/([^/]+)$/) : null;
  if (short) { host = "youtube.com"; path = "/watch"; video = short[1]; }
  return host + path + (video ? `?v=${video}` : "");
}

/** "locked": nothing links to the offer yet, though the page still takes an application. */
export const CREATOR_STATUSES = ["locked", "offer", "pending", "approved", "ended", "declined", "removed"] as const;
export type CreatorStatus = (typeof CREATOR_STATUSES)[number];
export const DECLINE_REASONS = ["not_about_camelbot", "missing_basics", "not_found", "other"] as const;
export type DeclineReason = (typeof DECLINE_REASONS)[number];
/** Why the team didn't count a creator's weekly video. */
export const VIDEO_REASONS = [...DECLINE_REASONS, "not_new", "not_yours"] as const;
export type VideoReason = (typeof VIDEO_REASONS)[number];
export const DECLINE_WORDS: Record<VideoReason, string> = {
  not_about_camelbot: "That video isn't about camelBot.",
  missing_basics: "It's missing some of the basics every video needs. Your creator page lists them.",
  not_found: "We couldn't open that video. Check that it's public.",
  not_new: "That isn't a new video.",
  not_yours: "We couldn't tell that account is yours. Say your code in the video next time so we know it's you.",
  other: "It wasn't the right fit this time.",
};

/** A weekly video: waiting for the team, approved (it started a week) or not counted. */
export const VIDEO_STATES = ["waiting", "approved", "rejected"] as const;
export type VideoState = typeof VIDEO_STATES[number];
/** The longest note the team can add to a decision DM. The longest DM with one stays under Discord's 2,000 characters. */
export const CREATOR_NOTE_MAX = 1000;
/** A note as the team typed it, without blank runs or edges; null when there's nothing to send. */
export function creatorNote(input: string | null | undefined): string | null {
  const note = (input ?? "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return note || null;
}
/** A person's Discord profile, for the team to find them: null for ids that aren't Discord's (test users). */
export const discordProfileUrl = (id: string) => /^\d{17,20}$/.test(id) ? `https://discord.com/users/${id}` : null;

const day = (date: Date) => date.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
/** The team's own words, last: Discord quotes everything after ">>> ". */
const withNote = (text: string, note?: string | null) => note ? `${text}\n**A note from the team:**\n>>> ${note}` : text;
/** The listed reason, unless it's "other" and the team wrote their own. */
const because = (reason: VideoReason, note?: string | null) => reason === "other" && note ? "" : `${DECLINE_WORDS[reason]} `;
/** camelBot's DMs to creators. A new maker has no DM here: the invite program's 50 credits already sends one. */
export const CREATOR_COPY = {
  approved: (until: Date, code: string, link: string, note?: string | null) => withNote(`**You're a camelBot creator!** For the next week you get ${CREATOR_DAILY_CREDITS} free credits a day for camel-builder and ${CREATOR_DAILY_CREDITS} for each bot, and the camelCreator role in the camelAI Discord. Add your next video by ${day(until)} to keep them. Your code is **${code}**. In every video, say camelBot is a Discord bot builder, tag @usecamelAI, add #ad or #sponsored and put your code in the caption. ${link}\nJoin the camelAI Discord to get your role and post your videos there: ${CREATOR_ROLE.invite}`, note),
  declined: (reason: DeclineReason, link: string, note?: string | null) => withNote(`**We couldn't approve your creator application yet.** ${because(reason, note)}You can post another video and apply again. ${link}`, note),
  ending: (until: Date, link: string) => `**Your creator limits and camelCreator role end on ${day(until)}.** Add your next video by then to keep them. ${link}`,
  ended: (code: string, link: string) => `**Your creator limits and camelCreator role ended.** Add a new video and they come back once we approve it. Your code ${code} still works. ${link}`,
  videoApproved: (until: Date, link: string, note?: string | null) => withNote(`**We approved your video!** Your creator limits and camelCreator role now run until ${day(until)}. Add your next video by then to keep them. ${link}`, note),
  /**
   * The video in angle brackets: a link without Discord's preview. next: the date to add another by while limits still
   * run, "ended" when this ended them, "off" when they had already ended, or null when a newer video is waiting and
   * there's nothing to ask.
   */
  videoRejected: (video: string, reason: VideoReason, next: Date | "ended" | "off" | null, link: string, note?: string | null) => withNote(next === "ended"
    ? `**We couldn't count your video, so your creator limits and camelCreator role have ended.** ${because(reason, note)}<${video}> Add a new one to get them back. ${link}`
    : `**We couldn't count your video.** ${because(reason, note)}<${video}>${next === "off" ? " Add a new one to get your creator limits and camelCreator role back."
      : next ? ` Add another by ${day(next)} to keep your creator limits and camelCreator role.` : ""} ${link}`, note),
  removed: "**Your creator account has ended.** Your code won't work any more, and the camelCreator role is gone. Use Get help if that looks wrong.",
};
