// Tickets' code defaults: the ticket types and their forms, the panels, every word members and staff see, the FAQ the
// AI answers from, and the numbers that tune it. This is what camel-builder changes when the owner asks (README.md,
// "Where to change what"). What each server's staff change themselves is in settings.ts.
import type { Modal, ModalField } from "camel-bots";

/** One question of a type's form: any form field but plain text (short, paragraph, select, radio, checkboxes, file). */
export type Question = Exclude<ModalField, { type: "text" }>;

export interface TicketType {
  /** 1-16 lowercase letters, digits and -: in customIds, its form (tickets-<id>), ticket names and settings. Never change one in use. */
  id: string;
  name: string;
  emoji: string;
  /** On the panel, 100 characters at most. */
  description: string;
  /** 0-5 questions asked in a form before it opens. None: it opens at once and the member writes in it. */
  questions?: readonly Question[];
  /** Its form's title, 45 characters at most ("{name} ticket" when left out). */
  formTitle?: string;
  /** The AI may answer it first (true when left out). Off for anything only staff can decide. */
  ai?: boolean;
  /** Its welcome text instead of the default ({user} mentions the opener). */
  welcome?: string;
  /** Ask for a star rating when it closes (true when left out). The store's `order` sets false: its review asks instead. */
  rating?: boolean;
  /** Only members with one of these role ids may open it ("Level 10+ for partnerships"). */
  rolesNeeded?: readonly string[];
}

/**
 * The ticket types, in panel order. Every type with questions is one form in the manifest (`tickets-<id>`): a bot has
 * 25 forms in all, and tickets uses 5 more (close, staff close, note, rating comment, FAQ), so these defaults use 8.
 * Types other modules open (`order` for the store, `prize`, `request`, `verify-help`) are ordinary types here, usually
 * with no questions, `ai: false`, and on no panel.
 */
export const TICKET_TYPES: readonly TicketType[] = [
  {
    id: "support", name: "Support", emoji: "🛟", description: "Questions and problems with anything here.",
    questions: [{ id: "need", label: "What do you need help with?", style: "paragraph", min: 10, max: 1000, placeholder: "Tell us what happened and what you've tried." }],
  },
  {
    id: "report", name: "Report a member", emoji: "🚩", description: "Report someone breaking the rules.", ai: false, formTitle: "Report a member",
    questions: [
      { id: "who", label: "Who are you reporting?", max: 100, placeholder: "Their name or @" },
      { id: "what", label: "What happened?", style: "paragraph", min: 10, max: 1000 },
    ],
    welcome: "Thanks, {user}. Here's what you told us. If you have screenshots, add them here. A staff member will look at this soon.",
  },
  {
    id: "appeal", name: "Appeal", emoji: "⚖️", description: "Ask us to look again at a warning, mute or role.", ai: false, formTitle: "Appeal",
    questions: [
      { id: "what", label: "What are you appealing?", max: 200, placeholder: "A warning, a mute, a role…" },
      { id: "why", label: "Why should we change it?", style: "paragraph", min: 10, max: 1000 },
    ],
  },
];

export interface Panel {
  id: string;
  title: string;
  text: string;
  /** Type ids it offers: up to 5 show as buttons, 6 to 25 as a select. */
  types: readonly string[];
  /** 0xRRGGBB. */
  color?: number;
  /** An https picture shown at the top (a banner). */
  image?: string;
}

/** The panels `/ticket panel` posts. With more than one, it asks which goes in the channel. */
export const PANELS: readonly Panel[] = [
  { id: "main", title: "🎫 Need help?", text: "Pick what it's about below. You'll get a private ticket that only you and the staff can see.", types: ["support", "report", "appeal"] },
];

/** What the owner told camel-builder the AI may answer from ("Refunds take 3 days. Verify in #welcome."). */
export const FAQ = "";

/** How the AI answers a member's question in their ticket. */
export const AI_INSTRUCTIONS = "You answer one member's question in a private support ticket on a Discord server. Use only the FAQ you are given. " +
  "Answer in the member's language, plainly, in under 120 words. If the FAQ doesn't answer it, or only staff can do it (refunds, bans, roles, " +
  "account changes, anything about another member), set handOff to true and leave answer empty. Never make up prices, dates, rules or links. " +
  "Never ask for passwords, payment details or personal information. Never say you are a person or on the staff.";

/** What the AI is asked when a ticket closes. */
export const SUMMARY_PROMPT = "Sum up this support ticket for the server's staff in at most two short sentences: what the member needed, and how it ended.";

