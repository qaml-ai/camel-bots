// Verification's settings, as /settings shows them (in this order). Change a default here; add a setting here and read
// it with `(await core.settings(guild)).<key>`. Some show only in some bots (hiddenKeys): Hide the verify
// channel after with CHANNELS, the Roblox toggle with the roblox module, the Minecraft ones with GAME, the removals with
// KICKS, and the Rules and Full rules channel without welcome (whose rules are the bot's then).
import type { Core, SettingValues, Settings } from "../core/index.ts";
import { CHANNELS, DAY, GAME, KICKS } from "./config.ts";

const MINUTE = 60_000;

/** The panel's words: the Panel message setting starts as this. `{server}` is the server's name. */
export const PANEL_TEXT = [
  "## Welcome to {server}",
  "To keep out spam accounts, new members verify before they see the rest of the server. It takes a few seconds.",
  "-# Been here before? Press Verify and you're back in with one tap. Only you will see the next step.",
].join("\n");

export const SETTINGS = {
  verifiedRole: { kind: "role", label: "Verified role", empty: "Made by setup", help: "Opens the server. Passing gives it. A role the server already uses works too." },
  alsoGive: { kind: "roles", label: "Also give", max: 5, help: "More roles for people who pass, like a Member role. Each one is another role change a pass." },
  unverifiedRole: { kind: "role", label: "Unverified role", help: "For servers that gate with one. Taken when people pass. Given on joining only when the bot sees people join." },
  challenge: { kind: "choice", label: "Challenge", default: "emoji", choices: { emoji: "Tap the emoji", button: "Just press Verify", question: "Answer the question" }, help: "Two taps stop scripts that only press buttons, and bother nobody." },
  question: { kind: "text", label: "Question", default: "What brings you to this server? A few words is fine.", max: 200, help: "Easy for a person, useful for staff to read, hard for a script." },
  goodAnswer: { kind: "text", label: "What counts as a good answer", default: "", max: 300, help: "Empty means any real answer. For example: It mentions Minecraft." },
  newAccounts: { kind: "duration", label: "Ask the question to accounts under", default: 7 * DAY, min: 0, max: 365 * DAY, help: "Accounts younger than this answer the question as well as the check. 0s means never." },
  review: { kind: "choice", label: "Staff review", default: "unsure", choices: { unsure: "When the checks aren't sure", never: "Never", everyone: "Everyone" }, help: "A person looks at the unclear cases only." },
  staffYounger: { kind: "duration", label: "Staff let in accounts under", default: 0, min: 0, max: 365 * DAY, help: "Accounts younger than this wait until staff let them in (with Staff review on Never, until they're old enough). 0s means off." },
  checkNames: { kind: "toggle", label: "Check names", default: true, help: "Names that pretend to be staff or advertise go to staff." },
  agreeRules: { kind: "toggle", label: "Agree to the rules", default: false, help: "The check doubles as agreeing to the rules." },
  rules: { kind: "text", label: "Rules", default: "Be kind. No spam, ads or scams. Keep it safe for work. Listen to staff. Follow Discord's rules.", max: 1000, help: "Shown in the check when Agree to the rules is on." },
  rulesChannel: { kind: "channel", label: "Full rules channel", help: "Linked under the rules." },
  beforeSetup: { kind: "toggle", label: "Members from before setup skip it", default: true, help: "One tap for people already here." },
  sendTo: { kind: "channel", label: "Send them to", help: "Named in the You're in message." },
  panelMessage: { kind: "text", label: "Panel message", default: PANEL_TEXT, max: 1000, help: "{server} is the server's name. The panel changes when this does." },
  staffChannel: { kind: "channel", label: "Staff channel", channelTypes: ["text"], help: "Reviews and raid alerts." },
  logChannel: { kind: "channel", label: "Log channel", channelTypes: ["text"], help: "Every pass, miss and decision." },
  raidAt: {
    kind: "number", label: "Raid mode at", default: 10, min: 0, max: 100, integer: true,
    help: "New accounts (under 30 days) starting to verify within 2 minutes that turn raid mode on. Three times as many of any age do too, and with joins, this many joins in a minute. Set it to 0 to turn raid mode on only by hand.",
  },
  raidMode: { kind: "choice", label: "When raid mode is on", default: "stricter", choices: { stricter: "Stricter", staff: "Staff check everyone", pause: "Pause" }, help: "Stricter keeps real people coming in." },
  raidLasts: { kind: "duration", label: "Raid mode lasts", default: 30 * MINUTE, min: 5 * MINUTE, max: DAY, help: "How long it stays on after the last burst." },
  hideVerify: { kind: "toggle", label: "Hide the verify channel after", default: true, help: "Keeps verified members' channel list clean." },
  robloxRequired: { kind: "toggle", label: "Linking a Roblox account is required", default: true, help: "The Roblox link replaces the emoji." },
  minecraftRequired: { kind: "toggle", label: "Linking is required", default: true, help: "Members enter their Minecraft name in the check." },
  minecraftOnePer: { kind: "toggle", label: "One account per member", default: true, help: "A name linked to someone else goes to staff." },
  minecraftNames: { kind: "choice", label: "Minecraft names", default: "trust", choices: { trust: "Trust them", staff: "Staff confirm them" }, help: "Names can't be proven." },
  removeAfter: { kind: "duration", label: "Remove people who haven't verified after", default: 0, min: 0, max: 30 * DAY, help: "0s means off. Without joins, only people who pressed Verify." },
  removeMisses: { kind: "toggle", label: "Remove people after 6 misses in a day", default: false },
} as const satisfies Settings;

export type VerificationSettings = SettingValues<typeof SETTINGS>;
export type VerificationCore = Core<typeof SETTINGS>;

/** Shared by /settings and the dashboard, without importing the module's entry point. */
export function hiddenKeys(core: VerificationCore): Array<keyof typeof SETTINGS> {
  return [
    ...(CHANNELS ? [] : ["hideVerify" as const]),
    ...(core.module("roblox") ? [] : ["robloxRequired" as const]),
    ...(GAME === "minecraft" ? [] : ["minecraftRequired" as const, "minecraftOnePer" as const, "minecraftNames" as const]),
    ...(KICKS ? [] : ["removeAfter" as const, "removeMisses" as const]),
    ...(core.module("welcome") ? ["rules" as const, "rulesChannel" as const] : []),
  ];
}
