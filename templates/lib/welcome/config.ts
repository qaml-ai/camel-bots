// Welcome's words, numbers and presets: what a bot owner asks to change ("say Welcome to the Cafe!", "a games role
// menu", "in Spanish") lands here. Every member-facing word is in COPY, so a translation is this one file. Staff change
// a server's own message, channels and roles in the welcome setup command and /settings; these are what they start as.
//
// Placeholders: {user} mentions (pings) them, {name} is their name, {server} the server's name, {count} the member
// count ("1,234"), {nth} the same as an ordinal ("1,234th", English: translated words use {count}).
import { COLORS } from "../core/index.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;

// ---- Switches (one line each; flipping one is the whole change) ----

/**
 * The welcome DM, off in code: no server is asked for Manage Messages (DMs need `messages: true`). true: the manifest
 * asks for it, /settings shows Welcome DM and its message, and each server that turns Welcome DM on DMs newcomers.
 */
export const WELCOME_DM: boolean = false;
/**
 * The Ping a role setting (a role pinged on each welcome card). Off: no setting, no ping, no `mentionRoles` flag. On, the
 * manifest asks for `mentionRoles`, which lets this whole bot ping the roles its posts mention (when the server lets
 * anyone mention them), so every other post here names a role in words.
 */
export const ROLE_PINGS: boolean = false;
/** In a raid (core.raid): one wave card a batch, naming and pinging nobody (true), or no card at all (false). */
export const RAID_WAVE_CARDS: boolean = true;
/** In a raid: join roles wait until it ends (true), so moderation's raid timeouts go first in the shared queue. */
export const RAID_HOLDS_ROLES: boolean = true;
/** Buttons another module answers, on the Start here card (2 at most): `{ customId: "verification:go", label: "Verify", emoji: "✅" }`. */
export const EXTRA_BUTTONS: ReadonlyArray<{ customId: string; label: string; emoji?: string }> = [];

// ---- Numbers ----

/** The cards' accent bar. */
export const ACCENT: number = COLORS.brand;
/** The most often a welcome card goes out, by the server's member count: [below this many members, wait]. */
export const BATCH_BY_SIZE: ReadonlyArray<readonly [number, number]> = [[1_000, MINUTE], [10_000, 5 * MINUTE], [Infinity, 15 * MINUTE]];
/** The least a batch waits, so people joining together share a card. */
export const GATHER_MS = 10_000;
/** People in one card from which it is a wave card (no names, pings or pictures). */
export const WAVE_LINE = 10;
/** After a wave card, how long every card is one too (a raid's tail isn't pinged one by one). */
export const WAVE_QUIET_MS = 10 * MINUTE;
/** Someone leaving this soon after joining is taken off their card and gets no goodbye. */
export const QUICK_LEAVE_MS = 10 * MINUTE;
/** Someone back within this long gets their roles but no second card. Join rows are kept this long. */
export const REJOIN_MS = 7 * DAY;
/** A group card shows its people's pictures when it has at most this many. */
export const GALLERY_MAX = 4;
/** The name check hides a name the AI is at least this sure is rude or an ad. */
export const NAME_LINE = 0.8;
/** When Discord or camel says wait, what it was doing is tried again after this long. */
export const RETRY_MS = 30_000;
/** A card waits this long for the name check while camel says wait; past it the pattern alone decides (as with no AI budget). */
export const NAMES_BUSY_MS = 10 * MINUTE;
/** A goodbye that has waited this long for Discord is dropped. */
export const BYE_LATE_MS = 10 * MINUTE;
/** Say hi edits a card at most once in this long; presses in between share the next edit. */
export const HI_EDIT_GAP_MS = 5_000;
/** A role menu press: one per member in this long, and this many a minute. */
export const CLICK_GAP_MS = 2_000;
export const CLICKS_A_MINUTE = 10;
export const MAX_MENUS = 10;
export const MAX_MENU_ROLES = 25;
/** A posted menu shows a button per role up to this many; more get one Choose roles button. */
export const MAX_ROLE_BUTTONS = 20;
export const MAX_RULES = 15;
export const RULE_MAX = 200;
/** Member numbers that get the milestone line; past the last, every 1,000. */
export const MILESTONES: readonly number[] = [10, 25, 50, 100, 250, 500, 1_000];

// ---- Words ----

