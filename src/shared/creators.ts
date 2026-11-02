/** The creator program (docs/creators.md), shared with the web app. No server imports. */
import { creditsOfCostUsd } from "./paywall.ts";

export type CreatorsMode = "off" | "team" | "on";
export const DEFAULT_CREATORS_MODE: CreatorsMode = "on";
export const CREATORS = {
  /** Days someone has to be active before the offer shows: their first day and two returns (user_days). */
  minActiveDays: 3,
  /**
   * Free AI a UTC day while a creator's limits run, at cost: camel-builder (everyone else has $1), and each bot. Production's
   * bots already get $5 each (AI_DAILY_USD), so the bot amount is only a floor: the offer names camel-builder alone.
   */
  builderDailyUsd: 5,
  botDailyUsd: 5,
  /** Limits run this long after a creator's newest video: from approval for the video they applied with. Videos don't stack. */
  weekDays: 7,
  /** How long after signing up someone can still type a creator's code. */
  codeWindowDays: 14,
  /** A person from a creator's code only counts as a maker with a Discord account at least this old when they claimed it. */
  makerAccountAgeDays: 7,
  /** The DM that limits are ending, this many days before: time to film this week's video. */
  endingNoticeDays: 2,
};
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

export const CREATOR_STATUSES = ["locked", "offer", "pending", "approved", "ended", "declined", "removed"] as const;
export type CreatorStatus = (typeof CREATOR_STATUSES)[number];
export const DECLINE_REASONS = ["not_about_camelbot", "not_found", "other"] as const;
export type DeclineReason = (typeof DECLINE_REASONS)[number];
/** Why the team didn't count a creator's weekly video: an application's reasons, and one that only fits a later video. */
export const VIDEO_REASONS = [...DECLINE_REASONS, "not_new"] as const;
export type VideoReason = (typeof VIDEO_REASONS)[number];
export const DECLINE_WORDS: Record<VideoReason, string> = {
  not_about_camelbot: "That video isn't about camelBot.",
  not_found: "We couldn't open that video. Check that it's public.",
  not_new: "That isn't a new video.",
  other: "It wasn't the right fit this time.",
};

const day = (date: Date) => date.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
/** camelBot's DMs to creators. A new maker has no DM here: the invite program's 50 credits already sends one. */
export const CREATOR_COPY = {
  approved: (until: Date, code: string, link: string) => `**You're a camelBot creator!** For the next week you get ${CREATOR_DAILY_CREDITS} free credits a day for camel-builder, 5× the usual. Add your next video by ${day(until)} to keep them. Your code is **${code}**. ${link}`,
  declined: (reason: DeclineReason, link: string) => `**We couldn't approve your creator application yet.** ${DECLINE_WORDS[reason]} You can post another video and apply again. ${link}`,
  ending: (until: Date, link: string) => `**Your creator limits end on ${day(until)}.** Add your next video by then to keep them. ${link}`,
  ended: (code: string, link: string) => `**Your creator limits ended today.** Add a new video to turn them back on. Your code ${code} still works. ${link}`,
  /** The video in angle brackets: a link without Discord's preview. */
  videoRejected: (video: string, reason: VideoReason, link: string) => `**We couldn't count one of your videos.** ${DECLINE_WORDS[reason]} <${video}> Add another one to keep your creator limits. ${link}`,
  removed: "**Your creator account has ended.** Your code won't work any more. Use Get help if that looks wrong.",
};
