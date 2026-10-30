// The help desk's code defaults: what the owner decides through camel-builder. What a server's staff change themselves
// (help channels, the help requests channel, how sure it must be) is in settings.ts. README.md says what to change where.

/** One note every server starts with. */
export interface StarterNote {
  /** The question or topic, 100 characters at most. */
  title: string;
  /** The answer, as the staff would write it: 1,500 characters at most. */
  body: string;
  /** Other ways people ask, comma-separated ("verify, verification, member role"). */
  also?: string;
}

/**
 * Notes every server starts with, added the first time the bot is used there. camel-builder writes them from what the
 * owner said about the server ("we're open 9 to 5 UTC"), or asks for the five questions members ask most.
 */
export const STARTER_NOTES: readonly StarterNote[] = [];

/**
 * What it answers from (founder decision: notes only). "notes": only the server's notes, checked before and after.
 * "general": the notes, then what it knows in general when they don't cover it (its footer says so, no after-check).
 * Switch it only when the owner asks.
 */
export const SOURCE: "notes" | "general" = "notes";

/** Written answers a server gets a day, before it answers with notes as written (founder decision). The setting's default. */
export const DAILY_ANSWERS = 300;

/** One line added to the agent's instructions: "Speak as Mochi, a cheerful cat. Short and warm." */
export const PERSONA = "";

/** true: it only answers when addressed. Other messages then never reach it, and Help channels leave /settings. */
export const ADDRESSED_ONLY = false;

/** The ticket type Ask the staff opens when the bot has tickets ("support"); null: the help requests channel. */
export const TICKETS_TYPE: string | null = null;

/**
 * true: help requests and safety alerts can ping a role (the Ping a role setting appears). It turns on the manifest's
 * `mentionRoles`, which makes every module's role mentions ping, so it's off until the owner asks for role pings. On,
 * the help desk strips role mentions from everything it posts but that one ping. Staff can always use Ping me instead.
 */
export const ROLE_PINGS: boolean = false;

/**
 * true when another module chats (the AI character): the help desk then keeps help channels only, leaves chat,
 * greetings and mentions elsewhere to it, and Answer when mentioned starts off.
 */
export const CHAT_MODULE = false;

/**
 * Whose messages an import reads. "trusted": the server's owner, bots, the person importing, staff who imported that
 * channel before, and people with a staff role. "anyone": everyone's.
 */
export const IMPORT_FROM: "trusted" | "anyone" = "trusted";

/**
 * The decision lines (0 to 1), starting points for the eval. danger: the safety reply. asks: a help channel's message
 * is a question from here; addressed, below `greeting` it's a greeting. thanks, unhappy: a follow-up. staff: only the
 * staff can do it. offTopic: below this on `topic`. confidence: `answered` must reach the line of How sure before
 * answering. byTitle: a big FAQ's note picked by its title alone. After the answer: refuses (it says it doesn't know)
 * and supported (below it, what it says isn't all in the notes). quote: a stopped answer shows the before-check's best
 * note as written from this confidence.
 */
export const THRESHOLDS = {
  danger: 0.75, asks: 0.6, greeting: 0.4, thanks: 0.8, unhappy: 0.7, staff: 0.7, offTopic: 0.3,
  confidence: { careful: 0.85, balanced: 0.7, eager: 0.55 },
  byTitle: 0.6, refuses: 0.7, supported: 0.6, quote: 0.7,
} as const;

/**
 * Sizes, counts and times. notes: a server's most (a choice takes 255 options, so every title fits the check).
 * wholeFaq: a FAQ up to this many characters goes to the check whole; a bigger one sends its `searchNotes` best notes
 * in full. checksPerPerson and checksPerServer: checks a day. waiting: questions in line for a turn, bot-wide (past
 * it, the note as written or "I don't know"). pings: people on the ping list mentioned on a card. stepBackMs: how
 * long it waits once someone else replied to the asker. lateMs: a turn that never ended is tidied after this.
 */
export const LIMITS = {
  notes: 250, noteChars: 1_500, wholeFaq: 24_000, searchNotes: 12, checksPerPerson: 40, checksPerServer: 3_000, waiting: 50,
  turnChars: 16_000, answerChars: 1_800, importMessages: 300, fileBytes: 1_000_000, pings: 5, learnedPerNote: 100,
  termsPerNote: 60, queryTerms: 20, cooldownMs: 15_000, followUpMs: 30 * 60_000, stepBackMs: 10 * 60_000, lateMs: 2 * 60_000,
  drainMs: 60_000, handoffMs: 15 * 60_000, tellMs: 7 * 86_400_000, keepMs: 30 * 86_400_000, daysKept: 180,
} as const;

/** "1 note", "3 notes". */
const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** "1 time", "3 times": fills `{times}`. */
export const times = (count: number) => n(count, "time");

/**
 * Every fixed text people see, in one place (English; translate here for another language). `{name}` fills in; an
 * entry with a count is a function. `{note}`, `{notes}`, `{import}` and `{ask}` are the help desk's commands as people
 * type them in this bot ("/notes" alone, "/faq notes" beside other modules: views.ts `named`).
 */