/** The Welcome message setting's default. */
export const WELCOME_TEXT = "Hi {user}, make yourself at home in **{server}**. We're glad you're here!";
/** Lines picked at random instead of WELCOME_TEXT, for servers that kept the default message. Empty: always WELCOME_TEXT. */
export const WELCOME_LINES: readonly string[] = [];
export const START_TEXT = "Welcome to **{server}**! Here's where to begin.";
export const GOODBYE_TEXT = "**{name}** left. We're {count} now.";
export const DM_TEXT = "Welcome to **{server}**, {name}! Say hi in the server when you're ready.";

export const COPY = {
  welcomeTitle: "Welcome, {name}!",
  groupTitle: "Welcome, everyone!",
  waveText: "{n} people just joined. Welcome to **{server}**, all of you!",
  hiddenTitle: "Welcome!",
  hiddenText: "Welcome to **{server}**, new member! We're glad you're here.",
  /** For people whose names were left out of a group card ("Ann, Bo and 1 more"), and a card of only them. */
  more: "{n} more",
  newMembers: "{n} new members",
  footer: "You're member #{count}.",
  milestone: "🎉 You're member #{count}! That's a milestone.",
  groupFooter: "{n} new members.",
  waveFooter: "We're {count} now.",
  testFooter: "A test from the welcome setup.",
  saidHi: "👋 {names} said hi.",
  others: "{n} others",
  pingLine: "{role}, come say hi!",
  guideTitle: "**Start here**",
  discordPages: {
    customize: "<id:customize> Pick channels and roles in Discord's menu.",
    browse: "<id:browse> See every channel in Discord's list.",
    guide: "<id:guide> Read the Server Guide.",
  } as Record<string, string>,
  startTitle: "👋 Start here",
  startFooter: "New here? Press Rules first.",
  // Buttons
  sayHi: "Say hi",
  pickRoles: "Pick your roles",
  rules: "Rules",
  agree: "I agree",
  chooseRoles: "Choose roles",
  back: "Back",
  next: "Next",
  done: "Done",
  // Say hi
  hiDone: "You said hi to {name}. 👋",
  hiDoneGroup: "You said hi to everyone here. 👋",
  hiAgain: "You already said hi to {name}.",
  hiAgainGroup: "You already said hi to everyone here.",
  hiOwn: "This is your welcome! Say hello in the chat when you're ready.",
  hiOld: "This welcome is too old to say hi to now.",
  // Rules and I agree
  rulesTitle: "📜 Rules of {server}",
  noRules: "There are no rules here yet.",
  agreeGives: "Press I agree to get {role}.",
  agreeRead: "Press I agree once you've read them.",
  agreeVerify: "You agree to these when you verify.",
  agreed: "Thanks for agreeing! 🎉",
  agreedRole: "Thanks for agreeing! 🎉 You now have {role}.",
  agreedNext: "Next, pick your roles.",
  agreedAgain: "You've already agreed. Thanks!",
  agreedRefused: "Thanks for agreeing! I couldn't give you {role}, though. I've let the staff know.",
  agreedQueued: "Thanks for agreeing! 🎉 Your role is on its way.",
  // Role menus: the rule line under each, by how many may be picked; then what a press says.
  ruleAny: "Pick as many as you like. Press one again to take it off.",
  ruleOne: "Pick one. Picking another swaps it.",
  ruleForever: "Pick one. It stays, so choose carefully.",
  ruleUpTo: "Pick up to {n}. Press one again to take it off.",
  ruleOnlyFor: " Only for members with {role}.",
  step: "Step {i} of {n}",
  added: "Added {role}.",
  tookOff: "Took off {role}.",
  swapped: "Swapped {old} for {role}.",
  overLimit: "You can have up to {n} from this menu. Take one off first.",
  forGood: "You picked {role}, and it stays. Ask the staff if you need to change it.",
  onlyFor: "This menu is for members with {role}.",
  agreeFirst: "Agree to the rules first.",
  cantGive: "I couldn't give you {role}. My role needs to be above it in the server's settings. I've let the staff know.",
  cantTake: "I couldn't take off {role}. My role needs to be above it in the server's settings. I've let the staff know.",
  roleGone: "That role doesn't exist any more. I've let the staff know.",
  notInMenu: "That role isn't in this menu any more.",
  busy: "Lots of people are changing roles right now. Try again in a minute.",
  tooFast: "Slow down a little. Try again in a few seconds.",
  menuGone: "This menu isn't in use any more. Ask the staff for a new one.",
  allSet: "You're all set. 🎉 Press Pick your roles any time to change them.",
  noMenus: "There are no role menus here yet.",
  staffOnly: "Only the staff can do that.",
  /** What staff read when a post of the bot's waits for Discord (never Discord's own "rate limited…"). */
  askedToWait: "Discord asked me to wait. Try again in a minute.",
  inServer: "This works in a server.",
} as const;

