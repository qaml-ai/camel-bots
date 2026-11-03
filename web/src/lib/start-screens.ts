/**
 * Start screens: the create flow's first step, "What should your bot do?", made for the page a link came from.
 * camelai.com has a page per bot job (camelai.com/discord/voice-bot, say), and its buttons open `/new?for=<slug>`.
 * A slug in TEMPLATE_STARTS opens a template start instead when the setting gives the person the template arm.
 *
 * To add one, add one entry to START_SCREENS under its slug (lowercase letters, digits and dashes). It sets only what
 * it changes; the rest is DEFAULT_START_SCREEN's. The fields:
 * - `title`: the heading, in place of "What should your bot do?". It also names the box for screen readers.
 * - `subtitle`: the line under it.
 * - `prefill`: what the box starts with, the cursor at its end. Nothing is sent until Continue.
 * - `placeholder`: the grey example in the empty box.
 * - `ideasLabel`, `ideas`: the line over the ideas, and the ideas. One click on an idea puts its `prompt` in the box,
 *   in place of what's there. An empty list shows no ideas (and no line).
 * - `addOnsLabel`, `addOns`, `addOnGroups`: the line over the add-ons ("Add a line:"), and the add-ons, in one row
 *   or in groups with a label each (both may be given: the row comes first). An add-on is on (a check) while its
 *   `sentence` is a line of the box as written; a click on one that's off adds the sentence to the end of the box, on
 *   a line of its own, and a click on one that's on takes that line out.
 * - An add-on's `id` is a stable slug: `/new?for=<slug>&add=<id>,<id>` starts with those add-ons on. Unknown ids are
 *   ignored, and nothing else from the address is ever shown as text.
 * - `kind`: the kind of bot the next steps' previews show, and its suggested name and picture are for, while the words
 *   are still the screen's own (screenKind). Without it the kind is guessed from the words, as on the default screen;
 *   give it when that guess goes wrong ("a form with four questions" reads as trivia).
 *
 * The words: plain, short and upbeat. Say what the bot does; never claim what it can't, and stay silent about limits
 * (a "not" only to reassure, as in "we don't keep your audio": add such a line to the test's REASSURING list).
 *
 * A missing or unknown slug is the default screen, as it always was. The slug goes with the create flow's steps (POST
 * /api/me/create-flow), so bots can be counted by the page they came from. What may be promised is what bots really
 * do (docs/bot-authoring.md); start-screens.test.ts checks every entry against START_SCREEN_LIMITS and the rules there.
 * Pure, so it's tested without a browser.
 */
import { startAddOnIds, startScreenSlug } from "@shared/create-flow-steps";
import { kindOf, type BotKind } from "./create-flow";
import { MAX_ASK } from "./kickoff";

/** An idea: one click puts its prompt in the box. `newUntil`: marked New until then. */
export interface Idea {
  emoji: string;
  label: string;
  prompt: string;
  newUntil?: number;
}

/** An add-on: on while its sentence is a line of the box; a click adds the sentence, or takes it out. */
export interface AddOn {
  id: string;
  emoji?: string;
  label: string;
  sentence: string;
}

/** Add-ons under a label of their own ("Rules", say). */
export interface AddOnGroup {
  label: string;
  addOns: AddOn[];
}

/** A start screen as written in START_SCREENS: what it leaves out is the default's. */
export interface StartScreenEntry {
  title?: string;
  subtitle?: string;
  prefill?: string;
  placeholder?: string;
  ideasLabel?: string;
  ideas?: Idea[];
  addOnsLabel?: string;
  addOns?: AddOn[];
  addOnGroups?: AddOnGroup[];
  kind?: BotKind;
}

/** A start screen with everything filled in. `slug`: the one it was opened with, null for the default. */
export interface StartScreen {
  slug: string | null;
  title: string;
  subtitle: string;
  prefill: string;
  placeholder: string;
  ideasLabel: string;
  ideas: readonly Idea[];
  addOnsLabel: string;
  /** The add-ons in their rows: a row without a label (`addOns`), then each group. */
  addOnGroups: ReadonlyArray<{ label: string | null; addOns: readonly AddOn[] }>;
  /** Its own kind of bot, or null to guess it from the words. */
  kind: BotKind | null;
}

/** The longest each piece of text may be (start-screens.test.ts holds every entry to them). */
export const START_SCREEN_LIMITS = { slug: 32, id: 32, title: 60, subtitle: 140, label: 30, placeholder: 120, prompt: 300, sentence: 200, prefill: 600 } as const;

/**
 * Voice chat bot's "New" badge shows until this moment, then goes by itself: about four weeks after voice bots
 * launched.
 */
export const VOICE_NEW_UNTIL = Date.parse("2026-11-17T00:00:00Z");

/**
 * The default screen, which every other one starts from. Its ideas are in the order people ask for them: of 1,662 first
 * messages to camel-builder (2026-11-01, ops: `scripts/ops.ts prompts`), AI chat buddy 147, Welcome people 97, Support
 * tickets 85, Verify and roles 76, Moderation 71, Voice chat bot 66, then the rest (Game buddy 18, Voice helper 16,
 * Trivia 11, Dice 10, Fun facts 6). The voice chat bot was first while it was new; demand puts it sixth.
 */
export const DEFAULT_START_SCREEN: Required<Omit<StartScreenEntry, "kind">> = {
  title: "What should your bot do?",
  subtitle: "Describe it in your own words. You can change anything later.",
  prefill: "",
  placeholder: "Roll dice for our D&D group, with a button to roll again",
  ideasLabel: "Or start from an idea:",
  ideas: [
    { emoji: "💬", label: "AI chat buddy", prompt: "A friendly AI character people can chat with when they mention it, that remembers the conversation" },
    { emoji: "👋", label: "Welcome people", prompt: "Welcome new members with a friendly message and show them the rules" },
    { emoji: "🎫", label: "Support tickets", prompt: "Let members open a support ticket with a button, so staff can claim, answer and close it" },
    { emoji: "✅", label: "Verify and roles", prompt: "Post a verify button that gives new members a role, and let people pick their own roles" },
    { emoji: "🛡️", label: "Moderation", prompt: "Give moderators /warn, /kick and /ban commands, and keep a list of each member's warnings" },
    { emoji: "🎙️", label: "Voice chat bot", prompt: "A voice chat bot that joins our voice channel and answers out loud when someone says its name", newUntil: VOICE_NEW_UNTIL },
    { emoji: "🎲", label: "Dice roller", prompt: "Roll dice for our D&D group, with a button to roll again" },
    { emoji: "🧠", label: "Trivia night", prompt: "Post a trivia question when asked, with answer buttons, and keep score" },
    { emoji: "💡", label: "Fun facts", prompt: "Share a fun fact when asked, and one every morning" },
  ],
  addOnsLabel: "Add a line:",
  addOns: [],
  addOnGroups: [],
};

/** Halloween's start: its prefill, and its first idea, which brings the box back to it. */
const TRICK_OR_TREAT = "Make a Halloween bot. /trick-or-treat works once an hour and gives random candy, or sometimes a trick, like a spooky nickname for an hour. Keep everyone's candy, and /candy shows who has the most.";
/** Verification's one-button gate: its prefill, and its first way in, which brings the box back to it. */
const ONE_BUTTON_GATE = "Post our rules in #rules with a green Verify button. When someone presses it, give them the Verified role and tell them privately that they're in.";

/**
 * The start screens by slug (`/new?for=<slug>`), one per camelai.com page. Only what bots really do: no role,
 * @everyone or @here pings (bots' messages never ping them), nothing that moves, mutes or disconnects people in a voice
 * call, no music or set spoken lines, and nothing that needs an API key the bot would have to keep.
 */