/** A ticket's thread or channel name: {type} and {number}, or {user} (their name, which staff see). */
export const NAME_FORMAT = "{type}-{number}";
/** Files from a form's file fields are kept on the welcome card: the types a message may carry, each up to FILE_MAX and FILES_MAX in all. */
export const FILE_TYPES = /\.(png|jpe?g|gif|webp|txt|log|md|csv|tsv|json|xml|ya?ml|toml|pdf|lua|luau|rbxmx|rbxlx|mp3|ogg|wav|m4a|flac|mp4|mov|mkv|webm)$/i;
export const FILE_MAX = 8 * 1024 * 1024;
export const FILES_MAX = 24 * 1024 * 1024;
/** The time between one person's new tickets. */
export const COOLDOWN_MS = 60_000;
/** Past this many new tickets in a server in BURST_MS, new ones wait (a raid), and the AI stops answering. */
export const BURST = 20;
export const BURST_MS = 10 * 60_000;
/** How sure the triage must be that the FAQ answers a question before the AI writes an answer (0 to 1). */
export const AI_ANSWER_AT = 0.7;
/** AI answers in one ticket; the member's next message goes to a person. */
export const AI_MAX_ANSWERS = 2;
/** Priorities, lowest first, and how "Remind staff after" is scaled for each. */
export const PRIORITIES = ["⚪ Low", "🟡 Normal", "🟠 High", "🔴 Urgent"] as const;
export const PRIORITY_FACTORS = { low: 4, normal: 1, high: 0.5, urgent: 0.25 } as const;
/** How long a closed thread can be reopened, rated or copied (channels: "Delete closed channels after"). */
export const CLOSED_WINDOW = 24 * 3_600_000;
export const MAX_REOPENS = 3;
/** The newest messages a transcript keeps. */
export const TRANSCRIPT_MAX = 1_000;
/** People pinged for one new ticket at most. */
export const PING_MAX = 10;
/** The opener may use add-member and remove-member too. */
export const MEMBERS_MAY_ADD = false;
/** A claimed channel ticket is read-only for the other handlers (threads can't hide from people in them). */
export const CLAIM_LOCKS = false;
/**
 * Turn on the Ping a role setting (and the bot's right to ping roles). Off: new tickets ping the staff by name, which
 * needs nothing from the server. On: the role picked in /settings is also pinged for a new ticket, if the server lets
 * anyone mention it. Only that ping mentions a role.
 */
export const ROLE_PINGS = false;
/** User ids always on every type's ping list (a one-server bot). They are pinged only while they are ticket staff. */
export const PING_USERS: readonly string[] = [];
/** People's words (answers, notes, reasons, summaries) are wiped this long after a ticket closes; its row later. */
export const RETENTION = { words: 90 * 86_400_000, rows: 400 * 86_400_000 } as const;
/** DM the member their transcript when a ticket closes. It asks servers for Manage Messages (`messages`). */
export const TRANSCRIPT_DM = false;
/**
 * Who is pinged when nobody asked to be for a type: "always" the server's owner (so no ticket goes unseen), or
 * "no-staff-channel" only in a server without a staff channel. The founder's call; flip it here.
 */
export const OWNER_FALLBACK: "always" | "no-staff-channel" = "always";

