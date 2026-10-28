// Moderation's built-in lists and texts, the same in every server (settings.ts has what each server changes in
// /settings). Edit these to change what automod catches and what members are told.
import type { Questions } from "camel-bots";

/**
 * Blocked wherever the "Blocked words" rule is on, with each server's own (the blockedWords setting). Whole words, any
 * case, plus an "s" at the end; light leetspeak counts (0 for o, 1 or ! for i, @ for a, $ for s) and so do stretched
 * letters ("heeeck"). A phrase works too ("free nitro"). Add or remove words here.
 */
export const BLOCKED_WORDS: readonly string[] = ["nigger", "nigga", "faggot", "retard", "kike", "chink", "spic", "tranny"];

/** Discord's own sites: never a scam, and not a "link" for the links rule (message links, attachments, gifts). */
export const DISCORD_SITES: readonly string[] = [
  "discord.com", "discord.gg", "discordapp.com", "discordapp.net", "discord.gift", "discord.media", "discord.new", "discord.dev", "discordstatus.com", "dis.gd",
];

/**
 * Names scam links dress up as, and the sites that really are theirs. A site that isn't one of `sites` is a scam when
 * its name spells `name` with lookalike letters (dlscord.com, steamcommunlty.com), or has `name` in it and, unless
 * `nameIsEnough`, a word of BAIT_WORDS too (discord-gift.com; discordbotlist.com is fine).
 */
export const BRANDS: ReadonlyArray<{ name: string; sites: readonly string[]; nameIsEnough: boolean }> = [
  { name: "discord", sites: DISCORD_SITES, nameIsEnough: false },
  { name: "steamcommunity", sites: ["steamcommunity.com"], nameIsEnough: true },
  { name: "steampowered", sites: ["steampowered.com", "steamstatic.com"], nameIsEnough: true },
];
export const BAIT_WORDS: readonly string[] = ["gift", "nitro", "claim", "promo", "airdrop", "app"];

/** A line like these with a link (not to Discord's or Steam's own sites) makes a message a scam. Lowercase. */
export const SCAM_PHRASES: readonly RegExp[] = [
  /\b(free|claim|gift|get)\b[^\n]{0,40}\bnitro\b/,
  /\bnitro\b[^\n]{0,40}\b(free|gift|giveaway|claim)\b/,
  /\bsteam\b[^\n]{0,40}\b(gift|free|giveaway)\b/,
  /\b(free|gift)\b[^\n]{0,40}\bsteam\b/,
  /\b(airdrop|giveaway)\b[^\n]{0,40}\b(crypto|nft|eth|btc|usdt)\b/,
];

/** Capitals count only in a message with at least this many letters. */
export const CAPS_MIN_LETTERS = 10;

/**
 * The AI check's questions, all asked in one ctx.decide call (ai.ts). A `noul` answer is how likely it is (0 to 1); a
 * `score` is a level, turned into 0 to 1 by its place on the scale ("severe" is 1). Remove one to stop checking it;
 * add one (a `noul` or `score`) and its name to RULE_REASONS.
 */
export const AI_RULES = {
  toxic: { type: "noul", instructions: "Insults, slurs, hate or threats against someone." },
  spam: { type: "noul", instructions: "Spam, a scam, or a phishing or scam link." },
  nsfw: { type: "noul", instructions: "Sexual or graphic content." },
  harassment: { type: "score", instructions: "How much it harasses a member.", criteria: ["none", "teasing", "targeted", "severe"] },
} as const satisfies Questions;

/** Messages shorter than this (characters, spaces trimmed) aren't worth the AI check: "ok", "lol", an emoji. */
export const AI_MIN_LENGTH = 8;

/** Why automod caught a message, by rule: in the mod log, the audit log and the member's DM. */
export const RULE_REASONS: Readonly<Record<string, string>> = {
  scam: "a scam link", invites: "an invite to another server", links: "a link to a site that isn't allowed here", words: "a blocked word",
  mentions: "too many mentions", caps: "too many capitals", repeats: "the same message again and again",
  toxic: "toxic language", spam: "spam", nsfw: "sexual or graphic content", harassment: "harassing someone",
};

/**
 * What members are told by DM (the "Tell members by DM" setting). {server} is the server's name, {reason} why,
 * {warnings} "3 active warnings", {duration} "1h".
 */
export const MESSAGES = {
  warned: "⚠️ You were warned in **{server}**: {reason}\nYou have {warnings}.",
  timedOut: "⏳ You were timed out in **{server}** for {duration}: {reason}",
  kicked: "👢 You were kicked from **{server}**: {reason}",
  banned: "🔨 You were banned from **{server}**: {reason}",
} as const;

/** A moderator's action without a reason says this. */
export const NO_REASON = "No reason given";
/** Characters of a message's text the mod log shows. */
export const LOG_TEXT_MAX = 500;
