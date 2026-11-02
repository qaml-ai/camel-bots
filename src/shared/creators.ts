/** The creator program (docs/creators.md), shared with the web app. No server imports. */
import { creditsOfCostUsd } from "./paywall.ts";

export type CreatorsMode = "off" | "team" | "on";
export const DEFAULT_CREATORS_MODE: CreatorsMode = "on";
export const CREATORS = {
  /** Days someone has to be active before the offer shows: their first day and two returns (user_days). */
  minActiveDays: 3,
  /** Free AI a UTC day while a creator's limits run, at cost: camel-builder, and each bot. Everyone else has $1 of each. */
  builderDailyUsd: 5,
  botDailyUsd: 5,
  /** How long limits run from approval, what each new maker adds, and the furthest ahead they can reach. */
  startDays: 30,
  daysPerMaker: 30,
  maxDaysAhead: 90,
  /** How long after signing up someone can still type a creator's code. */
  codeWindowDays: 14,
  /** A person from a creator's code only counts as a maker with a Discord account at least this old when they claimed it. */
  makerAccountAgeDays: 7,
  /** The DM that limits are ending, this many days before. */
  endingNoticeDays: 7,
};
/** What the limits read as, in credits (a free day for everyone else is 175). */
export const CREATOR_DAILY_CREDITS = Math.round(creditsOfCostUsd(CREATORS.builderDailyUsd));

export const CREATOR_CODE = /^[A-Z0-9]{3,20}$/;
/** Codes that would read as ours. */
export const RESERVED_CREATOR_CODES: readonly string[] = ["ADMIN", "CAMEL", "CAMELAI", "CAMELBOT", "CAMELBOTS", "CAMELRUN", "DISCORD", "FREE", "HELP", "MOD", "OFFICIAL", "STAFF", "SUPPORT", "TEAM"];
/** Upper-case a code as typed. */
export const creatorCode = (input: string) => input.trim().toUpperCase();

export const CREATOR_STATUSES = ["locked", "offer", "pending", "approved", "ended", "declined", "removed"] as const;
export type CreatorStatus = (typeof CREATOR_STATUSES)[number];
export const DECLINE_REASONS = ["not_about_camelbot", "not_found", "other"] as const;
export type DeclineReason = (typeof DECLINE_REASONS)[number];
export const DECLINE_WORDS: Record<DeclineReason, string> = {
  not_about_camelbot: "That video isn't about camelBot.",
  not_found: "We couldn't open that video. Check that it's public.",
  other: "It wasn't the right fit this time.",
};

const day = (date: Date) => date.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
/** camelBot's DMs to creators. */
export const CREATOR_COPY = {
  approved: (until: Date, code: string, link: string) => `**You're a camelBot creator!** You get ${CREATOR_DAILY_CREDITS} free credits a day for camel-builder and ${CREATOR_DAILY_CREDITS} for each bot, until ${day(until)}. Your code is **${code}**. Each new person who makes a bot with it adds ${CREATORS.daysPerMaker} days. ${link}`,
  declined: (reason: DeclineReason, link: string) => `**We couldn't approve your creator application yet.** ${DECLINE_WORDS[reason]} You can post another video and apply again. ${link}`,
  maker: (until: Date, link: string) => `**Someone made their first bot with your code.** Your creator limits now run until ${day(until)}. ${link}`,
  ending: (until: Date, code: string, link: string) => `**Your creator limits end on ${day(until)}.** One new person who makes a bot with your code ${code} adds ${CREATORS.daysPerMaker} more days. ${link}`,
  ended: (code: string, link: string) => `**Your creator limits ended today.** Your code ${code} still works. The next new person who makes a bot with it turns them back on for ${CREATORS.daysPerMaker} days. ${link}`,
  removed: "**Your creator account has ended.** Your code won't work any more. Use Get help if that looks wrong.",
};