/** Every message members and staff see. {…} are filled in; mentions ping only where Discord lets them. */
export const TEXT = {
  // Setup (/ticket panel)
  notInServer: "Tickets work in a server. Run this in one.",
  whichPanel: "🎫 Which panel goes here?",
  panelOffers: "Offers {types}",
  notText: "Private threads can only be made in a text channel. Run this in a text channel, or switch tickets to channels on the Tickets page of /settings.",
  cantPostPanel: "I couldn't post the panel here. {why}",
  setupUp: "✅ Your ticket panel is up",
  /** A press on `/ticket panel`'s setup card by someone without Manage Server now (as verification's setup card says it). */
  setupNeedsManager: "You need Manage Server to use this setup card. Ask someone who has it.",
  setupUpdated: "✅ The panel here is up to date",
  /** The setup card couldn't be shown again after a step changed Discord (the step is kept). */
  setupSaved: "Saved. I couldn't show the setup card again just now, but nothing needs doing twice.",
  howThread: "Members press a button on it to open a private ticket. It opens as a thread in this channel, and only they and the staff can see it.",
  howChannel: "Members press a button on it to open a private ticket. It opens as a private channel in {category}, and only they and the staff can see it.",
  howChannelTop: "Members press a button on it to open a private ticket. It opens as a private channel at the top of your channel list. Pick a category on the Tickets page of /settings to keep them together.",
  whoAdded: "You'll be added to each new ticket and pinged there. Press a button on the panel to see what members see.",
  whoChannel: "-# New tickets show up in {channel}. Pinged for them: {people}.",
  warnThreads: "⚠️ Members can't write in threads here. In this channel's settings, allow Send Messages in Threads for @everyone, or members won't be able to answer in their tickets.",
  rolesAsk: "**Want others to help?** Pick your staff roles.",
  rolesNone: "Until you do, only {who} can handle tickets.",
  rolesSome: "They can join, claim and close tickets.",
  rolesTip: "-# Tip: a staff channel lets them see new tickets. Press Make one for me.",
  rolesPick: "Pick your staff roles",
  channelAsk: "**Want a staff channel?** Staff see every new ticket there, with a button to join it. It helps once more than one person answers.",
  channelNow: "Now: {channel}.",
  channelPick: "Pick a staff-only channel",
  makeOne: "Make one for me",
  faqAsk: "**Want the AI to answer simple questions?** Add your FAQ, and the AI answers from it before a person does.",
  faqHas: "Your FAQ has {n} characters.",
  faqAlso: "It also reads {channel}.",
  faqHelpdesk: "**Your FAQ is the help desk's notes ({n}).** Add more with the help desk's note command.",
  faqAdd: "Add your FAQ",
  faqReplace: "Replace your FAQ",
  // The setup card's AI line, in parts: shown only while the AI is on.
  aiRead: "The AI reads new tickets to sort them by how urgent they are.",
  aiClosed: "When a ticket closes, it also reads the whole ticket, staff notes included, to write a short summary for the staff.",
  aiAnswers: "It answers members' questions only once you add a FAQ.",
  aiAnswersHelpdesk: "It answers members' questions from the help desk's notes.",
  aiTurnOff: "You can turn it off on the Tickets page of /settings, with the rest of the settings.",
  everyoneSees: "⚠️ Everyone can see {channel}, so they'd see each ticket's details there. Pick a staff-only channel, or press Make one for me.",
  useAnyway: "Use it anyway",
  cantPostStaff: "I can't post in {channel}. Add me to that channel, or press Make one for me.",
  made: "Made {channel}. Only staff can see it.",
  madeAlone: "Made {channel}. Only you can see it for now. Pick staff roles above and they'll be let in.",
  staffChannelAlready: "The staff channel is {channel} already, so I didn't make another.",
  staffTopic: "New tickets show up here. Only staff can see this channel.",
  accessProblem: "I couldn't change who can see {channel}. {why} Give my role Manage Roles and Manage Channels there, or change it by hand.",
  faqSaved: "Saved. Your FAQ has {n} characters.",
  faqCleared: "Your FAQ is cleared. The AI only sorts tickets now.",
  roleUnpingable: "⚠️ {role} can't be pinged yet, because the server doesn't let anyone mention it. In Server Settings, open Roles, pick it, and turn on Allow anyone to @mention this role.",

  // The panel, and opening
  typeLine: "{emoji} **{name}** · {description}",
  pickType: "What is your ticket about?",
  fillText: "Answer a few questions to open your ticket.",
  fillButton: "Fill in the form",
  openTitle: "Open a ticket",
  openText: "What is it about?",
  notSetUp: "Tickets aren't set up here yet. Ask the staff to post the ticket panel.",
  typeGone: "That kind of ticket isn't offered any more. Pick another one from the panel.",
  hasOpen: "You already have a {type} ticket open. Go to {where}.",
  addedToOpen: "You already have a {type} ticket open, so I added your question to it. Go to {where}.",
  burst: "A lot of tickets are opening right now. Please try again in a few minutes.",
  burstProblem: "More than 20 tickets opened in 10 minutes, so I paused new ones for a bit. If this is a raid, lock the panel's channel.",
  notMember: "You need to be in {server} to open a ticket there.",
  blocked: "You can't open tickets on this server. If you think that's a mistake, ask a staff member.",
  needsRole: "Only members with the right role can open a {type} ticket.",
  raid: "Tickets are paused for new members for a little while. Please try again later.",
  cooldown: "You just opened a ticket. You can open another {when}.",
  copyBack: "Here's what you wrote, so you can copy it.",
  noPermission: "I couldn't open your ticket, because I'm missing a permission in {channel}. Please tell a staff member about it.",
  tooMany: "I couldn't open your ticket, because this server has too many ticket channels. Please tell a staff member about it.",
  busy: "Discord is busy right now, so I couldn't open your ticket. Please press the button again in a minute.",
  failAlert: "⚠️ {user} couldn't open a {type} ticket. {fix}",
  fixPermission: "I need {permission} in {channel} to open tickets. Give my role that permission there.",
  fixNotText: "Private threads can only be made in text channels. Move the panel.",
  fixChannels: "I need Manage Channels and Manage Roles to make ticket channels.",
  fixFull: "Your ticket categories are full. Close or delete old ticket channels, or switch to threads.",
  overflow: "{category} is full, so new ticket channels go in {overflow}.",
  cantWrite: "⚠️ {people}, {user} can't write here, because members can't send messages in threads in {channel}. Allow Send Messages in Threads there for @everyone.",
  opened: "Your ticket is open. Go to {channel}.",
  waiting: "🔔 {people}, a new ticket is waiting.",
  channelTopic: "{type} ticket for {name}.",
  tooBig: "Couldn't keep this file here. Please post it in this ticket.",

  // The welcome card
  welcomeTitle: "{emoji} {name} ticket #{number}",
  welcomeEmpty: "Thanks for opening a ticket, {user}. Tell us what you need here, and add screenshots if they help. A staff member will answer soon.",
  welcomeAnswers: "Thanks, {user}. Here's what you told us. A staff member will answer soon, and you can add more here.",
  timedOut: "-# You can't write here while you're timed out, but you'll see our answer here.",
  waitingSince: "⏳ Waiting for the staff since {since}.",
  checkingFaq: "🤖 Checking our FAQ for an answer. A person can still help if you need one.",
  helping: "🙋 {staff} is helping you.",
  closesUnless: "⏳ This ticket closes {when} unless someone writes.",
  closedAt: "🔒 Closed {when}.",
  privateLine: "Only you and the staff can see this ticket.",
  claim: "Claim",
  unclaim: "Unclaim",
  close: "Close",

  // The staff card
  staffTitle: "{emoji} {name} #{number} · {priority}",
  openedBy: "Opened by {user} {when}. Go to {channel}.",
  staffWaiting: "⏳ Waiting for staff since {since}.",
  staffAi: "🤖 The AI is answering from the FAQ. You'll be pinged if the member needs a person.",
  answered: "💬 Answered. Waiting for {user} since {since}.",
  hasItLine: "🙋 {staff} has it.",
  staffCloses: "⏳ Closes {when} unless someone writes.",
  notesTitle: "**📝 Notes**",
  noteLine: "{name}: {note} {when}",
  notesMore: "-# {n} more in the transcript.",
  ownerPinged: "-# Nobody asked to be pinged for {type} tickets, so the owner was. Press Ping me to get these pings yourself.",
  pingMe: "Ping me",
  join: "Join",
  note: "Note",
  move: "Move",
  priorityPick: "Priority: {current}",
  setByAi: "Set by the AI",
  aiOff: "The AI is off for now because this bot is out of AI. It tries again every hour.",
  closedTitle: "🔒 {name} #{number} · closed",
  closedBy: "Closed by {user} {when}. Took {took}.",
  closedByTimer: "Closed {when}. Took {took}.",
  reason: "Reason: {reason}",
  outcome: "Outcome: {outcome}.",
  rated: "Rated {stars} by {user}.",
  summary: "Summary: {summary}",
  transcriptIn: "-# Transcript in {channel}.",
  reopen: "Reopen",
  firstTitle: "🎫 New tickets show up here",
  firstText: "Each one gets a card with buttons to join it, claim it and close it.",
  firstPress: "Press Ping me to be pinged for every new ticket you can handle. Press it again to stop.",
  firstTip: "Tip: set this channel's notifications to All Messages to hear about every ticket without a ping.",
  pingMeLong: "Ping me for new tickets",
  stopPings: "Stop pinging me",

  // The AI
  needsPerson: "🔔 {people}, {type} #{number} needs a person.",
  aiTitle: "### 🤖 From our FAQ",
  aiAsk: "Did that answer your question?",
  solved: "Yes, close my ticket",
  human: "I need a person",
  aiDisclaimer: "This answer was written by AI from the server's FAQ, and it can be wrong.",
  onlyOpener: "Only the person who opened this ticket can answer that.",
  solvedReason: "Solved by the FAQ answer.",
  humanOk: "Okay. I've let the staff know, and someone will be with you soon.",
  maxAnswers: "I'll get a person to help with this. Someone will be with you soon.",

  // Staff actions
  onlyStaff: "Only the staff can do that.",
  timedOutStaff: "You're timed out in this server, so you can't do that until it ends.",
  onlyStaffJoin: "Only the staff can join tickets.",
  onlyStaffClaim: "Only the staff can claim tickets.",
  ticketClosed: "This ticket is closed.",
  ticketGone: "I can't find this ticket any more.",
  offerPing: "Want a ping for every new ticket?",
  joined: "You're in. Go to {channel}.",
  alreadyIn: "You're already in this ticket. Go to {channel}.",
  canSee: "You can already see this ticket. Go to {channel}.",
  helpingNow: "🙋 {opener}, {staff} is helping you now.",
  hasIt: "{staff} has this ticket already.",
  takeOver: "Take it over",
  tookOver: "↪️ {old}, {staff} took over {type} #{number}.",
  yours: "Done. It's yours now.",
  unclaimed: "Unclaimed. It's back with the whole team.",
  noteSaved: "Note saved. Only staff see it.",
  moveTitle: "Move #{number}",
  movePick: "Move it to another type",
  moved: "This ticket was moved to {type}. The right team will help.",
  movedPing: "↪️ {old} #{number} was moved to {type}. 🔔 {people}",
  movedAnswer: "Moved to {type}.",
  movedKeepsName: "Moved. Discord only lets me rename it twice in 10 minutes, so its name stays for now.",
  ticketStaff: "Ticket staff",
  closedPrivately: "Closed.",
  asked: "Asked. It closes by itself {when} if nobody writes.",
  staffWord: "Staff",
  someone: "Someone",
  added: "➕ {user} was added to this ticket by {by}.",
  removed: "➖ {user} was taken out of this ticket by {by}.",
  isOpener: "That's who opened this ticket. Close it instead.",
  botMember: "Bots can't be added to tickets.",
  outside: "Use this inside an open ticket.",
  cantAdd: "I couldn't add {user}. They can't see {channel}, where this ticket's thread is.",
  cantAddOther: "I couldn't do that. {why}",

  // Reminders and quiet tickets
  remindTeam: "⏰ {type} #{number} has waited {wait} for an answer. 🔔 {people}",
  remindClaimer: "⏰ {staff}, {type} #{number} has waited {wait} for your answer.",
  remindTeamIn: "⏰ {people}, this ticket has waited {wait} for an answer.",
  remindClaimerIn: "⏰ {staff}, this ticket has waited {wait} for your answer.",
  askStaff: "{opener}, {staff} thinks this is sorted. Is it okay to close this ticket? It closes by itself {when} if nobody writes.",
  askQuiet: "{opener}, this ticket has been quiet for {wait}. Is there anything else we can help with? If not, it closes by itself {when}.",
  yesClose: "Yes, close it",
  stillNeed: "I still need help",
  saidSorted: "{opener} said it's sorted.",
  staysOpen: "Okay. It stays open, and the staff will be with you.",
  quietReason: "Closed because nobody wrote for {wait}.",
  leftReason: "Closed because {user} left the server.",
  deletedReason: "The ticket's thread was deleted.",

  // Closing, rating, reopening
  mayNotClose: "Only the staff or the person who opened this ticket can close it.",
  alreadyClosed: "This ticket is already closed.",
  closedCard: "🔒 Ticket closed",
  closedByReason: "Closed by {user}. Reason: {reason}",
  closedByOnly: "Closed by {user}.",
  rateAsk: "**How did we do?** Your rating helps the staff.",
  getCopy: "Get a copy",
  window: "You can reopen this ticket or get a copy until {when}.",
  closedLast: "Closed {when}.",
  onlyOpenerRate: "Only the person who opened this ticket can rate it.",
  thanksRating: "Thanks for rating it {stars}.",
  addComment: "Add a comment",
  commentSaved: "Thanks. The staff will see your comment.",
  reopened: "🔓 {user} reopened this ticket.",
  reopenedPing: "🔓 {people}, {type} #{number} was reopened by {user}.",
  reopenedPrivately: "Reopened. Go to {channel}.",
  noMoreReopens: "This ticket can't be reopened again. Open a new one from the panel.",
  noReopenGone: "This ticket's thread or channel was deleted, so it can't be reopened.",
  closedForGood: "This ticket is closed for good. Open a new one from the panel.",
  copyHere: "Here's a copy of your ticket.",
  copyGone: "This ticket's messages are gone, so I can't make a copy. Ask the staff if you need one.",
  copyWait: "You can get another copy {when}.",
  logTitle: "🗂️ {type} #{number} closed",
  logOpened: "Opened by {opener} {when}. Closed by {by} after {took}.",
  logStats: "First answer after {first}. {count} messages.",
  logNoAnswer: "No first answer. {count} messages.",
  logLink: "-# Open the ticket: {channel}",

  // The queue and stats (/ticket queue)
  onlyStaffQueue: "Only the staff can see the ticket queue.",
  queueTitle: "Open tickets ({n})",
  queueNone: "No tickets are open.",
  queueLine: "{dot} **#{number} {type}** · {name} · {state} · {channel}",
  stateWaiting: "waiting {wait}",
  stateAnswered: "answered, waiting for {name}",
  stateCloses: "closes {when}",
  stateHasIt: "{staff} has it",
  stats: "Stats",
  pingOn: "You'll be pinged for new {types} tickets. Press the button again to stop.",
  pingOff: "You won't be pinged any more.",
  pingOffOwner: "You won't be pinged any more. Nobody else is pinged for {types} tickets, so the server's owner will be.",
  noTypes: "You aren't on the staff for any ticket type yet.",
  statsTitle: "Tickets in the last {days} days",
  statsAll: "Tickets of all time",
  statsCounts: "**{opened}** opened · **{closed}** closed · **{open}** open now",
  statsFirst: "Half got a first answer within **{half}**, and nine in ten within **{most}**.",
  statsNoFirst: "No first answers yet.",
  statsClose: "Half were closed within **{half}**.",
  statsRating: "Rating **{avg}** ★ from {n}.",
  statsNoRating: "No ratings yet.",
  statsAi: "The AI solved **{n}** of {all} by itself.",
  statsStaff: "### Staff",
  staffLine: "{staff} · helped with {helped} · closed {closed}{stars}",
  days7: "7 days",
  days30: "30 days",
  allTime: "All time",
  back: "Back",

  // The help desk's hand-off ("Ask the staff"), and the FAQ
  handoffHeading: "From the help desk",
  handoffQuestion: "Their question",
  handoffAnswer: "The help desk said",
  faqProblem: "I can't read {channel}. Add me to that channel, or add your FAQ with {command}.",

  // The Tickets page of /settings
  pagePanels: "Panels: {panels}.",
  pageFaq: "FAQ: {faq}.",
  pageFaqTyped: "{n} characters typed in",
  pagePinged: "Pinged for new tickets: {people}.",
  pageOpen: "Open now: {n}.",
} as const;