export const START_SCREENS: Record<string, StartScreenEntry> = {
  // camelai.com/discord/voice-bot
  voice: {
    title: "What should your voice bot do?",
    subtitle: "It joins your voice channel and talks with you as any character you like. Describe it, or pick an idea and make it yours.",
    placeholder: "A voice bot that joins our game nights and answers questions out loud",
    ideas: [
      { emoji: "🎙️", label: "Voice helper", prompt: "A friendly helper that hangs out in our voice channel and answers our questions out loud" },
      { emoji: "🎮", label: "Game buddy", prompt: "A funny game buddy in our voice chat that answers game questions while we play" },
      { emoji: "📝", label: "Call recap", prompt: "Listen in our voice call and post a short recap with the action items when someone uses /recap" },
      { emoji: "🧠", label: "Trivia host", prompt: "Host a trivia game out loud in our voice channel and keep everyone's score" },
      { emoji: "🐉", label: "Dungeon Master", prompt: "Run our D&D game out loud as a Dungeon Master in our voice channel" },
      { emoji: "🏴‍☠️", label: "Pirate captain", prompt: "A grumpy pirate captain who talks with us in our voice channel and stays in character" },
    ],
    addOns: [
      { id: "character-voice", label: "Speak in a fun voice", sentence: "Speak in a fun character voice, like a cheerful cartoon cat." },
      { id: "auto-join", label: "Join and leave by itself", sentence: "Join by itself when someone enters our voice channel, and leave when everyone's gone." },
      { id: "name-only", label: "Only answer to its name", sentence: "Only answer when someone says its name." },
      { id: "web", label: "Search the web", sentence: "Look things up on the web when someone asks about news, weather or game scores." },
    ],
  },
  // camelai.com/discord/moderation-bot
  moderation: {
    title: "What should your moderation bot do?",
    subtitle: "Here's a start. Change anything you like, or add more below.",
    prefill: "Give moderators /warn, /timeout, /kick and /ban commands, and keep a list of each member's warnings.",
    placeholder: "Give moderators /warn, /kick and /ban commands",
    ideas: [],
    addOnGroups: [
      {
        label: "Rules",
        addOns: [
          { id: "warnings", label: "Time out at 3 warnings", sentence: "Time members out for an hour at their third warning." },
          { id: "blocked-words", label: "Block words", sentence: "Let moderators keep a list of blocked words with /blockword, delete messages that use them, and tell the sender privately why." },
          { id: "mass-deletes", label: "Stop mass channel deletes", sentence: "If anyone deletes more than 3 channels or roles in a minute, take their roles away and post an alert in a #mod-log channel." },
        ],
      },
      {
        label: "Logs and commands",
        addOns: [
          { id: "embeds", label: "Log mod actions", sentence: "Post each warning, timeout, kick and ban in a #mod-log channel as a red embed with the member's picture." },
          { id: "edit-log", label: "Log edits and deletes", sentence: "Log edited and deleted messages in a #mod-log channel, showing what they said before." },
          { id: "purge", label: "Bulk-delete messages", sentence: "Give moderators a /purge command that deletes as many recent messages as they choose, up to 100." },
        ],
      },
    ],
  },
  // camelai.com/discord/roblox-bot
  roblox: {
    title: "What should your Roblox Discord bot do?",
    subtitle: "It runs your server's sessions, shifts and staff right from Discord. Describe it in your own words.",
    placeholder: "Post an SSU vote for our police roleplay server",
    ideas: [
      { emoji: "🚓", label: "SSU votes", prompt: "Post an SSU vote for our police and fire roleplay server. When 5 people vote, announce the SSU and mention everyone who voted" },
      { emoji: "⏱️", label: "Shift logs", prompt: "Let officers and firefighters clock in and out of shifts, and post a weekly leaderboard of hours" },
      { emoji: "📋", label: "Applications", prompt: "Take police and fire department applications in a form, with Accept and Deny buttons that give the role" },
      { emoji: "⚠️", label: "Infraction logs", prompt: "Let staff give members strikes with a reason, log each one in #infractions, and show anyone's record with /strikes" },
      { emoji: "📢", label: "Server updates", prompt: "Let staff type update notes into a form, and post them in #updates as a nice announcement" },
      { emoji: "🏆", label: "Tournaments", prompt: "Run tournaments with sign-ups and brackets, and post each round's results" },
    ],
  },
  // camelai.com/discord/logging-bot. The add-on ids are the page's tape ids (its cassettes are tape-<id>). A bot gets
  // edits and deletes in its channels and keeps its own copy of each message to show the before and after; roles,
  // channels, bans, kicks and timeouts come from the audit log, and which invite a member used from the server's invites.
  logging: {
    title: "What should your logging bot do?",
    kind: "hello", // "which invite they used" reads as a welcome bot
    subtitle: "Here's a start. Change anything you like, or add more below.",
    prefill: "Keep a copy of each message. Post edits with the before and after, and deleted messages with what they said, in a #message-log channel.",
    placeholder: "Log edits and deleted messages in #message-log",
    ideas: [],
    addOnGroups: [
      {
        label: "Members",
        addOns: [
          { id: "members", label: "Joins and leaves", sentence: "Post a card in #member-log when someone joins or leaves, with their picture and how old their account is." },
          { id: "invites", label: "Which invite they used", sentence: "Say which invite each new member used and who made it." },
          { id: "nicknames", label: "Nickname changes", sentence: "Log nickname changes in #member-log." },
        ],
      },
      {
        label: "Server",
        addOns: [
          { id: "roles", label: "Roles given and taken", sentence: "Read the audit log and post in #server-log when someone gives or takes a role, saying who did it." },
          { id: "server", label: "Channel changes", sentence: "Post channel, permission, thread, emoji and webhook changes in #server-log, with who did it and the before and after." },
          { id: "staff", label: "Bans, kicks and timeouts", sentence: "Post every ban, unban, kick and timeout in #staff-log, with who did it and the reason they gave." },
          { id: "voice", label: "Voice joins and moves", sentence: "Post in #voice-log when people join or leave a voice channel, or hop to another one." },
        ],
      },
      {
        label: "Read it back",
        addOns: [
          { id: "history", label: "/history for staff", sentence: "Give staff a /history command that shows anyone's joins, edits and role changes in a private reply." },
          { id: "recap", label: "Morning recap", sentence: "Post a short recap of yesterday in #server-log every morning at 9." },
          { id: "export", label: "/export a day's log", sentence: "Give staff an /export command that sends a day's log as a spreadsheet file." },
        ],
      },
    ],
  },
  // camelai.com/discord/event-bot. The post is a panel with Going and Maybe buttons whose counts and names update in
  // place; the reminder is a one-time alarm that mentions each person going (users only); the poster is
  // images.generate; the weekly post is a schedule (docs/bot-authoring.md).
  event: {
    title: "What should your event bot do?",
    subtitle: "Here's a start. Change anything you like, or add more below.",
    prefill: "Let organizers post an event with a title, a start time and a place. Members answer with Going and Maybe buttons that show live counts and names, and everyone going gets a reminder that mentions them an hour before it starts.",
    placeholder: "Post our game nights with Going and Maybe buttons and a reminder",
    ideas: [],
    addOns: [
      { id: "waitlist", label: "Spots and a waitlist", sentence: "Cap each event at a number of spots. When Going is full, new sign-ups wait in line in order, and when a spot opens, the first in line moves up and gets a mention." },
      { id: "form", label: "Sign-up form", sentence: "Add a Sign up button that opens a short form for a name and a role to play." },
      { id: "role-thread", label: "Event role and thread", sentence: "Give everyone going an event role, and open a thread under the post for plans." },
      { id: "poster", label: "AI poster", sentence: "Make a poster for each event with AI from its title, and put it on the post." },
      { id: "weekly", label: "Every week", sentence: "Let organizers repeat an event every week, posted by itself with fresh buttons." },
    ],
  },
  // camelai.com/discord/welcome-bot
  welcome: {
    title: "What should your welcome bot do?",
    subtitle: "Here's a start. Change anything you like, or add more below.",
    prefill: "When someone joins, welcome them by name in #welcome with a warm line written by AI and a welcome card made from their avatar. Add a Rules button that shows our rules just to them, and a menu to pick their roles.",
    placeholder: "Welcome new members in #welcome by name, with a card made from their avatar",
    ideas: [],
    addOnGroups: [
      {
        label: "At the door",
        addOns: [
          { id: "invites", label: "Say who invited them", sentence: "Say who invited them in the welcome." },
          { id: "newcomer-role", label: "Newcomer role", sentence: "Give new members the Newcomer role, and swap it for Member after a week." },
          { id: "rules-dm", label: "DM the rules", sentence: "Send each newcomer our rules in a DM." },
        ],
      },
      {
        label: "Around the server",
        addOns: [
          { id: "new-accounts", label: "Flag new accounts", sentence: "Tell staff in #staff when an account younger than 7 days joins." },
          { id: "milestones", label: "Every 100th member", sentence: "Celebrate every 100th member in #general." },
          { id: "goodbye", label: "Say goodbye", sentence: "Post a kind goodbye in #welcome when someone leaves." },
        ],
      },
    ],
  },
  // camelai.com/discord/birthday-bot. The add-on ids are the page's idea ids (its cards link with a prompt today, not
  // `add`). The bot mentions users only; its role, card and DM are addRole/createRole, images.generate and dm
  // (docs/bot-authoring.md).
  birthday: {
    title: "What should your birthday bot do?",
    subtitle: "Here's a start. Change anything you like, or add more below.",
    prefill: "Let members save their birthday and time zone with /birthday set. At 9 am their time, wish them happy birthday in #birthdays and mention them by name.",
    placeholder: "Wish members happy birthday in #birthdays on their day",
    ideas: [],
    addOns: [
      { id: "role", emoji: "🎀", label: "Birthday role", sentence: "Give them a pink Birthday role at the top of the member list for the day, and take it off the next morning." },
      { id: "card", emoji: "🎨", label: "Card from their avatar", sentence: "Make each person a birthday card picture with AI from their avatar, and post it with the wish." },
      { id: "dm", emoji: "💌", label: "Birthday DM", sentence: "Also send them a friendly birthday DM." },
      { id: "month", emoji: "📅", label: "This month's list", sentence: "Add /birthday month to show everyone's birthday this month." },
      { id: "countdown", emoji: "⏳", label: "Countdown", sentence: "Add /birthday countdown, which shows anyone how many days are left until their own birthday." },
    ],
  },
  // camelai.com/discord/giveaway-bot. The add-on ids are the page's rule tickets' ids (rule-<id>). Winners are
  // mentioned one by one; entry rules read the member's roles and join date, and the draw is a one-time alarm
  // (docs/bot-authoring.md).
  giveaway: {
    title: "What should your giveaway bot do?",
    subtitle: "Here's a start. Change anything you like, or add rules below.",
    prefill: "Give organizers a /giveaway command with the prize, how long it runs and how many winners. Post it with an Enter button that shows the number of entries, draw at random when time is up, and mention the winners by name.",
    placeholder: "Post a giveaway with an Enter button and draw a winner on time",
    ideas: [],
    addOnGroups: [
      {
        label: "Who can enter",
        addOns: [
          { id: "role", label: "A role to enter", sentence: "Only members with the Level 5 role can enter. Tell anyone else privately which role they need." },
          { id: "age", label: "Here for a week", sentence: "Members can enter once they've been in the server for a week." },
          { id: "boost", label: "Boosters get 2 entries", sentence: "Members with our Server Booster role get two entries, and each person is told privately how many they have." },
          { id: "once", label: "Leave button", sentence: "Add a Leave button that takes the entry back any time before the end." },
        ],
      },
      {
        label: "After the draw",
        addOns: [
          { id: "claim", label: "Claim button", sentence: "Give the winner a Claim prize button, and log each claim in #staff-log." },
          { id: "reroll", label: "Reroll", sentence: "Give organizers a /reroll command that draws a new winner from people who haven't won." },
          { id: "dm", label: "DM the winner", sentence: "Send each winner a DM with the prize and how to claim it." },
        ],
      },
    ],
  },
  // camelai.com/discord/reaction-roles. The six colors are Discord's own role swatches, as on the page. Roles are
  // made with a name and color (createRole), given and taken with addRole/removeRole, one color at a time by reading
  // the member's roles; reactions are `react` and the reaction handler, the menu a Select with `max`, private channels
  // createChannel with `roles`, and joins `members: true` (docs/bot-authoring.md).
  "reaction-roles": {
    title: "What should your role bot do?",
    kind: "hello", // "new member" reads as a welcome bot
    subtitle: "Here's a start. Change anything you like, or add more below.",
    prefill: "Give staff a /roles command that posts a panel with a button for each color role: Ruby, Amber, Lemon, Mint, Ocean and Grape. Make those roles for me in their colors. Members wear one color at a time, and tapping theirs again takes it off. Tell them privately what changed.",
    placeholder: "Post a panel where members tap a button to get a color role",
    ideas: [],
    addOnGroups: [
      {
        label: "More ways to pick",
        addOns: [
          { id: "reactions", label: "Emoji reactions", sentence: "Also post an interests message for 🎮 Games, 🎨 Art, 📅 Events and 🎵 Music, add those reactions yourself, and give or take the role when someone reacts or un-reacts." },
          { id: "menu", label: "A dropdown menu", sentence: "Add a menu of interests where members pick as many as they like, and set their roles to match." },
          { id: "channels", label: "Roles open channels", sentence: "Make a private channel for each interest that only people with that role can see." },
        ],
      },
      {
        label: "New members",
        addOns: [
          { id: "auto-role", label: "Role on join", sentence: "Give every new member the Newcomer role the moment they join." },
          { id: "swap", label: "Swap for Member", sentence: "When a member picks their first color, swap Newcomer for Member." },
        ],
      },
    ],
  },
  // camelai.com/discord/ticket-bot. Filled in with the page's own ticket bot, and the page's six kinds of ticket as
  // ideas (a button each, its own form and its own role's private channel: createChannel, modals; docs/bot-authoring.md).
  ticket: {
    title: "What should your ticket bot do?",
    kind: "hello", // its Question idea reads as trivia
    subtitle: "Here's a start. Change anything you like, or pick a kind of ticket below.",
    prefill: "Let members open a support ticket with a button. Ask for the topic and details in a form, then open a private channel for them and our Staff role, with Claim and Close buttons. Have AI answer first from our FAQ, and post a summary in #ticket-logs when a ticket closes.",
    placeholder: "Let members open a support ticket with a button",
    ideasLabel: "Or pick a kind of ticket:",
    ideas: [
      { emoji: "❓", label: "Question", prompt: "Make a support ticket bot with an Ask a question button. Its form asks for a topic and details. Open a private channel for the member and our Helpers role, and have AI answer first from our FAQ." },
      { emoji: "🚩", label: "Report a member", prompt: "Make a report ticket bot. A Report a member button opens a form that asks who it's about with a member picker, what happened, and for a screenshot. Open a private channel for the reporter and our Moderators role, with Claim and Close buttons." },
      { emoji: "👀", label: "Appeal a warning", prompt: "Make an appeals ticket bot. An Appeal a warning button opens a form that asks which warning and why we should remove it. Open a private channel for the member and our Moderators role, with Claim and Close buttons." },
      { emoji: "🤝", label: "Partnership", prompt: "Make a partnership ticket bot. A Partner with us button opens a form that asks for their server name, an invite link and why they want to team up. Open a private channel for them and our Partner team role." },
      { emoji: "📦", label: "Order help", prompt: "Make an order help ticket bot for our shop. A Get order help button opens a form that asks for the order number and what went wrong. Open a private channel for the buyer and our Shop staff role, and keep each ticket's status until it's solved." },
      { emoji: "🐞", label: "Bug report", prompt: "Make a bug report ticket bot for our game. A Report a bug button opens a form that asks what happened, the steps to see it, and for a screenshot or clip. Open a private channel for the player and our Developers role, with Claim and Close buttons." },
    ],
  },
  // camelai.com/discord/translator-bot. The placeholder is the page's glossed flag sentence; the ideas are its
  // flag reactions, linked channels, /translate and voice messages (reactions, ctx.ai, voice attachments with
  // ctx.transcribe, ephemeral command replies: docs/bot-authoring.md).
  translator: {
    title: "What should your translator bot do?",
    subtitle: "It answers in whatever language your members speak. Describe it, or pick an idea and make it yours.",
    placeholder: "When someone reacts with a flag, reply to the message in that flag's language.",
    ideas: [
      { emoji: "🇬🇧", label: "Flag reactions", prompt: "When someone reacts with a flag, reply to the message in that flag's language." },
      { emoji: "🔗", label: "Linked channels", prompt: "Link #general and #한국어. When someone posts in one, post it in the other with their name, in English in #general and Korean in #한국어." },
      { emoji: "🌐", label: "/translate", prompt: "Add a /translate command. People type some text and pick a language, and only they see the translation." },
      { emoji: "🎙️", label: "Voice messages", prompt: "When someone sends a voice message, reply with what they said, translated into English." },
    ],
  },
  // camelai.com/discord/trivia-bot. The add-on ids are the page's round ids and its own-list tile. Questions by ctx.ai
  // with json, the answers as buttons edited at the reveal, scores in ctx.sql, schedules and addRole
  // (docs/bot-authoring.md).
  trivia: {
    title: "What should your trivia bot do?",
    subtitle: "Here's a start. Change the topic, the timer or the points, or add more below.",
    prefill: "Make a trivia bot. /trivia asks a new AI-written question on the topic you pick, with four answer buttons and a 10-second countdown. When time is up, show the answer, give 100 points to the fastest right answer and 50 to everyone else who got it, and keep a /leaderboard.",
    placeholder: "A trivia bot for our anime server's quiz nights",
    ideas: [],
    addOns: [
      { id: "typed", emoji: "⌨️", label: "Typed answers", sentence: "Add a round where people type their answers in the chat. The first right answer wins, and small typos still count." },
      { id: "picture", emoji: "🖼️", label: "Picture round", sentence: "Add a picture round: make a picture with AI for each question and ask what it shows." },
      { id: "daily", emoji: "☀️", label: "Question of the day", sentence: "Post a question of the day every morning at 9 with answer buttons, and keep each member's daily streak." },
      { id: "champion", emoji: "👑", label: "Weekly champion", sentence: "Every Sunday evening, post the week's top players, give the winner the Trivia Champ role, and take it from last week's champion." },
      { id: "own-list", emoji: "📝", label: "Members send questions", sentence: "Add a Send a question button that opens a form, and let staff approve each question before it joins the list." },
    ],
  },
  // camelai.com/discord/leveling-bot. The prefill is the page's tuner at its default rules, and the add-on ids are its
  // badges' ids (perk-<id>). XP, levels and cooldown times in the bot's database, roles by addRole, the weekend by two
  // schedules and a stored flag, the picture by images.generate with the avatar (docs/bot-authoring.md).
  leveling: {
    title: "What should your leveling bot do?",
    subtitle: "Here's a start. Change the XP, the cooldown or the roles, or add more below.",
    prefill: "Build a leveling bot for my server. Each message earns 15 to 25 XP, picked at random, then that member waits one minute before their next XP. Each level takes 100 XP more than the one before. Post level-ups right in the chat. Give the Regular role at level 5, the Trailblazer role at level 10 and the Summiteer role at level 20. Add /rank for anyone's level and place, and /leaderboard for the top 10. Save only each member's XP, level and last XP time.",
    placeholder: "Members earn XP as they chat and unlock roles as they level up",
    ideas: [],
    addOns: [
      { id: "voice", emoji: "🎙️", label: "Voice XP", sentence: "Members also earn 10 XP for every minute they spend in voice channels." },
      { id: "boost", emoji: "💎", label: "Booster bonus", sentence: "Members with our Server Booster role earn double XP." },
      { id: "weekends", emoji: "⚡", label: "Double XP weekends", sentence: "From Friday 6 pm to Sunday midnight, every message earns double XP, announced in the chat when it starts." },
      { id: "dm", emoji: "💌", label: "Level-up DMs", sentence: "When someone levels up, send them a short, friendly DM with their new level and what's next." },
      { id: "art", emoji: "🎨", label: "Milestone art", sentence: "At levels 10, 25 and 50, make a celebration picture from the member's avatar with AI and post it with their level-up." },
      { id: "staff", emoji: "🛠️", label: "Staff tools", sentence: "Add staff-only commands to give XP, set anyone's starting XP or level (to bring levels over from another bot), and reset someone, for members with Manage Server." },
    ],
  },
  // camelai.com/discord/application-bot. The prefill is the page's work order, and the ideas are its six position forms
  // (a form opened by /apply or a button, a staff post with Approve and Deny, then the role and a welcome DM: modals,
  // buttons, addRole and dm; docs/bot-authoring.md).
  application: {
    title: "What should your application bot do?",
    kind: "hello", // "a form with four questions" reads as trivia
    subtitle: "Here's a start. Change the questions and roles, or start from a form below.",
    prefill: "Make a staff application bot. /apply opens a form with four questions. Post each application in #applications with the answers and their picture, plus Approve and Deny buttons only staff can use. Approve gives the Moderator role and sends a friendly welcome DM. Deny asks for a reason and DMs it to them.",
    placeholder: "Take staff applications with a form, and let staff approve each one with a button",
    ideasLabel: "Or start from a form:",
    ideas: [
      { emoji: "🛡️", label: "Moderator", prompt: "/apply opens a Moderator form that asks for their time zone, why they want to help, hours a week (1-3, 4-8 or 9+) and what they'd do about someone spamming. Post each application in #applications with Approve and Deny buttons. Approve gives the Moderator role and sends a welcome DM." },
      { emoji: "🎉", label: "Event host", prompt: "Take event host applications with a form: their event idea, what kind of event (game night, movie night, trivia or art jam), which days work, and whether they've hosted before. Post them in #applications with Approve and Deny buttons, and give the Event Team role on approval." },
      { emoji: "🎨", label: "Artist", prompt: "Make an artist application form with their art style, a portfolio image upload, whether they're open for commissions, and a link to more of their work. Show the portfolio image in the staff post, with Approve and Deny buttons. Approve gives the Artist role." },
      { emoji: "🤝", label: "Partnership", prompt: "Take partnership applications with a form: server name, invite link, what their server is about and why they want to partner. Post each one in #partner-requests with Approve and Deny buttons. On approval, give the Partner role and DM them our partner guidelines." },
      { emoji: "⛏️", label: "Minecraft whitelist", prompt: "Take whitelist applications for our Minecraft server. The form asks for their Minecraft username, how they found us, what they love to build, and a checkbox that they read the rules. Staff approve or deny in #applications. Approval gives the Whitelisted role and DMs them the server address." },
      { emoji: "🚓", label: "Roleplay department", prompt: "Take department applications for our roleplay server. The form asks for their Roblox username, which department (Police, Fire or EMS), why they picked it, and the callsign they'd like. Post them in #applications with Accept and Deny buttons, and give that department's role on approval." },
    ],
  },
  // camelai.com/discord/counting-bot. The prefill is the page's hero prompt, and the add-on ids are its six house-rule
  // levers. Reading each message in its channel, react and reply, the count and high score in the bot's database,
  // edits by the edits opt-in, the role by addRole and a schedule to take it back (docs/bot-authoring.md).
  counting: {
    title: "What should your counting bot do?",
    subtitle: "Here's a start. Change the channel or the rules, or add a house rule below.",
    prefill: "Make a counting bot for #counting. Each message must be the next number, starting at 1. React ✅ to right numbers. When someone posts the wrong number, react ❌, say who broke the count and at what number, and start over at 1. Keep the server's high score, and add a stats command with the high score, the current number and the top counters.",
    placeholder: "A counting game in #counting that keeps our high score",
    ideas: [],
    addOnsLabel: "Add a house rule:",
    addOns: [
      { id: "no-doubles", emoji: "🔁", label: "No double turns", sentence: "Nobody counts twice in a row. Two in a row breaks the count like a wrong number." },
      { id: "math", emoji: "➗", label: "Math counts", sentence: "Math counts too, so 6*7 or 84/2 works as 42." },
      { id: "saves", emoji: "🛟", label: "Saves", sentence: "Each member gets one save a week, so their first wrong number is forgiven and the count goes on." },
      { id: "edits", emoji: "✏️", label: "Catch edits", sentence: "If someone edits or deletes their number, post the real next number so the count stays clear." },
      { id: "milestones", emoji: "🎉", label: "Milestone parties", sentence: "At every hundred, post a big celebration with the new number." },
      { id: "ruiner-role", emoji: "🙈", label: "Ruiner role", sentence: "Whoever breaks the count gets the Ruined It role for a day." },
    ],
  },
  // camelai.com/discord/study-bot. The prefill is the page's hero prompt, and the add-on ids are its card-catalog drawers
  // (the pomodoro drawer is the prefill). Rounds and breaks by one-time alarms, Join buttons edited in place, user
  // mentions, voice time from voice events, quizzes by ctx.ai reading a photo, forms, roles by addRole, and the tutor as
  // an agent with web search (docs/bot-authoring.md).
  study: {
    title: "What should your study bot do?",
    kind: "hello", // a quiz, or "study questions", reads as trivia
    subtitle: "Here's a start. Change the rhythm or the streak, or add more below.",
    prefill: "Make a study bot for our server. Anyone can start a pomodoro round with a command. Each round is 25 minutes of focus with a Join button, then a 5-minute break that mentions everyone who joined, then the next round. After 4 rounds, call a 15-minute break and end the session. End it sooner if nobody joins a round. Keep each member's daily study streak.",
    placeholder: "Pomodoro rounds for our study server, with breaks and streaks",
    ideas: [],
    addOns: [
      { id: "quiz", emoji: "📝", label: "Quiz from notes", sentence: "When someone posts a photo of their notes or pastes them and asks for a quiz, write 5 practice questions with four answer buttons, and show the right answer once someone picks." },
      { id: "voice-hours", emoji: "🎧", label: "Voice hours", sentence: "Count how long each member spends in our study voice channels, and post everyone's hours for the week every Sunday at 9 pm." },
      { id: "goals", emoji: "🎯", label: "Daily goals", sentence: "Every morning at 8, ask what everyone is studying today with a Set my goal button, and check in at 9 pm with Done and Still going buttons." },
      { id: "exams", emoji: "📅", label: "Exam countdown", sentence: "Let members add an exam with its date, post the days left every morning, and remind the people who added it the day before." },
      { id: "tutor", emoji: "🧑‍🏫", label: "Study buddy", sentence: "Explain study questions and photos of problems step by step, ask them to try the next step, and search the web when it needs a fact." },
      { id: "flashcards", emoji: "🗂️", label: "Flashcard decks", sentence: "Let members make flashcard decks and review them one card at a time privately, with Show answer, Got it and Again buttons." },
      { id: "streak-roles", emoji: "🔥", label: "Streak roles", sentence: "Give the Bookworm role at a 7-day study streak, and take it back when the streak ends." },
    ],
  },
  // camelai.com/discord/fortnite-bot. The prefill is the page's hero prompt, and the add-on ids are its draft board's
  // picks (its first two, scrims and bracket, are the prefill, so they aren't add-ons). Sign-ups as a panel with a form
  // and a member picker, a bracket edited in place, results by form, a check-in alarm with user mentions, a voice
  // channel per squad (createChannel with members, deleted once empty), LFG with command options, and the item shop
  // from fortnite-api.com (no key) on a 00:00 UTC schedule, with wishlists in its database (docs/bot-authoring.md).
  fortnite: {
    title: "What should your Fortnite bot do?",
    subtitle: "Here's a start with scrim sign-ups, a bracket and results. Change anything, or add more below.",
    prefill: "Make a bot called hotdrop for our Fortnite server. A scrim command lets staff open sign-ups for 4 squads in #scrims. Captains tap Register a squad and fill in a form with the squad's name and 3 teammates, and the panel fills as they do. When it's full, draw a bracket at random and post it with a Report a result button. Captains report the winner and the score in a form. Post each result in #results, keep the bracket up to date through the final, then announce the champions and mention the winning squad's players.",
    placeholder: "Scrim sign-ups for our Fortnite server, with a bracket and results",
    ideas: [
      { emoji: "🎮", label: "LFG board", prompt: "An LFG bot for our Fortnite server. /lfg posts the mode and how many players someone needs, with a Join button. When the group is full, it makes a voice channel for them that goes away once everyone leaves." },
      { emoji: "🛍️", label: "Item shop and wishlists", prompt: "Post the Fortnite item shop from fortnite-api.com every day at 00:00 UTC, with each item's picture and price. Members save skins to a wishlist and get a mention when one is in the shop." },
      { emoji: "🏆", label: "Tournament bracket", prompt: "Run a Fortnite tournament for 8 squads. Captains register in a form, it draws a single-elimination bracket, each match gets a private thread, and captains report scores in a form until it crowns the winners." },
    ],
    addOns: [
      { id: "check-in", emoji: "✅", label: "Check-in and voice", sentence: "Post a check-in 15 minutes before the start with a button and mention every player, then open a voice channel for each squad that's all in." },
      { id: "lfg", emoji: "🎮", label: "LFG posts", sentence: "Add an lfg command that posts the mode and players needed with a Join button, and opens a voice channel for the group when it's full." },
      { id: "shop", emoji: "🛍️", label: "Daily item shop", sentence: "Every day at 00:00 UTC, post the Fortnite item shop from fortnite-api.com in #item-shop, with each item's picture and price." },
      { id: "wishlist", emoji: "⭐", label: "Wishlists", sentence: "Let members save skins to a wishlist, and mention them when one is in the day's shop." },
    ],
  },
  // camelai.com/discord/starboard-bot. The prefill is the page's hero prompt, and the add-on ids are its sticker
  // sheet's six stickers. Reaction add and remove events (with the emoji, and the author on an add), the bot's own tally
  // in its database, the post as an embed with a link button, edited as stars come in and deleted below the line, a
  // weekly schedule, and a command answering from the database (docs/bot-authoring.md).
  starboard: {
    title: "What should your starboard bot do?",
    subtitle: "Here's a start. Change the line or the channel, or add a rule below.",
    prefill: "Make a starboard. When a message gets 5 ⭐ reactions, post it in #starboard with the author's name and picture, any image, the star count and a Jump to message button. Update the count as more stars come in.",
    placeholder: "A #starboard for our best messages, with a link back to each one",
    ideas: [
      { emoji: "✨", label: "Our own emoji board", prompt: "A starboard that counts our server's own :honk: emoji, needs 3 in #memes but 8 in #general, and ignores people starring their own messages." },
      { emoji: "🏆", label: "Weekly best post", prompt: "Every Sunday at 6 pm UTC, post the most-starred message of the week and who wrote it." },
      { emoji: "📊", label: "Starboard leaderboard", prompt: "Add /starboard top showing the members with the most starred messages this month." },
    ],
    addOnsLabel: "Add a rule:",
    addOns: [
      { id: "custom-emoji", emoji: "✨", label: "Our own emoji", sentence: "Count our server's own emoji instead of ⭐, and let staff pick which one." },
      { id: "per-channel", emoji: "#️⃣", label: "A line per channel", sentence: "Let staff set how many stars each channel needs, like 3 in #memes and 8 in #general." },
      { id: "no-self-stars", emoji: "🙅", label: "Skip self-stars", sentence: "Ignore people starring their own messages." },
      { id: "weekly-best", emoji: "🏆", label: "Message of the week", sentence: "Every Sunday at 6 pm UTC, post the week's most-starred message and who wrote it." },
      { id: "top-command", emoji: "📊", label: "Star leaderboard", sentence: "Add a top command that shows who has the most starred messages this month." },
      { id: "take-down", emoji: "📉", label: "Off the wall when stars drop", sentence: "If a message drops below the line, take its post off #starboard." },
    ],
  },
  // camelai.com/discord/embed-bot. The prefill is the page's hero prompt, and the ideas are its six type-case drawers
  // (ids form, rules, weekly, patch, ai, notify on the page). A staff-only command with a form, an embed with buttons, a
  // private preview, schedule.at and every, edit, ctx.ai and images.generate, and mentions of people who opted in
  // (docs/bot-authoring.md).
  embed: {
    title: "What should your announcement bot do?",
    subtitle: "Here's a start. Change the form or the channel, or start from an idea below.",
    prefill: "Make an announcement bot. Staff use an announce command that opens a form with a title, message, color, image link and when to post. Show a private preview with Post, Schedule, Edit and Cancel buttons. Post it in #announcements as an embed with that color and image, plus an I'm in button that gives the Game Night role, right away or at the time they picked.",
    placeholder: "Let staff post announcements as embeds with a form",
    ideasLabel: "Or start from an idea:",
    ideas: [
      { emoji: "📣", label: "Announce with a form", prompt: "Give staff with Manage Messages an announce command that opens a form for the title, message, color, image link and channel. Show me a private preview with Post and Cancel, then post it as an embed." },
      { emoji: "📖", label: "Rules panel", prompt: "Post our server rules as an embed with a blue bar and our logo. Under it, add link buttons to our FAQ and our website, and an I agree button that gives the Member role." },
      { emoji: "🔁", label: "Weekly roundup", prompt: "Every Monday at 9 AM post our weekly events embed in #announcements, with what's on each day and a Read the rules link button. Let staff change the list with an edit command." },
      { emoji: "📦", label: "Patch notes", prompt: "Let staff post patch notes as a panel with an accent color, a version heading, a list of changes and a gallery of screenshots, with a link button to the full notes." },
      { emoji: "✨", label: "AI writer", prompt: "A draft command turns my rough notes into a friendly announcement with a title and an AI-made banner, and shows me a private preview with Post, Edit and Cancel before it goes out." },
      { emoji: "🔔", label: "Notify me list", prompt: "Add a Notify me button under each announcement. When staff post news, mention the people who opted in, and let them press the button again to opt out." },
    ],
  },
  // camelai.com/discord/anime-bot. The prefill is the page's hero prompt (its pilot storyboard's script), and the add-on
  // ids are its channel dial's six channels. Follows in the bot's database, private replies, a schedule or one alarm per
  // episode, ctx.fetch to Kitsu's public API (no key), embeds with a thumbnail, buttons, threads on a message, and
  // mentions of each follower (docs/bot-authoring.md).
  anime: {
    title: "What should your anime bot do?",
    subtitle: "Here's a start. Change the channel or the shows, or add more below.",
    prefill: "Make an anime bot for our server. Members follow and unfollow shows and see their own list. When someone asks what's on tonight, say which shows air and when. When a followed show's new episode comes out, post it in #airing with its picture and score, and mention everyone who follows it. Look the shows up on Kitsu.",
    placeholder: "Post new episodes in #airing and mention the fans of each show",
    ideas: [],
    addOns: [
      { id: "lookup", emoji: "🔎", label: "Look up any show", sentence: "Add a lookup command that shows any show's poster, score, episode count, status and a short summary." },
      { id: "season", emoji: "📅", label: "Season lineup", sentence: "Every Monday at 12:00 UTC, post the top 10 shows airing this season with their posters and scores." },
      { id: "guess", emoji: "🎯", label: "Guess the anime", sentence: "Add a guess-the-anime game that posts a show's poster with four title buttons, gives a point for the right answer, and keeps a leaderboard." },
      { id: "party", emoji: "🍿", label: "Watch parties", sentence: "Add watch parties with Going and Maybe buttons, and mention everyone going 30 minutes before it starts." },
      { id: "threads", emoji: "🧵", label: "Episode threads", sentence: "Start a thread on each new episode's post, titled with the show and episode, for people to talk about it." },
      { id: "ratings", emoji: "⭐", label: "Episode ratings", sentence: "Add 1 to 5 star buttons under each new episode, one vote per member, with the average shown on the post." },
    ],
  },
  // camelai.com/discord/halloween-bot. The prefill is the page's hero prompt (trick or treat), the ideas are whole
  // Halloween bots, and the add-on ids are the page's idea pumpkins (ghost-drops, spookify, haunted-pictures,
  // candy-shop, countdown, every-october) plus its contest and campfire. A slash command with a cooldown and candy in
  // the bot's database, a nickname put back by an alarm, Vote buttons and a role by addRole, a story by an agent or
  // ctx.ai, pictures by ctx.images with the avatar link, alarms at random times, editChannel each midnight, and a
  // yearly schedule (docs/bot-authoring.md).
  halloween: {
    title: "What should your Halloween bot do?",
    subtitle: "Here's a trick-or-treat start. Change anything you like, or add more below.",
    prefill: TRICK_OR_TREAT,
    placeholder: "Trick or treat for candy once an hour, with a leaderboard",
    ideas: [
      { emoji: "🎃", label: "Trick or treat", prompt: TRICK_OR_TREAT },
      { emoji: "👑", label: "Costume contest", prompt: "Run a costume contest in #costumes. Members post a picture to enter, everyone votes with a button, voting closes Oct 31 at 11 pm UTC, and the winner gets the Costume Champion role." },
      { emoji: "🕯️", label: "Midnight stories", prompt: "Tell a spooky story in #campfire every night at midnight, and let members vote with buttons on what happens next or reply with their own twist." },
      { emoji: "👻", label: "Ghost hunt", prompt: "Every 2 to 4 hours, drop a 'Catch the ghost' button in #trick-or-treat. The first person to click it gets 10 candy, the button says who caught it, and /candy shows who has the most." },
      { emoji: "🧛", label: "Spookify avatars", prompt: "Make a Halloween bot with /spookify, which turns a member's avatar into a cute Halloween monster picture with AI, like a vampire, a zombie or a ghost." },
      { emoji: "🍬", label: "Candy shop", prompt: "Make a Halloween bot. Members earn candy with /trick-or-treat once an hour and spend it in a /shop on a spooky nickname for a day or the orange Pumpkin role." },
    ],
    addOnGroups: [
      {
        label: "Halloween games",
        addOns: [
          { id: "ghost-drops", emoji: "👻", label: "Ghost drops", sentence: "Every 2 to 4 hours, drop a 'Catch the ghost' button. The first to click it gets 10 candy." },
          { id: "costume-contest", emoji: "👑", label: "Costume contest", sentence: "Run a costume contest. Members post a picture to enter, everyone votes with a button, and the winner gets the Costume Champion role." },
          { id: "campfire-story", emoji: "🕯️", label: "Midnight story", sentence: "At midnight, tell a spooky story and let members vote with buttons on what happens next." },
          { id: "candy-shop", emoji: "🍬", label: "Candy shop", sentence: "Add a /shop where members spend candy on a spooky nickname for a day or the orange Pumpkin role." },
        ],
      },
      {
        label: "Spooky extras",
        addOns: [
          { id: "spookify", emoji: "🧛", label: "Spookify avatars", sentence: "Add /spookify, which turns a member's avatar into a vampire, zombie or ghost picture with AI." },
          { id: "haunted-pictures", emoji: "🏚️", label: "Haunted pictures", sentence: "Add /haunt, which draws any spooky scene someone describes with AI, like a haunted house or a witch's cat." },
          { id: "countdown", emoji: "🎃", label: "Countdown channel", sentence: "Count down to Halloween in a voice channel's name, updated every midnight." },
          { id: "every-october", emoji: "🍂", label: "Every October", sentence: "Turn the games on every October 1 and off every November 1." },
        ],
      },
    ],
  },
  // camelai.com/discord/rpg-bot. The prefill is the page's hero prompt, and the ideas are its six worlds (the world
  // cards' labels, emoji and prompts). The game master is an agent per thread with tools over the bot's database: dice
  // in code, buttons, a form, pictures from avatars, a schedule and a voice channel (docs/bot-authoring.md).
  rpg: {
    title: "What should your game master do?",
    subtitle: "Here's a start. Change the world or the rules, or start from another world below.",
    prefill: "Be an AI game master for a fantasy RPG in #adventure, with each party in its own thread. Tell the story, remember what each player did, and offer the next choices as buttons. Keep each player's character sheet (class, HP, gold and pack) and change it as the story goes. A /sheet command shows mine. Roll real dice for checks and show the math. Draw each new place the party reaches in a moody ink-print style.",
    placeholder: "An AI game master for our fantasy campaign, with real dice and character sheets",
    ideasLabel: "Or start from a world:",
    ideas: [
      { emoji: "🐉", label: "Fantasy quest", prompt: "Be the game master for a fantasy quest with dragons and old ruins. Narrate, remember what each player did, and offer choices as buttons. Keep each hero's HP, gold and pack, and draw each new place." },
      { emoji: "🚀", label: "Starship crew", prompt: "Run a space adventure where the players crew a small starship. Narrate each jump, give every player a job aboard and a sheet with hull, fuel and credits, and offer choices as buttons. Draw each new planet." },
      { emoji: "🏴‍☠️", label: "Pirate seas", prompt: "Narrate a pirate adventure on open seas. Track the crew's gold and the ship's supplies, roll real dice for storms and sea fights, and offer choices as buttons. Draw each island the crew finds." },
      { emoji: "🧟", label: "Zombie city", prompt: "Run a survival story in a city full of zombies. Track each survivor's health and supplies, roll real dice for every run into the city, and offer choices as buttons. Draw each street the group reaches." },
      { emoji: "🕯️", label: "Haunted manor", prompt: "Run a spooky mystery in an old manor for our server. Narrate each room, hand out clues, remember who found what, and offer choices as buttons. Draw each room as the players enter it." },
      { emoji: "🤠", label: "Wild west", prompt: "Be the narrator for a wild west adventure. Keep each player's sheet with health, bullets and dollars, roll real dice for duels, and offer choices as buttons. Post a new bounty every morning." },
    ],
    addOns: [
      { id: "hero-form", emoji: "📝", label: "Hero form", sentence: "Add a hero command that opens a form for a name, a class and an ancestry, then draws the hero's portrait from the player's avatar." },
      { id: "daily-quest", emoji: "☀️", label: "Daily quest", sentence: "Post a small side quest in #adventure every morning that any hero can take on for gold." },
      { id: "shop", emoji: "🛒", label: "Gear shop", sentence: "Add a shop where heroes spend their gold on gear, with a button for each item." },
      { id: "voice", emoji: "🎙️", label: "Narrate in voice", sentence: "Join our voice channel and run the game out loud as the game master." },
    ],
  },
  // camelai.com/discord/fantasy-football-bot. The prefill is the page's hero prompt, and the add-on ids are its play
  // sheet's plays (matchups, trades and the recap are in the prefill; matchups adds its My matchup button). Sleeper's
  // public read-only API with no key, the league saved by a setup command, a myteam command tying each manager to their
  // team so the recap can mention them, schedules (cron in UTC; the prompts say New York time, so it keeps up with
  // daylight saving), embeds with player pictures, a post edited in place, private replies, and recaps written with
  // ctx.ai (docs/bot-authoring.md).
  "fantasy-football": {
    title: "What should your fantasy football bot do?",
    subtitle: "Here's a start for your Sleeper league. Change anything, or add more plays below.",
    prefill: "Make a fantasy football bot for our Sleeper league. A setup command saves our league from its link. Each manager picks their Sleeper team once with a myteam command, so it can mention them. Every Sunday at 9 AM New York time, post this week's matchups in #league-chat. Post every trade there within minutes, with player names and pictures. Every Tuesday at 10 AM New York time, write a funny recap of last week with AI. Name the top scorer, the biggest blowout and the closest game, and mention the top scorer.",
    placeholder: "Matchups, trade alerts and a weekly recap for our Sleeper league",
    ideas: [],
    addOnsLabel: "Add a play:",
    addOns: [
      { id: "matchups", emoji: "🙋", label: "My matchup button", sentence: "Add a My matchup button to the Sunday matchups post that shows each manager their own game, just to them." },
      { id: "scores", emoji: "📊", label: "Live scores", sentence: "Add a scores command that shows every matchup in our league this week, with each team's points right now." },
      { id: "scoreboard", emoji: "🔄", label: "Self-updating scoreboard", sentence: "On Sundays and Monday nights, keep one live scoreboard post in #league-chat and update it every 5 minutes with the latest points." },
      { id: "waivers", emoji: "🧾", label: "Waiver claims", sentence: "Every 10 minutes, post each waiver claim and free agent pickup in #transactions with who added and dropped which players." },
      { id: "trending", emoji: "🔥", label: "Trending adds", sentence: "Every Wednesday at 9 AM New York time, post the 10 most-added players on Sleeper over the last day, and say the list comes from Sleeper." },
      { id: "rankings", emoji: "📈", label: "Power rankings", sentence: "Every Wednesday, post power rankings for every team from the standings and last week's points, with one friendly line of trash talk each." },
      { id: "standings", emoji: "🏆", label: "Standings", sentence: "Post the standings every Tuesday at 9 AM New York time, with wins, losses and points for, and add a standings command for any time." },
    ],
  },
  // camelai.com/discord/verification-bot. The prefill is the page's one-button gate, and the ideas are its four keys. A
  // button that gives a role and answers privately, a form opened by the button, an account's age from its Discord id,
  // Approve and Deny for moderators only, channels hidden by setPermissions, member joins, a DM, and a kick by alarm
  // (docs/bot-authoring.md).
  verification: {
    title: "What should your verification bot do?",
    kind: "welcome", // a gate for newcomers; its rules quiz reads as trivia
    subtitle: "Here's a start. Change anything you like, pick another way in, or add more below.",
    prefill: ONE_BUTTON_GATE,
    placeholder: "Post a Verify button in #rules that gives new members the Verified role",
    ideasLabel: "Or pick a way in:",
    ideas: [
      { emoji: "✅", label: "One button", prompt: ONE_BUTTON_GATE },
      { emoji: "💬", label: "A quick question", prompt: "Post a Verify button in #rules that opens a short form asking how they found our server. Give the Verified role when they send it, and post their answer in #verify-log for our staff." },
      { emoji: "📝", label: "A rules quiz", prompt: "Post a Verify button that opens a form with three multiple-choice questions about our rules. Give the Verified role when all three answers are right, and let people try again if they miss one." },
      { emoji: "👍", label: "Staff say yes", prompt: "Add a Verify button in #rules that gives the Verified role. If their Discord account is less than a week old, post them in #staff-review instead, with Approve and Deny buttons that only moderators can use." },
    ],
    addOnGroups: [
      {
        label: "The gate",
        addOns: [
          { id: "hide-channels", emoji: "🚪", label: "Hide channels until verified", sentence: "Make the Verified role for me, and hide our other channels until people have it." },
          { id: "greet", emoji: "👋", label: "Greet newcomers", sentence: "When someone joins, mention them in #rules and point them to the Verify button." },
          { id: "welcome-dm", emoji: "💌", label: "Welcome DM", sentence: "Send a friendly welcome DM once they're verified." },
        ],
      },
      {
        label: "For staff",
        addOns: [
          { id: "verify-log", emoji: "📋", label: "Log verifications", sentence: "Post each verification in #verify-log with the member's name and picture." },
          { id: "new-accounts", emoji: "🕵️", label: "Review new accounts", sentence: "Send accounts younger than a week to #staff-review, with Approve and Deny buttons that only moderators can use." },
          { id: "clear-unverified", emoji: "🧹", label: "Clear out after a day", sentence: "Remove members who are still unverified a day after joining." },
        ],
      },
    ],
  },
  // camelai.com/discord/ai-chatbot. The ideas are the page's six idea cards, and the add-on ids are its skills
  // (screenshots, web, images, memory, voice, dms) after its teach and handoff sections. An agent with web search,
  // images and memory, #faq and #rules read by fetchMessages, answers staff add kept in its database, a private thread
  // with staff, voice messages transcribed, and a Chat in DMs button (docs/bot-authoring.md).
  "ai-chat": {
    title: "What should your AI chatbot do?",
    kind: "hello", // "answer questions" reads as trivia
    subtitle: "It answers from your FAQ and rules, and calls in staff for the tricky ones. Describe it, or pick an idea.",
    placeholder: "Answer questions in #help from our FAQ and rules, friendly and short",
    ideas: [
      { emoji: "📚", label: "FAQ helper", prompt: "Answer questions in #help from our FAQ and rules, and point people to the right channel. When a question needs a person, open a private thread with a staff member." },
      { emoji: "🗺️", label: "Game guide", prompt: "Explain our game's lore, classes and systems to new members, and search the web for the latest news when someone asks what's new." },
      { emoji: "🛠️", label: "Screenshot helper", prompt: "Help people in #tech-support with screenshots of errors. Explain what went wrong and walk them through the fix step by step." },
      { emoji: "📖", label: "Study buddy", prompt: "Be a patient study buddy that explains things step by step, quizzes people when they ask, searches the web, and remembers what each person is studying." },
      { emoji: "🦉", label: "Server mascot", prompt: "Be our server's mascot, a cheerful owl named Sage. Chat when someone mentions you, remember the people you talk to, and draw pictures when asked." },
      { emoji: "💬", label: "Private helper", prompt: "Add a Chat in DMs button in #help so members can ask you questions privately, and answer from our FAQ." },
    ],
    addOnGroups: [
      {
        label: "What it knows",
        addOns: [
          { id: "faq", emoji: "📌", label: "Read #faq and #rules", sentence: "Answer from what's in our #faq and #rules channels." },
          { id: "faq-add", emoji: "➕", label: "Staff add answers", sentence: "Let staff add new answers with a faq add command, and use them from then on." },
          { id: "handoff", emoji: "🙋", label: "Call in staff", sentence: "When a question needs a person, open a private thread with the member and a staff member, and sum up the question there." },
        ],
      },
      {
        label: "Skills",
        addOns: [
          { id: "screenshots", emoji: "🖼️", label: "Reads screenshots", sentence: "Read screenshots people post, like an error, and explain what went wrong." },
          { id: "web", emoji: "🌐", label: "Searches the web", sentence: "Search the web for fresh answers about news, events and scores." },
          { id: "images", emoji: "🎨", label: "Makes images", sentence: "Draw a picture when someone asks for one." },
          { id: "memory", emoji: "🧠", label: "Remembers the chat", sentence: "Remember each conversation, so follow-up questions pick up where they left off." },
          { id: "voice", emoji: "🎙️", label: "Hears voice messages", sentence: "Understand voice messages too, and answer in the chat." },
          { id: "dms", emoji: "💬", label: "Chats in DMs", sentence: "Add a Chat in DMs button that opens a private chat with it." },
        ],
      },
    ],
  },
  // camelai.com/discord/economy-bot. The prefill is the page's hero loop (earn with /daily, spend in the role shop, climb
  // the leaderboard), and the add-on ids are its ways to earn and its three games. Balances in the bot's database, roles
  // made and given by createRole and addRole, voice time from voice events, boosters by their role, a drop by a button
  // on an alarm, and games with buttons that edit their message (docs/bot-authoring.md).
  economy: {
    title: "What should your economy bot do?",
    subtitle: "Here's a start. Change the money, the prices or the roles, or add more below.",
    prefill: "Make an economy bot with coins. /daily gives 250 coins once a day, plus 50 more for each day in a row. A /shop sells roles, like Gold Patron for 1,000 coins, and buying takes the coins and gives the role right away. /leaderboard shows the week's top 10, and /pay sends coins to a friend.",
    placeholder: "Coins for our server, with /daily, a role shop and a leaderboard",
    ideas: [],
    addOnGroups: [
      {
        label: "Ways to earn",
        addOns: [
          { id: "chat", emoji: "💬", label: "Coins for chatting", sentence: "Give members 5 coins when they chat, at most once a minute each." },
          { id: "voice", emoji: "🎧", label: "Coins for voice time", sentence: "Give 20 coins for every 10 minutes someone spends in a voice channel." },
          { id: "work", emoji: "⛏️", label: "Jobs with /work", sentence: "Add /work, which picks a fun job like barista or dragon trainer and pays 50 to 120 coins, once an hour per member." },
          { id: "boost", emoji: "💎", label: "Boosters earn double", sentence: "Members with our Server Booster role earn double coins on everything." },
          { id: "event", emoji: "🎁", label: "Treasure drops", sentence: "Every few hours, drop a treasure chest in #general with a Grab button. The first person to press it wins 500 coins." },
        ],
      },
      {
        label: "Games",
        addOns: [
          { id: "flip", emoji: "🪙", label: "Coin flip", sentence: "Add /flip. Members bet coins, call heads or tails with buttons, and win double or lose the bet." },
          { id: "blackjack", emoji: "🃏", label: "Blackjack", sentence: "Add /blackjack against the dealer, with Hit and Stand buttons that play the hand out in one message." },
          { id: "fish", emoji: "🎣", label: "Fishing", sentence: "Add /fish. Members press Cast to catch a random fish and sell it for coins, and a Fishing Rod from the shop catches rarer fish." },
        ],
      },
    ],
  },
  // camelai.com/discord/reminder-bot. The prefill is the page's hero (/remind, weekly repeats, cancel with a tap), and the
  // ideas are its six reminder bots around the clock. Alarms by ctx.schedule.at, plain words read by ctx.ai, Discord
  // timestamps in each reader's own time zone, buttons, and DMs (docs/bot-authoring.md).
  reminder: {
    title: "What should your reminder bot do?",
    subtitle: "Here's a start. Change anything you like, pick an idea, or add more below.",
    prefill: "Make a reminder bot. Members set reminders with /remind, like 'in 2 hours' or 'Friday at 6pm', and it mentions them right on time. They can repeat a reminder every week, and see and cancel their own reminders with a tap.",
    placeholder: "Let members set reminders with /remind, and mention them right on time",
    ideas: [
      { emoji: "🗓️", label: "Weekly standup", prompt: "Make a reminder bot for our team. Every Monday at 8:45 AM, post 'Standup in 15 minutes' in #team and mention everyone who joined the standup list with a Join button." },
      { emoji: "📣", label: "Bump timer", prompt: "Every 2 hours, post a reminder in #bump that it's time to bump the server, with an 'I bumped it' button that thanks whoever pressed it." },
      { emoji: "🎮", label: "Game night", prompt: "Let anyone post a game night reminder with /gamenight. Add a Remind me too button, and 30 minutes before it starts, mention everyone who pressed it." },
      { emoji: "⏳", label: "Study timer", prompt: "Run study sessions with /focus: 25 minutes of focus, then a 5-minute break, mentioning everyone who joined the session at each switch." },
      { emoji: "💬", label: "Remind me, in plain words", prompt: "When someone mentions you with something like 'remind me Friday at 6 to call mom', read the time from their words, confirm it privately, and remind them then." },
      { emoji: "✉️", label: "Personal DMs", prompt: "Let members set personal reminders with /remind and send each one to them as a DM, with Snooze 10 minutes and Done buttons." },
    ],
    addOns: [
      { id: "dm", emoji: "✉️", label: "Send by DM", sentence: "Send each reminder to the member as a DM." },
      { id: "snooze", emoji: "💤", label: "Snooze and Done", sentence: "Add Snooze 10 minutes and Done buttons to every reminder." },
      { id: "remind-me-too", emoji: "🙋", label: "Remind me too", sentence: "Add a Remind me too button to each reminder, and mention everyone who pressed it when it's due." },
      { id: "time-zones", emoji: "🌍", label: "Every time zone", sentence: "Let members save their time zone once, and show each time in every reader's own local time." },
    ],
  },
  // camelai.com/discord/minecraft-bot. The prefill is the page's crafted bot (its closing recipe, a little shorter), and
  // the ideas are its six idea cards. A public status API and Mojang's public API by ctx.fetch every 5 minutes, one
  // panel edited in place, a voice channel renamed with the count, a whitelist form with Approve and Deny, a role and a
  // DM (docs/bot-authoring.md).
  minecraft: {
    title: "What should your Minecraft bot do?",
    kind: "hello", // Server helper ("answer their questions") reads as trivia
    subtitle: "Here's a start with a live status panel and whitelist forms. Change anything, or pick an idea below.",
    prefill: "Make a bot called mc for our Minecraft server. Every 5 minutes, check it with a public status API and keep one panel in #server-status up to date with whether it's online, who's on, the version and the MOTD. Post in #server-alerts when it goes offline and when it's back. Add an apply command with a whitelist form for their Minecraft name, Java or Bedrock, and why they want to join. Post each one in #applications with the whitelist line for staff to paste, and Approve and Deny buttons. On Approve, give the Whitelisted role and DM them our server address.",
    placeholder: "A live status panel for our Minecraft server, with whitelist forms",
    ideas: [
      { emoji: "👕", label: "Player skins", prompt: "Make a bot called mc for our Minecraft server. Add a skin command: look up a player by name with Mojang's public API and show their name and skin in an embed." },
      { emoji: "📨", label: "Ban appeals", prompt: "Make a bot called mc for our Minecraft server. Add an appeal command: a form asks for the player's Minecraft name and why we should lift their ban. Open a private channel for that member and our staff role, with Accept and Deny buttons." },
      { emoji: "🧭", label: "Shared coordinates", prompt: "Make a bot called mc for our Minecraft server. Add coords commands to add, list and find places like bases, farms and portals, with x, y, z and the dimension, so anyone can search them by name." },
      { emoji: "🏆", label: "Build contests", prompt: "Make a bot called mc for our Minecraft server. Run a weekly build contest: an enter command takes a screenshot and a title and posts it with a Vote button, one vote per member. Every Sunday at 18:00 UTC, announce the winner and give them the Builder of the Week role." },
      { emoji: "❤️", label: "Hardcore lives", prompt: "Make a bot called mc for our Minecraft server. Track lives for our hardcore season: everyone starts with 3, staff use a death command to take one from a player, a lives command shows the leaderboard, and players who run out get the Spectator role." },
      { emoji: "🧠", label: "Server helper", prompt: "Make a bot called mc for our Minecraft server. When someone talks to you, answer their questions about crafting, redstone, farms and our server rules. Search the web for anything you're unsure about." },
    ],
    addOns: [
      { id: "status", emoji: "🔎", label: "Status for anyone", sentence: "Add a status command anyone can use for a fresh check, with the answer shown only to them." },
      { id: "player-count", emoji: "🔊", label: "Player count channel", sentence: "Show the player count in a voice channel's name, like Players online: 9." },
      { id: "skin-face", emoji: "🙂", label: "Skin on applications", sentence: "Check each applicant's Java name with Mojang's public API, and show their skin's face on the application." },
    ],
  },
  // camelai.com/discord/dnd-dice-bot. The prefill is the page's Session zero prompt (its own "What should your bot
  // do?" box), and the add-on ids are its six house-rule cards. Dice in code, a private reply for the GM, initiative and
  // sheets in the bot's database, a Next turn button that edits its message and mentions the player, and a scene drawn
  // with images.generate (docs/bot-authoring.md).
  dnd: {
    title: "What should your dice bot do?",
    subtitle: "Here's a start for game night. Change the rules, or add a house rule below.",
    prefill: "Build a dice bot for our D&D group. /roll takes notation like 2d6+3, d20+5 or 4d6kh3, with advantage and disadvantage. Show every die, strike out dropped ones, then the total, with a Roll again button. /gmroll rolls the same way, but only the roller sees it. Track initiative per channel: /init add name bonus, /init start rolls and sorts, and a Next turn button moves the turn and the round.",
    placeholder: "Roll dice for our D&D group, with a button to roll again",
    ideas: [],
    addOnsLabel: "Add a house rule:",
    addOns: [
      { id: "crits", emoji: "🎉", label: "Crits and fumbles", sentence: "Cheer every natural 20 and groan at every natural 1 on a d20." },
      { id: "sheets", emoji: "📜", label: "Character sheets", sentence: "Let each player save their ability scores and skill bonuses in a form with /sheet, so /check stealth rolls a d20 plus the right bonus and shows the math." },
      { id: "turns", emoji: "▶️", label: "Mention whose turn it is", sentence: "When the turn moves, post a short message that mentions the player whose turn it is." },
      { id: "luck", emoji: "📊", label: "Luck tracker", sentence: "Remember every d20 roll, and show each player's average, natural 20s and natural 1s with /luck." },
      { id: "tables", emoji: "🗺️", label: "Loot tables", sentence: "Let the GM add our own random tables, like treasure, weather and wild magic, with /table add, and roll on them with /table roll." },
      { id: "scene", emoji: "🎨", label: "Scene art", sentence: "Add /scene, which draws the GM's short description as a fantasy illustration in the channel." },
    ],
  },
  // camelai.com/discord/confession-bot. The prefill is the page's hero prompt, the ideas are its letter rack, and the
  // add-on ids are the ones its staff-check and replies links send (staff-review, ai-check, anon-replies). A form from a
  // command or a button, the confession posted by the bot as a numbered embed, a staff channel with Approve and Deny,
  // ctx.ai to hold notes for staff, a thread for replies, and senders kept in the bot's database so staff can block one
  // without seeing who (docs/bot-authoring.md).
  confession: {
    title: "What should your confession bot do?",
    kind: "hello", // Ask the mods reads as trivia
    subtitle: "Here's a start. Change anything you like, start from an idea, or add more below.",
    prefill: "Make a confession bot. /confess opens a private form. Post each confession in #confessions as a numbered embed, without the sender's name, and tell the sender privately that it was sent. Put Confess and Reply anonymously buttons under each one.",
    placeholder: "Members send confessions with /confess, posted with a number",
    ideas: [
      { emoji: "✉️", label: "Classic confessions", prompt: "A confession bot. /confess opens a form, posts it in #confessions as a numbered embed without the sender's name, and tells them privately it was sent." },
      { emoji: "💛", label: "Kind notes", prompt: "Let members send an anonymous thank-you or compliment with /kindnote. Post each one in #kind-words as a numbered embed, mention the member it's for, and tell the sender privately it was sent." },
      { emoji: "🔥", label: "Hot takes", prompt: "Members post anonymous hot takes with /hottake. Post each one in #hot-takes as a numbered embed with Agree and Disagree buttons that count votes, one vote per member." },
      { emoji: "❓", label: "Ask the mods", prompt: "Members ask staff a question anonymously with /ask. Post it in #staff-questions with an Answer button. The answer and the question go up together in #questions, without the asker's name." },
      { emoji: "☀️", label: "Question of the day", prompt: "Every morning at 9, post a question of the day in #daily with an Answer button. It opens a form, and each answer is posted under it, numbered and without names." },
      { emoji: "☁️", label: "Vent space", prompt: "A vent channel. /vent opens a form and posts the note in #vent as a numbered embed without a name. Add a Send support button that lets anyone reply anonymously with a kind message in a thread." },
    ],
    addOnGroups: [
      {
        label: "Keep it kind",
        addOns: [
          { id: "staff-review", emoji: "👀", label: "Staff check first", sentence: "Send each confession to #confession-review first, with Approve and Deny buttons. Approve posts it in #confessions with the next number." },
          { id: "ai-check", emoji: "🤖", label: "Hold notes that name someone", sentence: "Hold confessions that mention a member or sound unkind, and send them to staff to check first." },
          { id: "block-sender", emoji: "🚫", label: "Block sender button", sentence: "Give staff a Block sender button that stops that person from confessing, without showing who it is." },
          { id: "deny-reason", emoji: "📝", label: "Ask why on Deny", sentence: "When staff press Deny, ask them for a short reason in a form." },
        ],
      },
      {
        label: "For members",
        addOns: [
          { id: "anon-replies", emoji: "💬", label: "Anonymous replies", sentence: "Post each anonymous reply in a thread under its confession, numbered, with no names." },
          { id: "daily-limit", emoji: "🗓️", label: "3 a day each", sentence: "Let each member send 3 confessions a day." },
        ],
      },
    ],
  },
  // camelai.com/discord/poll-bot. The prefill is the page's first race card (a quick poll), and the add-on ids are its
  // other race cards plus its suggestion board. Buttons per option or a menu, votes in the bot's database, bars redrawn
  // on every click, a close by alarm with the buttons turned off, a role check by fetchMember, user mentions, a weekly
  // schedule, and a suggestion form with a thread (docs/bot-authoring.md).
  poll: {
    title: "What should your poll bot do?",
    kind: "hello", // "with a question" reads as trivia
    subtitle: "Here's a start with live button polls. Change anything you like, or add more below.",
    prefill: "Make /poll with a question, a few options and a time limit. Post it with a button for each option and live bars with counts and percentages. One vote each, and people can change their vote. When time is up, turn the buttons off and post the winner.",
    placeholder: "Button polls with live bars that post the winner on time",
    ideas: [],
    addOnGroups: [
      {
        label: "Who votes",
        addOns: [
          { id: "secret", emoji: "🤫", label: "Hide who voted", sentence: "Show only the counts, and add a See voters button that only members with the Mod role can use, answered privately." },
          { id: "members", emoji: "🎟️", label: "One role votes", sentence: "Only members with the Member role can vote. Anyone else who presses a button gets a private note saying how to get the role." },
          { id: "picks", emoji: "🗓️", label: "Pick several", sentence: "Let people pick several options from a menu when a poll allows more than one." },
        ],
      },
      {
        label: "Results and more",
        addOns: [
          { id: "time", emoji: "⏰", label: "Mention the winners", sentence: "When a poll closes, post the winner and mention each person who voted for it." },
          { id: "weekly", emoji: "🔁", label: "Weekly vote", sentence: "Every Monday at 6 PM, post a poll on next week's server theme, and close it on Wednesday night with the winner." },
          { id: "suggestions", emoji: "💡", label: "Suggestion box", sentence: "Add /suggest, which opens a form for an idea and posts it in #suggestions with upvote and downvote buttons and a thread. Staff mark each one approved, under review, done or denied." },
        ],
      },
    ],
  },
  // camelai.com/discord/streamer-bot. The prefill is the page's hero prompt, and the add-ons are its deck's six keys,
  // the same ids and sentences. A staff command with buttons and a Notify me list whose members are mentioned, the
  // channel's public YouTube feed fetched every 5 minutes, threads, ctx.ai, schedules with Discord timestamps, a clip
  // vote with buttons, and a role and a private channel (docs/bot-authoring.md).
  streamer: {
    title: "What should your streamer bot do?",
    subtitle: "Here's a start. Add your YouTube channel, then pick extras below.",
    prefill: "Make a bot for my stream community. /live lets me and my mods post that I'm live in #going-live, with my stream title, a Watch now button and a Notify me button, and it mentions everyone who tapped Notify me. Every 5 minutes, check my YouTube channel and post each new video in #new-videos with its title, thumbnail and a Watch button.",
    placeholder: "Go-live posts and new YouTube videos for my stream community",
    ideas: [],
    addOnGroups: [
      {
        label: "Alerts",
        addOns: [
          { id: "shorts", emoji: "📱", label: "Shorts channel", sentence: "Post my YouTube Shorts in #shorts, and full videos in #new-videos." },
          { id: "chat-thread", emoji: "🧵", label: "Stream chat thread", sentence: "Open a thread under each live post where everyone can chat during the stream." },
          { id: "ai-post", emoji: "✨", label: "AI hype post", sentence: "Write each live post with AI from a few words I give, in a fun and upbeat voice." },
        ],
      },
      {
        label: "Community",
        addOns: [
          { id: "schedule", emoji: "📅", label: "Stream schedule", sentence: "Post my weekly stream schedule every Monday in each member's own time zone, and a Starting soon post 10 minutes before each stream." },
          { id: "clip-of-the-week", emoji: "🎬", label: "Clip of the week", sentence: "Let members send clips with a clip command, post a vote with a button for each clip every Friday, and on Sunday give the winner the Clip of the Week role." },
          { id: "supporters", emoji: "💜", label: "Supporter lounge", sentence: "Add a supporter command so mods can give someone the Supporter role, open a private #supporters lounge for them, and post my new videos there an hour early." },
        ],
      },
    ],
  },
};