export const COPY = {
  // A posted answer.
  looking: "-# 🔎 Looking through the notes…",
  lookingQueued: "-# 🔎 Looking through the notes… A few questions are ahead of yours.",
  sources: "-# From the notes. {titles}",
  general: "-# Not from this server's notes. I answered from what I know, so double-check it.",
  quoted: "-# This is the note as the staff wrote it.",
  helpedLine: "-# ✅ This helped {name}.",
  unhelpedLine: "-# This didn't help {name}.",
  passedLine: "-# Passed to the staff.",
  helped: "That helped",
  unhelped: "That didn't help",
  askStaff: "Ask the staff",
  staffCanHelp: "The staff can help you.",
  askAStaffMember: "Please ask a staff member.",
  linkRemoved: "(link removed)",
  memberRemoved: "@member",
  roleRemoved: "(role removed)",
  thisServer: "this server",

  // Other replies.
  unknown: "I don't have anything about that in my notes yet.",
  savedForStaff: "-# I've saved your question so the staff can add an answer.",
  notSure: "I'm not sure about this one, so I won't guess.",
  noNotes: "The staff haven't given me any answers for this server yet. I've saved your question for them.",
  onlyStaff: "That's something only the staff can do.",
  onlyStaffButton: "Press the button and I'll pass it on.",
  offTopic: "I can only help with questions about {server}.",
  greeting: "Hi {name}! Ask me anything about {server} and I'll look it up.",
  pictureAlone: "I can't read pictures on their own. Tell me in words what you need, and add the picture if it helps.",
  couldntWrite: "I couldn't write an answer this time.",
  aiPaused: "I can't answer right now.",
  limit: "You've asked a lot of questions today. Ask again tomorrow.",
  limitButton: "Or press the button for the staff.",
  safety: "I'm sorry you're going through this. If you or someone else is in danger right now, please call your local emergency number. A crisis line where you live can also help, any time. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines.",
  safetyTold: "I've told the staff, and someone will check on you.",
  answeringMany: "I'm answering a lot of questions right now. Ask me again in a minute.",

  // Members' buttons.
  thanks: "Thanks for telling me!",
  sorry: "Sorry about that. Ask again in other words, or press Ask the staff and a person will help.",
  sorryNoStaff: "Sorry about that. Ask again in other words, or ask a staff member.",
  onlyAskerRates: "Only {name} can rate this answer. Ask your own question and I'll answer you too.",
  onlyAskerPasses: "Only {name} can pass this question on. Ask your own question and I'll help you too.",
  ticketCard: "A ticket is the quickest way to reach the staff. Your question goes with it.",
  openTicket: "Open a ticket",
  passed: "I've passed your question to the staff. Someone will answer you here.",
  noHelpRequests: "The staff haven't set up help requests yet. Please ask a staff member directly.",
  alreadyPassed: "Your question is with the staff already.",
  gone: "That question isn't here any more.",

  // Cards in the help requests channel.
  onlyStaffCan: "Only staff can do this.",
  pingOn: "I'll ping you for new help requests here. Press Ping me again to stop.",
  pingOff: "Okay, I won't ping you for these any more.",
  requestTitle: "🙋 {name} needs help",
  unansweredTitle: "❓ I couldn't answer {name}",
  safetyTitle: "⚠️ {name} may need help",
  someoneInVoice: "Someone in a voice call asked for a person.",
  iSaid: "**I said**",
  iDidntKnow: "I didn't know.",
  askedIn: "-# Asked in {channel} · {time} · [Go to the question]({link})",
  askedPrivately: "-# Asked privately with {ask}.",
  askedThrough: "-# Asked in {channel} · {time}",
  askedInVoice: "-# Asked in a voice call · {time}",
  safetyIn: "-# In {channel} · [Go to the message]({link})",
  onIt: "-# {staff} is on it.",
  answeredBy: "-# Answered by {staff}.",
  savedAsNote: "-# Saved as a note.",
  doneBy: "-# Done by {staff}.",
  cardSuperseded: "-# They asked for a person too, so look for their help request.",
  dismissedBy: "-# Dismissed by {staff}.",
  take: "I'll take it",
  answer: "Answer",
  done: "Done",
  pingMe: "Ping me",
  dismiss: "Dismiss",
  staffAnswered: "{member}, {staff} answered your question.",
  staffAdded: "{member}, the staff added an answer to your question.",
  staffAnsweredHere: "**{staff} answered your question.**",
  couldntPost: "I couldn't post in {channel}, so I added your answer to my reply there. Here's the link to send them. {link}",
  couldntReach: "I couldn't post your answer in {channel} or add it to my reply there. Please send it to them yourself.",

  // The weekly summary.
  weeklyTitle: "Help desk this week",
  weeklyAnswered: "I answered **{a}** questions. **{h}** people said it helped, and **{u}** said it didn't.",
  weeklyUnknown: "**{k}** questions I couldn't answer. The ones asked most are below.",
  weeklyLine: "• “{question}” ({times})",
  seeUnanswered: "See unanswered questions",

  // Notes.
  noteSaved: "Saved **{title}**. I'll answer from it from now on.",
  noteCap: `This server has ${LIMITS.notes} notes, the most I keep. Remove some with \`{notes}\` first.`,
  notesTitle: "Notes · {n}",
  noNotesYet: "No notes yet.",
  noteLine: "**{number}. {title}** · {source}",
  noteStats: "-# Used {times} · 👍 {helpful} · 👎 {unhelpful}",
  pickNote: "Pick a note to see it",
  notesFooter: "Add one with `{note}`. Import more with `{import}`.",
  noteAlso: "-# Other ways people ask. {also}",
  noteUsed: "-# {source}. Used {times}.",
  formEmpty: "-# The form starts empty. Copy the text above into it and change what you need.",
  fromChannel: "-# This note came from {channel}. Replacing it here stops it following that message.",
  replace: "Replace",
  remove: "Remove",
  removeAsk: "Remove **{title}**? I'll stop answering from it.",
  removeIt: "Remove it",
  keepIt: "Keep it",
  removed: "Removed **{title}**.",
  noteGone: "That note isn't here any more.",
  sourceImport: "from {channel}",
  sourceStaff: "added by {name}",
  sourceSetup: "from the bot's setup",
  sourceFile: "from {file}",
  sourceTickets: "from tickets",
  ruleTitle: "Rule {n}: {words}",

  // Imports and exports.
  imported: (notes: number, messages: number, channel: string) =>
    `Made **${notes}** ${notes === 1 ? "note" : "notes"} from ${n(messages, "message")} in ${channel}. When those messages change, the notes change too.`,
  reimported: "Updated {u}, added {a} and removed {r} notes from {channel}.",
  busy: "Discord is busy right now. Try again in a moment.",
  skipped: (count: number) =>
    `I skipped ${n(count, "message")} by other people. I only use messages by you, the server's owner, bots and staff who imported this channel before. Anyone else on the staff can run this import too.`,
  pictures: (count: number) => `${count === 1 ? "1 message was" : `${count} messages were`} only pictures, which I can't read. Add those with \`{note}\`, or import them as a file.`,
  cantRead: "I can't read {channel} yet. Run `/camel add` in {channel} to add me there, then try again.",
  nothingUsable: "I found nothing to make notes from in {channel}.",
  fileMade: (notes: number, file: string) => `Made **${notes}** ${notes === 1 ? "note" : "notes"} from ${file}.`,
  fileUnchanged: "Nothing changed. Every note in {file} was here already.",
  importMore: "-# There's a lot in it, so I'm still reading. The rest of the notes will be there in a minute or two.",
  fileTypes: "I can only read .txt and .md files.",
  fileTooBig: "That file is too big. Files can be 1 MB at most.",
  fileUnreadable: "I couldn't read that file. Try again in a moment.",
  pickOne: "Pick a channel or a file to import.",
  exported: (count: number) => `Here are all ${n(count, "note")}. Change them and import the file again with \`{import}\`.`,
  exportFile: "help-desk-notes.md",
  alsoAsked: "Also asked as:",

  // The unanswered list.
  unansweredHeading: "Questions I couldn't answer",
  unansweredSub: "-# {n} in the last 30 days. Newest first.",
  unansweredItem: "**“{question}”**\n-# {name} · {time} · asked {times}",
  unansweredEmpty: "Nothing waiting. I answered everything in the last 30 days, or nobody asked.",

  // First-use tips on staff commands' private replies, the first that applies.
  tipNotes: "-# Tip. Import #rules or #faq with `{import}`, or add a note with `{note}`.",
  tipStaffChannel: "-# Tip. Pick a help requests channel in /settings so members can reach the staff from my answers.",
  tipHelpChannel: "-# Tip. Pick a help channel in /settings, and I'll answer the questions asked there that my notes cover.",

  // The /settings page.
  panelNotes: "**Notes** {n}. {sources}.",
  panelNoNotes: "**Notes** None yet. Import #rules with `{import}`, or add one with `{note}`.",
  panelWeek: "**This week** {a} answered · {h} helped · {u} didn't · {k} unanswered",
  panelHear: "-# I only hear channels I'm added to. Run /camel add in each help channel.",
  panelPaused: "-# AI answers are paused until midnight UTC, because the bot's AI allowance for today is used. I'm answering with notes as written.",
  panelRoleMuted: "-# I can't ping {role}, because it doesn't let everyone mention it. In Discord, open the role's settings and turn on \"Allow anyone to @mention this role\".",
  panelRoleMaybe: "-# I can only ping {role} if the role lets everyone mention it. That's \"Allow anyone to @mention this role\" in its settings in Discord.",
  countStaff: "{n} added by staff",
  countChannel: "{n} from {channel}",
  countSetup: "{n} from the bot's setup",
  countFile: "{n} from files",
  countTickets: "{n} from tickets",

  // Tools other modules' agents use.
  toolNothing: "Nothing in the notes matches. Say you don't know.",
  toolPassed: "I've passed it to the staff.",
  toolNoStaff: "The staff haven't set up help requests yet.",
} as const;