/**
 * The dashboard page's words that come from its handlers (page.tsx holds the fixed labels): lines true for one ticket,
 * what a press did, and why not. Plain text: no mentions, channel links, timestamps or slash-command pills, as a page
 * shows none. `wait` and `left` are span()'s words ("2 hours"), `name` a member's cleaned name.
 */
export const PAGE = {
  everyType: "Every type",
  roleWord: "role",
  channelWord: "channel",
  // The top and the tabs on a new server
  // The fourth tile: the ticket waiting on staff the longest
  nobodyWaiting: "Nobody",
  longestHint: (n: number) => `Ticket #${n}`,
  startLine: "No panel is posted yet. Post one under Settings so members can open tickets.",
  statsStart: "Stats start with the first ticket.",

  // A row's "Where it stands" and its tone, and the window's longer line
  stands: {
    staff: (wait: string) => `Waiting ${wait}`,
    ai: "The AI is answering",
    member: (wait: string) => `Answered ${wait} ago`,
    closing: (left: string) => `Closes in ${left}`,
    closingNow: "Closing now",
    closed: (ago: string) => `Closed ${ago} ago`,
  },
  standsLine: {
    staff: (wait: string) => `Waiting on staff for ${wait}.`,
    ai: "The AI is answering from the FAQ. Staff are pinged if the member needs a person.",
    member: (name: string, wait: string) => `Answered. Waiting on ${name} for ${wait}.`,
    closing: (left: string) => `They were asked if it can close. It closes by itself in ${left} unless someone writes.`,
    closingNow: "They were asked if it can close. It closes by itself any moment now unless someone writes.",
    closed: (ago: string) => `Closed ${ago} ago.`,
  },
  priority: ["Low", "Normal", "High", "Urgent"] as const,
  typeRemoved: (name: string) => `${name} (type removed)`,
  stars: (n: number) => `${"★".repeat(n)}${"☆".repeat(5 - n)}`,

  // The ticket's window
  firstAfter: (wait: string) => `After ${wait}`,
  noFirstYet: "None yet",
  noFirst: "Nobody answered",
  nobodyYet: "Nobody yet",
  gone: "Its thread or channel was deleted by hand, so it was closed. It can't be opened in Discord.",
  channelDeleted: "Its channel was deleted after it closed, as Delete closed channels after says.",
  files: (n: number) => n === 1 ? "1 file came with the form. It's on the ticket's first message." : `${n} files came with the form. They're on the ticket's first message.`,
  tooBig: (n: number) => n === 1 ? "1 file was too big to keep." : `${n} files were too big to keep.`,
  rating: (n: number) => `${"★".repeat(n)}${"☆".repeat(5 - n)}, ${n} of 5`,
  notesOrder: "Oldest first.",
  notesMore: (shown: number, all: number) => `The newest ${shown} of its ${all} notes, oldest first.`,
  /** One's own ticket keeps its staff notes (and the AI's summary, made from them) from them, as the cards do. */
  notesHidden: { opener: "You opened this ticket, so its staff notes don't show to you.", added: "You were added to this ticket, so its staff notes don't show to you." },
  notAsked: "Not asked, because they left the server.",
  noTranscriptOff: "Transcripts are off, so none was kept.",
  noTranscriptPlace: "No transcript was kept, because there's no Transcripts or staff channel.",
  noTranscriptYet: "No transcript yet.",
  /** `n` read of the newest 50: under 50 that's all of them. */
  messages: (n: number) => !n ? "No messages yet." : n === 1 ? "1 message." : n < 50 ? `${n} messages, oldest first.` : `The newest ${n} messages, oldest first.`,
  messagesGone: "Its thread or channel is gone, so its messages can't be read here. The transcript has them, if one was kept.",
  messagesCant: "The bot can't read this ticket's messages. Check it can still see the thread or channel.",
  card: "(a card)",
  someone: "someone",
  staffWord: "Staff",
  botWord: "Bot",
  attached: (n: number) => n === 1 ? "Sent 1 file." : `Sent ${n} files.`,
  role: { opener: "Opened it", added: "Added" },
  /** A staff member's line in People: "Staff. Has it, joined and wrote in it." (`had it` once it's closed). */
  staffRole: { has: "has it", had: "had it", joined: "joined", helper: "wrote in it" },
  staffLine: (did: string) => `Staff. ${did}.`,
  // Their other tickets: how many, and each one's line
  othersLine: (open: number, closed: number) =>
    `${[open ? `${open} open` : "", closed ? `${closed} closed` : ""].filter(Boolean).join(" and ")}${open + closed > 1 ? ", newest first" : ""}.`,
  opened: (ago: string) => `Opened ${ago} ago`,
  closeNow: "Close it now",
  closeAsk: (wait: string) => `Ask them first. It closes by itself in ${wait} if nobody writes.`,
  closeLine: (window: string, rate: boolean) => `${rate ? "They can rate it, reopen it or get a copy" : "They can reopen it or get a copy"} for ${window} after.`,
  /** `left`: the reopens still allowed after this one. */
  reopenLine: (left: number) => left ? `After this, it can be reopened ${left === 1 ? "once more" : `${left} more times`}.` : "This is the last time it can be reopened.",
  takeLine: "Whoever has it now is told in the staff channel.",
  takeLineQuiet: "Whoever has it now isn't told, as there's no staff channel.",

  // Why a button is missing (one line)
  notStaff: (type: string) => `You can read this ticket. Only ${type} staff can handle it. Add yourself under Settings.`,
  timedOut: "You're timed out in this server, so you can't handle tickets until it ends.",
  own: (type: string, open: boolean) => `You opened this ticket, so you can ${open ? "close" : "reopen"} it, as in Discord. Only ${type} staff can handle the rest.`,
  closedForGood: "It's closed for good. They can open a new one from the panel.",

  // What a press did
  done: {
    joined: "You're in. Open the ticket in Discord to answer.",
    alreadyIn: "You're in this ticket already.",
    canSee: "You can see this ticket already.",
    claimed: "Claimed. It's yours now. You're in the ticket, and the member is told.",
    yours: "Done. It's yours now.",
    unclaimed: "Unclaimed. It's back with the whole team.",
    noteSaved: "Note saved. Only staff see it.",
    priority: (name: string) => `Priority set to ${name}.`,
    moved: (type: string) => `Moved to ${type}.`,
    movedAlready: (type: string) => `It's a ${type} ticket already.`,
    movedKeepsName: "Moved. Discord only lets the bot rename it twice in 10 minutes, so its name stays for now.",
    closed: "Closed.",
    asked: (wait: string) => `Asked. It closes by itself in ${wait} if nobody writes.`,
    reopened: "Reopened. It waits on staff again.",
    added: "Added. They can see the ticket now.",
    removed: "Taken out. They can't see the ticket any more.",
    pingOn: (types: string) => `You'll be pinged for new ${types} tickets.`,
    pingOff: "You won't be pinged any more.",
    pingOffOwner: (types: string) => `You won't be pinged any more. Nobody else is pinged for ${types} tickets, so the server's owner will be.`,
    team: (type: string) => `Saved. Those roles handle ${type} tickets now.`,
    teamStaff: (type: string) => `Saved. Ticket staff handle ${type} tickets now.`,
    posted: "Posted the panel.",
    updated: "Updated the panel.",
    postedThreads: "Posted. Members can't write in threads in that channel yet, so allow Send Messages in Threads there for @everyone.",
    faqSaved: (n: string) => `Saved. Your FAQ has ${n} characters.`,
    faqCleared: "Saved. Your FAQ is empty, so the AI only sorts tickets now.",
    saved: (labels: string) => `${labels} saved.`,
    nothing: "Nothing changed.",
  },

  // Why not: plain words, each ending with what to do next
  refusal: {
    gone: "That ticket isn't here any more. Reload the page.",
    staff: (type: string) => `Only ${type} staff can handle this ticket. Add yourself under Settings.`,
    timedOut: "You're timed out in this server, so you can't do that until it ends.",
    closed: "This ticket is closed now. Reload the page.",
    open: "This ticket is open again. Reload the page.",
    alreadyClosed: "This ticket is already closed.",
    hasIt: "Someone else has this ticket now. Press Take it over if you need it.",
    yoursAlready: "It's yours already.",
    nobodyHasIt: "Nobody has this ticket now. Reload the page.",
    samePriority: "It has that priority already.",
    pickType: "Pick another type to move it to.",
    askedAlready: "They were asked already. It closes by itself unless someone writes.",
    closedForGood: "This ticket is closed for good. They can open a new one from the panel.",
    noReopenGone: "Its thread or channel was deleted, so it can't be reopened.",
    noMoreReopens: "It was reopened 3 times already, so it can't be reopened again. They can open a new one.",
    writeNote: "Write the note first.",
    bot: "Bots can't be added to tickets.",
    isOpener: "That's who opened this ticket. Close it instead.",
    notInServer: "They aren't in this server. Pick someone who is.",
    inAlready: "They're in this ticket already.",
    notIn: "They aren't in this ticket. Reload the page.",
    cantAddThread: "The bot couldn't add them, because they can't see the channel this ticket's thread is in. Let them see it first.",
    cantChange: "The bot couldn't do that. Check it can manage threads and channels there, then try again.",
    noTypes: "You aren't on the staff for any ticket type. Add one of your roles under Who handles tickets first.",
    typeGone: "That ticket type isn't in this bot any more. Reload the page.",
    panelGone: "That panel isn't posted there any more. Post it again.",
    notText: "Private threads can only be made in a text channel. Pick a text channel, or switch tickets to private channels.",
    cantPost: "The bot couldn't post there. Add it to that channel, then try again.",
    helpdesk: "The help desk's notes are this bot's FAQ. Add notes with the help desk instead.",
    faqHidden: "You can't read that channel's messages, so the bot won't read them for you. Pick a channel you can read.",
    faqUnchecked: "The bot couldn't check that you can read that channel, so it won't read it for you. Pick it in /settings in Discord instead.",
    hidden: "That setting isn't used in this server. Reload the page.",
    busy: "Discord is busy right now. Try again in a minute.",
    reload: "This page changed. Reload it and try again.",
  },

  // Needs fixing: tickets' own words by the problem's kind and purpose, never Discord's or the host's (only core's own
  // words for a post the bot isn't added to, may not post in, can't see, or whose channel is gone)
  problem: {
    staff: "The bot couldn't post in the staff channel. Check it can see the channel and send messages there, or pick another one under Who handles tickets.",
    remind: "The bot couldn't post a reminder in the staff channel. Check it can see the channel and send messages there.",
    panel: "The bot couldn't post a panel in the channel. Check it can see the channel and send messages there, then post it again.",
    transcript: "The bot couldn't post a transcript in the channel. Check it can send messages and files there.",
    faq: "The bot can't read the FAQ channel. Add it to that channel, or type your FAQ under Your FAQ instead.",
    threads: "Members can't write in threads in the panel's channel. Allow Send Messages in Threads there for @everyone.",
    overflow: "The tickets category is full, so new ticket channels go in a new category. Delete old ticket channels to make room.",
    burst: "Lots of tickets opened at once, so new ones are paused for a little while. If it's a raid, lock the panel's channel.",
    open: "A ticket couldn't open, because Discord wouldn't let the bot make its thread or channel. Check the bot's permissions where tickets open.",
    delete: "The bot couldn't archive or delete a closed ticket. Give its role Manage Threads and Manage Channels.",
    access: "The bot couldn't change who can see the staff channel. Give its role Manage Roles and Manage Channels there, or change it by hand.",
    move: "The bot couldn't change who can see a moved ticket's channel. Give its role Manage Roles and Manage Channels there, or change it by hand.",
  } as Record<string, string>,
  problemInvalid: "Discord refused a message as the bot wrote it. Ask camel-builder to fix it.",
  problemOther: "Something the bot tried didn't work. Check its permissions in the channel.",

  // The Settings tab
  formLine: (n: number) => n ? `${n === 1 ? "1 question" : `${n} questions`}` : "No form",
  noRoles: "No roles yet",
  sameAsStaff: "Same as Ticket staff",
  panelGone: "A panel this bot doesn't have any more",
  ownerPinged: "The server's owner",
  nobodyPinged: "Nobody. New tickets show up in the staff channel.",
  /** Only the first 3 on a type's ping list are checked here: `people` are those of them pinged now (mentions, or ""), `more` the rest. */
  pingedMore: (people: string, more: number) => people ? `${people} and ${more} more on the list`
    : `The first 3 on the list don't handle these now. ${more} more ${more === 1 ? "is" : "are"} on it.`,
  offers: (types: string) => `Offers ${types}.`,
  pingLine: (types: string) => `You handle ${types} tickets.`,
  noPing: "You aren't on the staff for any ticket type, so there's nothing to ping you for. Add one of your roles under Who handles tickets.",
  pingRoleOff: "This role can't be pinged yet. In Server Settings, open Roles, pick it, and turn on Allow anyone to @mention this role.",
  faqEmpty: "Your FAQ is empty, so the AI only sorts tickets for now. Write it under Your FAQ.",
  helpdesk: (n: number) => `The AI answers from the help desk's notes (${n} now). Add more with the help desk.`,
  aiSolved: (n: string, all: string) => `The AI solved ${n} of ${all} tickets by itself in the last 30 days.`,
  capped: "Answer times and staff lines read the newest 5,000 tickets.",
  periods: { week: "Last 7 days", month: "Last 30 days", all: "All time" },
  ratingCell: (avg: string, n: number) => `${avg} ★ (${n})`,
  noRating: "No ratings",
} as const;