/** The start screen for `/new?for=<slug>`: its entry, with the default's for what it leaves out; or the default. */
export function startScreen(slug: string | null | undefined): StartScreen {
  const key = startScreenSlug(slug);
  // Its own entries only: never one of every object's ("constructor", "__proto__").
  const entry = key && Object.hasOwn(START_SCREENS, key) ? START_SCREENS[key] : undefined;
  const screen = { ...DEFAULT_START_SCREEN, ...entry };
  const flat = entry?.addOns ?? DEFAULT_START_SCREEN.addOns;
  return {
    slug: entry ? key : null,
    title: screen.title,
    subtitle: screen.subtitle,
    prefill: screen.prefill,
    placeholder: screen.placeholder,
    ideasLabel: screen.ideasLabel,
    ideas: screen.ideas,
    addOnsLabel: screen.addOnsLabel,
    addOnGroups: [...(flat.length ? [{ label: null, addOns: flat }] : []), ...screen.addOnGroups.filter((group) => group.addOns.length)],
    kind: entry?.kind ?? null,
  };
}

/** A text's first sentence (all of it when it has one only): what's kept of a start while it's changed. */
const firstSentence = (text: string) => /^.*?[.!?](?=\s)/.exec(text)?.[0] ?? text;

/**
 * The kind of bot for what's in the box: the screen's own `kind` while the words are still the screen's (they start
 * with the first sentence of its prefill or of one of its ideas, so the rest can be changed, or they are only its
 * add-ons' sentences), else guessed from the words (kindOf).
 */
