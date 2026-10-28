// Moderation's settings, as /settings shows them (in this order). Change a default here; add a setting here and read it
// with `(await core.settings(guild)).<key>`. Word lists, scam patterns, the AI's questions and what members are told
// are in config.ts (the bot's code, the same in every server).
import type { Core, SettingValues, Settings } from "../core/index.ts";

/** What an automod rule does with a message it catches. */
export const RULE_ACTIONS = { off: "Off", log: "Only log it", delete: "Delete it", strike: "Delete it and warn them" } as const;

export const SETTINGS = {
  logChannel: { kind: "channel", label: "Mod log channel", empty: "No log", channelTypes: ["text"], help: "Every action and automod catch is logged here. The bot must be added there." },
  dmMembers: { kind: "toggle", label: "Tell members by DM", default: true, help: "DM members who are warned, timed out, kicked or banned, with the reason." },

  // Strikes (strikes.ts): a member's active warnings decide what happens next.
  warnExpiry: { kind: "duration", label: "Warnings last", default: 30 * 86_400_000, min: 0, max: 365 * 86_400_000, help: "After this a warning stops counting. 0s: forever." },
  timeoutAt: { kind: "number", label: "Timeout at warnings", default: 3, min: 0, max: 50, integer: true, help: "0: never." },
  timeoutFor: { kind: "duration", label: "Timeout length", default: 3_600_000, min: 60_000, max: 28 * 86_400_000 },
  kickAt: { kind: "number", label: "Kick at warnings", default: 5, min: 0, max: 50, integer: true, help: "0: never." },
  banAt: { kind: "number", label: "Ban at warnings", default: 0, min: 0, max: 50, integer: true, help: "0: never." },

  // Automod (automod.ts): who and where it skips, then each rule's action and limits, in the order it checks them.
  trustedRoles: { kind: "roles", label: "Trusted roles", help: "Automod skips members with these, staff (General page) and the owner." },
  freeChannels: { kind: "channels", label: "Channels automod skips" },
  scam: { kind: "choice", label: "Scam links", default: "strike", choices: RULE_ACTIONS, help: "Free Nitro and Steam gifts, and links dressed up as Discord's or Steam's." },
  invites: { kind: "choice", label: "Invites to other servers", default: "strike", choices: RULE_ACTIONS },
  links: { kind: "choice", label: "Links", default: "off", choices: RULE_ACTIONS, help: "Links to sites not on the allowed list." },
  allowedLinks: { kind: "text", label: "Allowed sites", default: "youtube.com, youtu.be, tenor.com, giphy.com", max: 1000, help: "Comma-separated; their subdomains too. discord.gg/yourcode allows that invite." },
  words: { kind: "choice", label: "Blocked words", default: "strike", choices: RULE_ACTIONS, help: "The bot's own list and this server's." },
  blockedWords: { kind: "text", label: "This server's blocked words", default: "", max: 1000, help: "Comma-separated. Whole words, any case; 0 for o and the like count." },
  mentions: { kind: "choice", label: "Mass mentions", default: "strike", choices: RULE_ACTIONS },
  mentionLimit: { kind: "number", label: "Mentions allowed", default: 5, min: 1, max: 50, integer: true, help: "In one message; more is a mass mention." },
  caps: { kind: "choice", label: "All caps", default: "delete", choices: RULE_ACTIONS },
  capsPercent: { kind: "number", label: "Caps at (%)", default: 70, min: 50, max: 100, integer: true, help: "This share of a message's letters in capitals (10 letters or more)." },
  repeats: { kind: "choice", label: "Repeated messages", default: "delete", choices: RULE_ACTIONS },
  repeatCount: { kind: "number", label: "Repeats caught at", default: 3, min: 2, max: 20, integer: true, help: "The same message this many times in a row, within the time below." },
  repeatWindow: { kind: "duration", label: "Repeat window", default: 30_000, min: 5_000, max: 600_000 },
  ai: { kind: "choice", label: "AI check", default: "strike", choices: RULE_ACTIONS, help: "Toxic, spam or scam, sexual, harassing. Spends the bot's AI budget." },
  aiActAt: { kind: "number", label: "AI: act at", default: 0.9, min: 0.5, max: 1, help: "How sure (0 to 1) the AI must be to act as the AI check says." },
  aiLogAt: { kind: "number", label: "AI: log at", default: 0.6, min: 0, max: 1, help: "Surer than this, but not enough to act: logged and kept." },
} as const satisfies Settings;

export type ModerationCore = Core<typeof SETTINGS>;
export type ModerationSettings = SettingValues<typeof SETTINGS>;
export type RuleAction = keyof typeof RULE_ACTIONS;
