// Economy's settings, as /settings shows them (in this order). Change a default here; read them with
// `await core.settings(guild)`. Amounts, waits and limits that stay in code are listed in README.md.
import type { Core, Settings, SettingValues } from "../core/index.ts";
import { CASINO_ON } from "./config.ts";

const DAY = 86_400_000;

export const SETTINGS = {
  currencyName: { kind: "text", label: "Money's name", default: "coins", max: 24, help: "What the money is called, in labels. Also set by /coins manage name:." },
  currencyEmoji: { kind: "text", label: "Money's emoji", default: "🪙", max: 64, help: "Shown before every amount. A server emoji is set with /coins manage emoji:, since forms can't take one." },
  dailyAmount: { kind: "number", label: "Daily coins", default: 100, min: 0, max: 1_000_000, integer: true, help: "The daily's base pay." },
  streakBonus: { kind: "number", label: "Streak bonus", default: 10, min: 0, max: 100_000, integer: true, help: "Extra for each day in a row." },
  streakMax: { kind: "number", label: "Streak bonus days", default: 10, min: 0, max: 365, integer: true, help: "Days the bonus keeps growing (by default 🪙 200 from day 11)." },
  workMin: { kind: "number", label: "Least work pay", default: 30, min: 0, max: 1_000_000, integer: true, help: "Odd jobs' pay." },
  workMax: { kind: "number", label: "Most work pay", default: 70, min: 0, max: 1_000_000, integer: true, help: "Odd jobs' pay." },
  workCooldown: { kind: "duration", label: "Time between shifts", default: 3_600_000, min: 60_000, max: DAY },
  chatCoins: { kind: "toggle", label: "Coins for chatting", default: true },
  chatMin: { kind: "number", label: "Least chat coins", default: 1, min: 0, max: 1_000, integer: true, help: "Coins a message." },
  chatMax: { kind: "number", label: "Most chat coins", default: 5, min: 0, max: 1_000, integer: true, help: "Coins a message." },
  chatCooldown: { kind: "duration", label: "Chat coin cooldown", default: 60_000, min: 10_000, max: 3_600_000, help: "A message earns at most once in this time." },
  chatDailyCap: { kind: "number", label: "Chat coins a day", default: 200, min: 0, max: 1_000_000, integer: true, help: "Most a member earns from chat a day (0: no cap). Keeps scripts from farming." },
  noCoinChannels: { kind: "channels", label: "No-coin channels", help: "Messages here earn nothing (spam, bot and counting channels)." },
  multiplier: { kind: "number", label: "Coin multiplier", default: 1, min: 0.1, max: 10, help: "Multiplies daily, streak, role pay, work and chat. A boost replaces it while on." },
  casino: { kind: "toggle", label: "Casino", default: CASINO_ON, help: "Coin flip and slots. Turn off for a younger server, or one that doesn't want them." },
  casinoChannels: { kind: "channels", label: "Casino channels", help: "Where games can be played. None: anywhere." },
  maxBet: { kind: "number", label: "Biggest bet", default: 10_000, min: 10, max: 1_000_000_000, integer: true, help: "Most one game can bet (the least is 🪙 10)." },
  minAccountAge: { kind: "duration", label: "Account age to send", default: 14 * DAY, min: 0, max: 90 * DAY, help: "Discord accounts newer than this can't send coins." },
  newMemberWait: { kind: "duration", label: "Wait to send", default: 3 * DAY, min: 0, max: 30 * DAY, help: "Members who joined more recently can't send coins." },
  receiveLimit: { kind: "number", label: "Most received a day", default: 10_000, min: 0, max: 1_000_000_000, integer: true, help: "Most one member can get from other members in a day. Stops alts feeding one main. Staff gifts and prizes don't count. Raise it if you raise earnings. 0: no limit." },
  logChannel: { kind: "channel", label: "Log channel", empty: "Off", channelTypes: ["text"], help: "Where staff changes, big sends, purchases and resets go." },
  requestChannel: { kind: "channel", label: "Request channel", empty: "The log channel", channelTypes: ["text"], help: "Where request items reach staff." },
  staffSelfEdit: { kind: "toggle", label: "Staff can change their own coins", default: false, help: "With /coins change. The owner always can." },
  // Kept with the settings, so the message path reads them for free, but left off /settings (`hidden` in index.ts):
  // the boost the staff card starts, and two things done once.
  boostX: { kind: "number", label: "Coin boost", default: 0, min: 0, max: 10, help: "Set with Coin boost on /coins manage." },
  boostUntil: { kind: "number", label: "Coin boost ends", default: 0, min: 0, max: 1e14 },
  seeded: { kind: "toggle", label: "Default items added", default: false },
  starterUsed: { kind: "toggle", label: "Starter shop used", default: false },
} as const satisfies Settings;

/** The settings /settings leaves out: kept by the bot itself. */
export const HIDDEN = ["boostX", "boostUntil", "seeded", "starterUsed"] as const;

export type EconomyCore = Core<typeof SETTINGS>;
export type Values = SettingValues<typeof SETTINGS>;

/** Whether a coin boost is on at `now` (it counts only before its end, so a late timer changes nothing). */
export const boostOn = (s: Values, now: number) => s.boostX > 0 && s.boostUntil > now;
/** What daily, streak, role pay, work and chat are multiplied by now: the boost while on, else the setting. */
export const multiplierNow = (s: Values, now: number) => (boostOn(s, now) ? s.boostX : s.multiplier);