export function screenKind(screen: Pick<StartScreen, "kind" | "prefill" | "ideas" | "addOnGroups">, words: string): BotKind {
  if (!screen.kind) return kindOf(words);
  const lines = words.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return screen.kind;
  const starts = [screen.prefill, ...screen.ideas.map((idea) => idea.prompt)].filter(Boolean);
  const sentences = allAddOns(screen).map((addOn) => addOn.sentence);
  const theScreens = starts.some((start) => lines[0].startsWith(firstSentence(start))) || lines.every((line) => sentences.includes(line));
  return theScreens ? screen.kind : kindOf(words);
}

/** Every add-on of a screen, in order. */
export const allAddOns = (screen: Pick<StartScreen, "addOnGroups">): AddOn[] => screen.addOnGroups.flatMap((group) => group.addOns);

/** Whether `sentence` is a line of its own in `text`, as written (spaces around it aside). */
export const hasSentence = (text: string, sentence: string) => text.split("\n").some((line) => line.trim() === sentence);

/** The add-ons that are on in `words` (their sentence is a line of it), by id: each shows a check. */
export const addedIds = (screen: Pick<StartScreen, "addOnGroups">, words: string): string[] =>
  allAddOns(screen)
    .filter((addOn) => hasSentence(words, addOn.sentence))
    .map((addOn) => addOn.id);

