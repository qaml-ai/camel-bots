// Roblox's settings, as /settings shows them (in this order). Defaults are what most servers keep; setup's presets set
// some of them. Binds (which roles follow which ranks) aren't settings: they're rows, edited on setup's Roles page.
import type { Core, Settings } from "../core/index.ts";

const HOUR = 3_600_000, DAY = 86_400_000;

export const SETTINGS = {
  group: { kind: "number", label: "Your Roblox group", default: 0, min: 0, max: 100_000_000_000, integer: true, help: "Its id (the number in its link). Set by setup. 0: none, members are only linked." },
  linkedRole: { kind: "role", label: "Role for linked members", empty: "None", help: "Everyone with a linked Roblox account gets it. Setup makes one called Verified." },
  minAge: { kind: "duration", label: "Roblox account at least", default: 0, min: 0, max: 365 * DAY, help: "Throwaway accounts are days old. 0s: no limit." },
  mustBeInGroup: { kind: "toggle", label: "Must be in our group", default: false, help: "Off: recruits often join the Discord before the group." },
  oneAccount: { kind: "toggle", label: "One Roblox account per member", default: true, help: "A second member linking the same account is held for staff. The strongest sign of an alt." },
  nickname: { kind: "text", label: "Nickname", default: "{roblox}", max: 32, help: "{roblox} is the Roblox username, {display} the display name, {rank} their rank in your group. Type none for no nicknames." },
  keepNicknames: { kind: "roles", label: "Leave these nicknames alone", help: "Members with one of these keep their own names (staff, say)." },
  checkEvery: { kind: "duration", label: "Check ranks every", default: 12 * HOUR, min: HOUR, max: 7 * DAY, help: "How out of date a member's roles may get before a message or the hourly check looks again." },
  takeRoles: { kind: "toggle", label: "Take roles that no longer fit", default: true, help: "Off: Roblox roles are only given, never taken (a server moving from another bot, or roles given by hand)." },
  showRobloxChanges: { kind: "toggle", label: "Show rank changes made on Roblox", default: true, help: "A line in the rank log when a check sees a new rank." },
  onUnlink: { kind: "choice", label: "When someone unlinks", default: "take", choices: { take: "Take their Roblox roles", keep: "Leave them until staff update" } },
  logChannel: { kind: "channel", label: "Log channel", empty: "None", channelTypes: ["text"], help: "Links, unlinks, held members and Update everyone." },
  rankRoles: { kind: "roles", label: "Can change ranks", help: "Beyond the staff roles: trainers, HR. They still rank only below their own Roblox rank." },
  rankLog: { kind: "channel", label: "Rank log channel", empty: "None", channelTypes: ["text"], help: "Every rank change." },
  rankFromApplications: { kind: "toggle", label: "Rank from accepted applications", default: false, help: "With the bot's applications part: accepting an application sets the group rank its role stands for. It changes Roblox, so it starts off." },
  keyName: { kind: "text", label: "Key name", default: "ROBLOX_API_KEY", max: 64, help: "The bot secret with this server's ranking key. It starts with ROBLOX_. Change it for a bot in two servers with two groups." },
  game: { kind: "text", label: "Game", default: "", max: 120, help: "A game link or id. Set on setup's Game page." },
  gameChannel: { kind: "channel", label: "Game status channel", empty: "None", channelTypes: ["text", "announcement"], help: "Where the status post lives." },
  // Setup turns it on: the message handler's free "is this server set up" check. Never shown.
  ready: { kind: "toggle", label: "Set up", default: false },
} as const satisfies Settings;

export type RobloxSettings = typeof SETTINGS;
export type RobloxCore = Core<RobloxSettings>;
export type Values = Awaited<ReturnType<RobloxCore["settings"]>>;

/** The Nickname setting as a template, or "" for none. */
export function nicknameTemplate(values: Values): string {
  const template = values.nickname.trim();
  return /^(none|off|-)$/i.test(template) ? "" : template;
}