/** "Start from common rules" (RULE_MAX characters each at most). */
export const COMMON_RULES: readonly string[] = [
  "Be kind. No insults, hate or harassment.",
  "Keep it safe for work. No NSFW pictures, links or names.",
  "No spam. No ads or invites to other servers unless the staff say yes.",
  "Use the right channel, and keep chats on topic.",
  "Don't share anyone's personal information.",
  "Follow Discord's Terms of Service and Community Guidelines.",
  "Listen to the staff. If you disagree, talk to them privately.",
];

/** A channel's note on the cards, filled in from its name when staff pick it (they change it with Channel notes). */
export const GUIDE_NOTES: ReadonlyArray<readonly [RegExp, string]> = [
  [/rule/, "Read these first."],
  [/role/, "Pick your roles."],
  [/announce|news/, "News from the team."],
  [/intro/, "Tell us about yourself."],
  [/help|support/, "Ask for help here."],
  [/event/, "What's coming up."],
  [/general|chat|lounge/, "Say hi and chat."],
];

/** A join role, agreeing role or menu role whose name has one of these gets a warning (it sounds like staff). */
export const STAFF_WORDS = /\b(admin|mod|moderator|staff|owner|manager|helper|support|dev)s?\b/i;
/** A role with any of these can't go in a menu or be given on joining or agreeing: anyone would get staff powers. */
export const POWERS: readonly string[] = ["administrator", "manageServer", "manageRoles", "manageChannels", "manageMessages", "kick", "ban", "timeout", "mentionEveryone", "manageNicknames", "manageThreads"];

/** A preset's role: found by name (any case), else made with its color (no permissions). */
export type PresetRole = { name: string; emoji?: string; color?: number };
export type MenuMode = "any" | "one" | "forever" | "upto";
export interface Preset {
  id: string;
  /** In the "New menu from…" select. */
  label: string;
  title: string;
  text: string;
  mode: MenuMode;
  /** "upto"'s number. */
  max?: number;
  roles: readonly PresetRole[];
  /** Made roles may be pinged by anyone (false keeps members from spamming them). */
  mentionable?: boolean;
  /** A line for the staff after it is made. */
  note?: string;
}

/** "New menu from…": camel-builder adds or changes these for what the owner asked. "empty" is a menu with no roles. */
export const PRESETS: readonly Preset[] = [
  { id: "empty", label: "Empty", title: "🎭 Pick your roles", text: "Pick the roles you want.", mode: "any", roles: [] },
  {
    id: "pings", label: "🔔 Pings", title: "🔔 Pick your pings", text: "Choose what you want to hear about.", mode: "any", mentionable: false,
    note: "Members can't ping these roles, so nobody can spam them. For a bot to ping them (for giveaways or events, say), it needs the Mention @everyone permission.",
    roles: [{ name: "Announcements", emoji: "📢" }, { name: "Events", emoji: "🎉" }, { name: "Giveaways", emoji: "🎁" }],
  },
  {
    id: "colors", label: "🎨 Colors", title: "🎨 Pick a color", text: "Your name's color in the chat.", mode: "one",
    roles: [
      { name: "Red", emoji: "🔴", color: 0xed4245 }, { name: "Orange", emoji: "🟠", color: 0xe67e22 }, { name: "Yellow", emoji: "🟡", color: 0xfee75c },
      { name: "Green", emoji: "🟢", color: 0x57f287 }, { name: "Blue", emoji: "🔵", color: 0x3498db }, { name: "Purple", emoji: "🟣", color: 0x9b59b6 },
      { name: "Pink", emoji: "🩷", color: 0xeb459e },
    ],
  },
  {
    id: "pronouns", label: "💬 Pronouns", title: "💬 Your pronouns", text: "So people know how to refer to you.", mode: "upto", max: 2,
    roles: [{ name: "He/him" }, { name: "She/her" }, { name: "They/them" }, { name: "Any pronouns" }, { name: "Ask me" }],
  },
  {
    id: "region", label: "🌍 Where you are", title: "🌍 Where are you?", text: "Find people near you.", mode: "one",
    roles: [{ name: "North America" }, { name: "South America" }, { name: "Europe" }, { name: "Africa" }, { name: "Asia" }, { name: "Oceania" }],
  },
];