/** Tickets' own forms (each type's is made from its questions). */
export const FORMS = {
  "tickets-close": { title: "Close this ticket", fields: [{ id: "reason", label: "Why are you closing it? (optional)", description: "Everyone in the ticket will see this.", required: false, max: 200 }] },
  "tickets-staff-close": {
    title: "Close ticket", fields: [
      { id: "reason", label: "Reason (they'll see it)", required: false, max: 200 },
      { id: "when", type: "radio", label: "When", options: [{ label: "Close it now", value: "now", default: true }, { label: "Ask them first. It closes by itself in a day if they don't answer.", value: "ask" }] },
    ],
  },
  "tickets-note": { title: "Note for staff", fields: [{ id: "note", label: "Your note", description: "The member never sees this.", style: "paragraph", max: 1000 }] },
  "tickets-rating": { title: "Your rating", fields: [{ id: "comment", label: "Anything you'd like the staff to know?", style: "paragraph", required: false, max: 500 }] },
  "tickets-faq": {
    title: "Your FAQ", fields: [{
      id: "faq", label: "Questions and answers", description: "The AI answers only from this. Write it as you'd tell a new member.", style: "paragraph",
      required: false, max: 4000, placeholder: "Q: How do I get verified? A: Press Verify in #welcome.",
    }],
  },
} satisfies Record<string, Modal>;