/**
 * What step 1 starts with: the screen's prefill (nothing for most), then the add-ons a link asks for by id
 * (`add=embeds,purge`, read as the server reads it: startAddOnIds), once each, in its order. Ids the screen doesn't
 * have are ignored.
 */
export function startWords(screen: StartScreen, add?: string | null): string {
  const addOns = allAddOns(screen);
  let words = screen.prefill;
  for (const id of startAddOnIds(add)) {
    const addOn = addOns.find((candidate) => candidate.id === id);
    if (addOn && !hasSentence(words, addOn.sentence)) words = toggleAddOn(words, addOn);
  }
  return words;
}

/** `text` with `sentence` on a line of its own at the end; null when that would be longer than the box takes. */
export function addSentence(text: string, sentence: string, max = MAX_ASK): string | null {
  const kept = text.replace(/[ \t]+$/, "");
  const next = !kept.trim() ? sentence : kept.endsWith("\n") ? `${kept}${sentence}` : `${kept}\n${sentence}`;
  return next.length > max ? null : next;
}

/** `text` without `sentence`'s line (the last one, when there are two); null when it has no such line. */
export function removeSentence(text: string, sentence: string): string | null {
  const lines = text.split("\n");
  for (let at = lines.length - 1; at >= 0; at--) {
    if (lines[at].trim() !== sentence) continue;
    lines.splice(at, 1);
    return lines.join("\n");
  }
  return null;
}

/**
 * An add-on clicked, doing what its chip shows: on (its sentence is a line of the box), that line comes out; off
 * (never added, or its line changed or deleted since), the sentence goes in at the end. One that doesn't fit in the box
 * changes nothing.
 */
export function toggleAddOn(words: string, addOn: AddOn): string {
  return removeSentence(words, addOn.sentence) ?? addSentence(words, addOn.sentence) ?? words;
}
