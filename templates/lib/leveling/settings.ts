// Leveling's settings, as /settings shows them (in this order). Change a default here; add a setting here and read it
// with `(await core.settings(guild)).<key>`.
import type { Core, Settings } from "../core/index.ts";

export const SETTINGS = {
  announce: { kind: "toggle", label: "Level-up messages", default: true, help: "Say so when someone reaches a new level." },
  message: { kind: "text", label: "Level-up message", default: "🎉 {user} reached **level {level}**!", max: 300, help: "{user} mentions them, {name} is their name, {level} the new level." },
  cooldown: { kind: "duration", label: "XP cooldown", default: 60_000, min: 0, max: 3_600_000, help: "After earning XP, how long until a message earns more." },
  xpMin: { kind: "number", label: "Least XP a message", default: 15, min: 1, max: 1_000, integer: true },
  xpMax: { kind: "number", label: "Most XP a message", default: 25, min: 1, max: 1_000, integer: true },
  channel: { kind: "channel", label: "Level-up channel", empty: "Where they leveled up", channelTypes: ["text", "announcement"], help: "Where level-up messages go. The bot must be added there." },
  rewardMode: { kind: "choice", label: "Reward roles kept", default: "stack", choices: { stack: "Every reward role earned", replace: "Only the highest reward role" } },
  bonusRoles: { kind: "roles", label: "Bonus XP roles", help: "Members with one of these earn more XP (server boosters, say)." },
  bonusMultiplier: { kind: "number", label: "Bonus XP multiplier", default: 2, min: 1, max: 10, help: "How many times the XP bonus roles earn." },
  ignoredChannels: { kind: "channels", label: "No-XP channels", help: "Messages here earn nothing (a spam or bot channel). Threads count apart from their channel." },
  ignoredRoles: { kind: "roles", label: "No-XP roles", help: "Members with one of these earn nothing." },
} as const satisfies Settings;

export type LevelingCore = Core<typeof SETTINGS>;
export type RewardMode = keyof typeof SETTINGS.rewardMode.choices;
