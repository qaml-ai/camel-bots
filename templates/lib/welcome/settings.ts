// Welcome's settings, as /settings shows them (in this order); the welcome setup command changes the first ones too.
// Change a default here (the words' defaults are in config.ts); add a setting here and read it with
// `(await core.settings(guild)).<key>`. Role menus, rules and channel notes are in welcome's own tables (store.ts).
import type { Core, Settings } from "../core/index.ts";
import { ACCENT, COPY, DM_TEXT, GOODBYE_TEXT, START_TEXT, WELCOME_TEXT } from "./config.ts";

export const SETTINGS = {
  channel: { kind: "channel", label: "Welcome channel", empty: "The server's system channel", channelTypes: ["text", "announcement"], help: "Where welcome cards go. The bot must be added there." },
  message: { kind: "text", label: "Welcome message", default: WELCOME_TEXT, max: 1000, help: "{user} pings them. {name}, {server}, {count} and {nth} fill in." },
  title: { kind: "text", label: "Welcome title", default: COPY.welcomeTitle, max: 100, help: "{name}, {server}, {count} and {nth} fill in." },
  emoji: { kind: "text", label: "Emoji before the title", default: "", max: 64, help: "Shown before the title on welcome cards. Empty for none." },
  accent: { kind: "number", label: "Card colour", default: ACCENT, integer: true, min: 0, max: 16777215 },
  guide: { kind: "channels", label: "Channels to point to", max: 5, help: "Listed on the cards as where to start. Change their notes with Channel notes in welcome's setup." },
  startText: { kind: "text", label: "Start here text", default: START_TEXT, max: 500, help: "On the Start here card. {server} fills in." },
  picture: { kind: "text", label: "Picture or GIF", default: "", max: 300, help: "A link ending in .png, .jpg, .gif or .webp, shown under the welcome." },
  when: {
    kind: "choice", label: "Welcome them", default: "auto",
    choices: {
      auto: "Automatic. As soon as they join, or once verification lets them in when this bot verifies people.",
      join: "As soon as they join",
      rules: "Once they agree to the rules",
      verified: "Once verification lets them in",
    },
  },
  autoRoles: { kind: "roles", label: "Roles for everyone who joins", max: 5, help: "Bots don't get them. Never pick a role that opens the server when it verifies people." },
  roleDelay: { kind: "duration", label: "Wait before giving them", default: 0, min: 0, max: 7 * 86_400_000, help: "Using Discord's rules screening? Wait 10m, so people read the rules first." },
  agreeRole: { kind: "role", label: "Role for agreeing to the rules", empty: "None. Agreeing just says thanks.", help: "Given when someone presses I agree on the rules." },
  botRoles: { kind: "roles", label: "Roles for bots that join", max: 3, help: "Apps that join get these, and no welcome." },
  sayHi: { kind: "toggle", label: "Say hi button", default: true, help: "Members press it to greet a newcomer. It adds their name to the card, with no ping." },
  checkNames: { kind: "toggle", label: "Check names first", default: true, help: "Leave rude names and ads out of welcomes. An AI check, about $1 for 100,000 joins." },
  pingRole: { kind: "role", label: "Ping a role", empty: "Nobody", help: "Pinged on each welcome card, but not in a wave. The role must let anyone @mention it." },
  goodbye: { kind: "toggle", label: "Goodbye messages", default: false, help: "Say so when someone leaves. Discord can't tell a ban from a leave." },
  goodbyeChannel: { kind: "channel", label: "Goodbye channel", empty: "The welcome channel", channelTypes: ["text", "announcement"] },
  goodbyeMessage: { kind: "text", label: "Goodbye message", default: GOODBYE_TEXT, max: 300, help: "{name} and {count} fill in." },
  logChannel: { kind: "channel", label: "Join log", empty: "Off", channelTypes: ["text"], help: "For staff. Arrivals, account ages, hidden names and waves, once a minute at most." },
  discordPage: {
    kind: "choice", label: "Also point to", default: "none", help: "Discord's own pages. They work in Community servers that use them.",
    choices: { none: "Nothing more", customize: "Channels & Roles", browse: "Browse Channels", guide: "Server Guide" },
  },
  dm: { kind: "toggle", label: "Welcome DM", default: false, help: "Also DM each new member. Some have DMs from servers off." },
  dmMessage: { kind: "text", label: "Welcome DM message", default: DM_TEXT, max: 1000, help: "{name}, {server} and {count} fill in." },
} as const satisfies Settings;

export type WelcomeCore = Core<typeof SETTINGS>;
export type WelcomeSettings = Awaited<ReturnType<WelcomeCore["settings"]>>;
export type When = keyof typeof SETTINGS.when.choices;
