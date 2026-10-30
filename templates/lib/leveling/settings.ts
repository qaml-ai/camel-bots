// Server choices and defaults. The labels and help live in config.ts.
import type { Core, Settings } from "../core/index.ts";
import { TEXT } from "./config.ts";

export const SETTINGS = {
  announce: { kind: "toggle", label: TEXT.settings.announce, default: true, help: TEXT.settings.announceHelp },
  announceLevels: { kind: "choice", label: TEXT.settings.announceLevels, default: "every", choices: { every: TEXT.settings.every, five: TEXT.settings.five, rewards: TEXT.settings.rewards } },
  message: { kind: "text", label: TEXT.settings.message, default: TEXT.settings.messageDefault, max: 300, help: TEXT.settings.messageHelp },
  cooldown: { kind: "duration", label: TEXT.settings.cooldown, default: 60_000, min: 0, max: 3_600_000, help: TEXT.settings.cooldownHelp },
  xpMin: { kind: "number", label: TEXT.settings.xpMin, default: 15, min: 1, max: 1_000, integer: true },
  xpMax: { kind: "number", label: TEXT.settings.xpMax, default: 25, min: 1, max: 1_000, integer: true },
  channel: { kind: "channel", label: TEXT.settings.channel, empty: TEXT.settings.channelEmpty, channelTypes: ["text", "announcement"], help: TEXT.settings.channelHelp },
  rewardMode: { kind: "choice", label: TEXT.settings.rewardMode, default: "stack", choices: { stack: TEXT.settings.stack, replace: TEXT.settings.replace } },
  bonusRoles: { kind: "roles", label: TEXT.settings.bonusRoles, help: TEXT.settings.bonusHelp },
  bonusMultiplier: { kind: "number", label: TEXT.settings.multiplier, default: 2, min: 1, max: 10, help: TEXT.settings.multiplierHelp },
  ignoredChannels: { kind: "channels", label: TEXT.settings.ignoredChannels, channelTypes: ["text", "announcement"], help: TEXT.ignoredHelp },
  ignoredRoles: { kind: "roles", label: TEXT.settings.ignoredRoles, help: TEXT.settings.ignoredRolesHelp },
} as const satisfies Settings;

export type LevelingCore = Core<typeof SETTINGS>;
export type RewardMode = keyof typeof SETTINGS.rewardMode.choices;
