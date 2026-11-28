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
 * true: help requests can ping a role (the Ping a role setting appears). It turns on the manifest's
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
 * The decision lines (0 to 1), starting points for the eval. asks: a help channel's message is a question from here;
 * addressed, below `greeting` it's a greeting. thanks, unhappy: a follow-up. staff: only the staff can do it. offTopic:
 * below this on `topic`. confidence: `answered` must reach the line of How sure before answering. byTitle: a big FAQ's
 * note picked by its title alone. After the answer: refuses (it says it doesn't know) and supported (below it, what it
 * says isn't all in the notes). quote: a stopped answer shows the before-check's best note as written from this
 * confidence.
 */
export const THRESHOLDS = {
  asks: 0.6, greeting: 0.4, thanks: 0.8, unhappy: 0.7, staff: 0.7, offTopic: 0.3,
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
  turnChars: 16_000, answerChars: 1_800, importMessages: 300, fileBytes: 1_000_000, pings: 5, markedQuestions: 200, learnedPerNote: 100,
  termsPerNote: 60, queryTerms: 20, reasks: 2, cooldownMs: 15_000, followUpMs: 30 * 60_000, stepBackMs: 10 * 60_000, lateMs: 2 * 60_000,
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
  changedWhileAnswering: "You changed your message, so ask again and I'll look.",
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
  /** A stale list, card or page pressed after someone else acted (staff.ts workQuestion). */
  handledAlready: "Someone answered or dismissed this question already.",
  noteNeedsTitle: "Write a note title before saving it.",
  answeredWithoutTitle: "Answered. No note was saved, because it had no title.",
  editedMessage: "They edited their message.",
  deletedMessage: "They deleted their message.",
  doneAlready: "This request is done already.",
  claimedAlready: "{staff} is on it already.",

  // Cards in the help requests channel.
  onlyStaffCan: "Only staff can do this.",
  timedOut: "You're timed out in this server, so you can't do that until it ends.",
  pingOn: "I'll ping you for new help requests here. Press Ping me again to stop.",
  pingOff: "Okay, I won't ping you for these any more.",
  requestTitle: "🙋 {name} needs help",
  unansweredTitle: "❓ I couldn't answer {name}",
  someoneInVoice: "Someone in a voice call asked for a person.",
  iSaid: "**I said**",
  iDidntKnow: "I didn't know.",
  askedIn: "-# Asked in {channel} · {time} · [Go to the question]({link})",
  askedPrivately: "-# Asked privately with {ask}.",
  askedThrough: "-# Asked in {channel} · {time}",
  askedInVoice: "-# Asked in a voice call · {time}",
  onIt: "-# {staff} is on it.",
  answeredBy: "-# Answered by {staff}.",
  savedAsNote: "-# Saved as a note.",
  doneBy: "-# Done by {staff}.",
  cardSuperseded: "They asked for a person too, so look for their help request.",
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
  weeklyLine: "• {question} ({times})",
  seeUnanswered: "See unanswered questions",

  // Notes.
  noteSaved: "Saved **{title}**. I'll answer from it from now on.",
  noteCap: `This server has ${LIMITS.notes} notes, the most I keep. Remove some with \`{notes}\` first.`,
  /** Teach on a question asked privately: not saved as a note (they can't be told), or no title written (their words never go in one). */
  privateUnsaved: "They asked privately, so I can't tell them. Tick Save it as a note, or press Dismiss.",
  privateUntitled: "They asked privately, so I won't use their words. Give the note a title of your own, or press Dismiss.",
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
  cantImportStaff: "I can't make notes from {channel}. The staff talk there, and everyone can get the answers I make from notes.",
  hiddenChannel: "-# Only some people can see {channel}, but everyone can get answers made from these notes. Remove any note that isn't for everyone with `{notes}`.",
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
  unansweredItem: "**{question}**\n-# {name} · {time} · asked {times}",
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

/** "#rules" for a channel's name, or "that channel" when it isn't known (the page shows no channel mention). */
const hash = (name: string) => (name ? `#${name}` : "that channel");

/**
 * The dashboard page's words (page.tsx shows its fixed labels; these come from dashboard.ts). Plain sentences for the
 * web: no mentions, no markdown, except `files` and the setup steps (markdown with the commands as pills). English, like COPY.
 */
export const PAGE = {
  // The tiles and the notices above the tabs.
  askedOf: (count: number) => `Of ${count} asked`,
  /** Couldn't answer's tile: how many questions are behind its wordings (short: a phone's tile cuts at about 22). */
  unansweredTimes: (count: number) => (count ? `${times(count)} in 30 days` : "In the last 30 days"),
  /** Said it helped's tile: the week it counts, and the ones who said it didn't (as short). */
  helpedHint: (unhelped: number) => (unhelped ? `${unhelped} didn't, this week` : "This week"),
  writtenOff: "AI answers are off, so I reply with the closest note, word for word.",
  /** Under the AI answers bar while some are left today. */
  written: "After this, I reply with the closest note, word for word.",
  /** The same bar while the bot's AI allowance is used up (its warning tone): `until` in the server's time. */
  paused: (until: string) => `Paused until ${until}, because the bot's AI allowance for today is used. Until then I reply with the closest note, word for word.`,
  /** When a pause ends (midnight UTC) in the server's time zone: "midnight, London time", "7:00 PM, New York time". */
  pausedUntil: (time: string, zone: string) => {
    const at = time === "12:00 AM" ? "midnight" : time;
    return zone === "UTC" || zone === "Etc/UTC" ? `${at} UTC` : `${at}, ${(zone.split("/").pop() ?? zone).replace(/_/g, " ")} time`;
  },
  down: "I can't post in the help requests channel, so my answers don't offer Ask the staff.",
  /** The same, when no problem says why. */
  downUnknown: "I can't post in the help requests channel, so my answers don't offer Ask the staff. Check that I'm added there and can send messages, then press Check again.",
  problem: "Something stopped my posts in the help requests channel.",
  answerProblem: "Something stopped my answers in a channel.",
  /** A problem's line by its kind (core.problems), with its fix: the help desk's own words, never Discord's. The channel shows beside it. */
  problemWhy: (kind: string, purpose: string) => {
    switch (kind) {
      case "not_added": return "I'm not added to the channel. Run /camel add there, then press Check again.";
      case "no_permission": return "My role can't send messages in the channel. Give it Send Messages there, in Edit Channel, then Permissions.";
      case "no_access": return "My role can't see the channel. Give it View Channel there, in Edit Channel, then Permissions.";
      case "gone": return purpose === "answer" ? "The channel was deleted." : "The channel was deleted. Pick another help requests channel in Settings.";
      default: return `${purpose === "answer" ? "Discord turned down one of my answers in the channel." : "Discord turned down my post in the channel."} Check my role's permissions there, in Edit Channel, then Permissions.`;
    }
  },
  /** The setup notice: its first line, then the steps not done yet as a numbered markdown list. */
  setupNone: "I have no notes yet, so I can't answer anything.",
  setupLeft: "A few things are left to set up.",
  setupNotes: "Add notes in the Notes tab, or import a channel like #rules there.",
  /** Markdown: `/camel add` as Discord's command pill. */
  setupHelp: "Pick help channels in Settings, then run </camel add> in each one so I can hear it.",
  setupRequests: "Pick a help requests channel in Settings, so members can reach the staff from my answers.",
  tickets: "Ask the staff opens a ticket here, so most requests are in your tickets. This list has the ones posted in the help requests channel.",

  // The Notes tab.
  notesUnit: (most: number) => `of ${most}`,
  /** Used this week's unit. */
  usedUnit: (notes: number) => `of ${n(notes, "note")}`,
  /** A markdown line: the commands as pills (`</faq import-notes>`). */
  files: (importNotes: string, exportNotes: string) => `To import a .txt or .md file, or download every note, use </${importNotes}> or </${exportNotes}> in Discord.`,
  /** The same, before the bot has run here (a new server's page can't name the commands, which depend on the bot). */
  filesUnnamed: "To import a .txt or .md file, or download every note, use the help desk's import and export commands in Discord.",
  syncedNotes: (count: number) => n(count, "note"),
  source: { staff: "Added by staff", import: "From a channel", file: "From a file", setup: "From setup", tickets: "From tickets" } as Readonly<Record<string, string>>,
  sourceLine: {
    staff: (name: string) => `Added by ${name || "staff"}.`,
    import: "From a channel. It follows its message there.",
    file: (file: string) => `From the file ${file}.`,
    setup: "From the bot's setup.",
    tickets: "From the tickets FAQ.",
  },
  /** The Notes table's mark on a note whose 👎 outnumber its 👍 by 3 or more (`faq notes` shows ⚠️). */
  flagged: "Rated down",
  uses: (uses: number, recent: number, helpful: number, unhelpful: number) =>
    `Used ${times(uses)}, ${recent} in the last 30 days. ${helpful} said it helped and ${unhelpful} said it didn't.`,
  detach: "It came from a synced channel. Saving it here stops it following that message.",
  comesBack: "It came from a synced channel, so it comes back if that message is edited or the channel is imported again.",
  cantUndo: "You can't undo this.",

  // Questions.
  someone: "Someone",
  someoneInVoice: "Someone in a voice call",
  them: "them",
  tag: {
    answered: "AI answered", quoted: "Note word for word", unknown: "Didn't know", unsure: "Not sure", handed: "Passed to staff",
    staffAnswered: "Staff answered", staff: "Only staff can do it", limited: "Over the daily limit", dismissed: "Dismissed",
    removed: "Answer deleted", answering: "Answering",
  } as Readonly<Record<string, string>>,
  rating: { helped: "Helped", unhelped: "Didn't help" },
  timesLine: (count: number) => `Asked ${times(count)} in 30 days.`,
  privately: (ask: string) => `Asked privately with ${ask}.`,
  inVoice: "Asked in a voice call.",
  /** What it said, when it posted nothing: a help channel's question it didn't know stays quiet. */
  quiet: "Nothing. It was asked in a help channel, and I stay quiet there when I don't know.",
  nobody: "Nobody has taken it yet.",
  onIt: (staff: string) => `${staff} is on it.`,
  /**
   * Teach's window: who asked this one (none in a voice call) and, when the wording was asked more than once, how often.
   * Its Tell switch tells this one's asker only, as a card's Teach tells its own question's (the switch's hint says so).
   */
  teachLine: (count: number, name: string) => count > 1
    ? `Asked ${times(count)} like this.${name ? ` This one is ${name}'s, and your` : " Your"} answer covers all ${count}.`
    : name ? `${name} asked this.` : "",
  /** Dismiss's window, when the wording was asked more than once (its confirm says the rest). */
  dismissLine: (count: number) => `The ${count - 1} other ${count - 1 === 1 ? "question" : "questions"} worded like this ${count - 1 === 1 ? "leaves" : "leave"} it too.`,
  tellOld: "It's over 7 days old, so I won't tell them.",
  tellPrivate: "They asked privately, so I can't tell them, and I keep their words out of the note.",
  tellNowhere: "They asked in a voice call, so there's nowhere to tell them.",
  answerPrivate: (ask: string) => `They asked privately with ${ask}, so I can't answer where they asked. Reach them in a ticket or by DM.`,
  answerVoice: "They asked in a voice call, so there's nowhere to post an answer.",
  staffAnsweredAlready: "Staff answered it already. Follow up with them in Discord, then clear the mark.",

  // What a press did.
  done: {
    take: "You're on it.",
    done: "Marked done.",
    doneMarked: "Done. It stays in Waiting while it's marked.",
    check: "Marked. It's in Waiting now.",
    uncheck: "Mark cleared. It's out of Waiting.",
    uncheckRequest: "Mark cleared. It's still waiting as a help request.",
    markCleared: "The mark is cleared.",
    posted: (name: string) => `I posted your answer where ${name} asked, and mentioned them.`,
    postedInReply: "I couldn't post where they asked, so I added your answer to my reply there.",
    notPosted: (name: string) => `I couldn't post your answer where they asked, or add it to my reply. Send it to ${name} yourself.`,
    savedToo: "It's saved as a note too.",
    taught: (title: string) => `Saved ${title}. I'll answer from it from now on.`,
    told: (name: string) => `I told ${name} in their channel.`,
    answeredOnly: "Marked answered.",
    noNote: "No note was saved.",
    notTold: (name: string) => `I couldn't post where ${name} asked, so they weren't told.`,
    dismissed: (count: number) => (count > 1 ? `Dismissed the ${count} questions worded like this.` : "Dismissed."),
    pingOn: "I'll ping you for new help requests.",
    pingOff: "I won't ping you for new help requests any more.",
    noteSaved: (title: string) => `Saved ${title}.`,
    removed: (title: string) => `Removed ${title}. I'll stop answering from it.`,
    added: (count: number, title: string) => (count === 1 ? `Saved ${title}. I'll answer from it from now on.` : `Saved ${count} notes. I'll answer from them from now on.`),
    addedSome: (count: number, left: number) => `Saved ${n(count, "note")}. The server is at its most now, so the other ${left} weren't saved.`,
    saved: "Saved.",
    unchanged: "Nothing changed.",
    unsynced: "I stopped following that channel. Its notes stay.",
    rechecked: "I'll try the channel again next time.",
    imported: (notes: number, messages: number, name: string) => `Made ${n(notes, "note")} from ${n(messages, "message")} in ${hash(name)}. When those messages change, the notes change too.`,
    reimported: (updated: number, added: number, removed: number, name: string) => `Updated ${updated}, added ${added} and removed ${removed} notes from ${hash(name)}.`,
    nothingUsable: (name: string) => `I found nothing to make notes from in ${hash(name)}.`,
    skipped: (count: number) => `I skipped ${n(count, "message")} by other people.`,
    pictures: (count: number) => `${count === 1 ? "1 message was" : `${count} messages were`} only pictures.`,
    hidden: "Only some people can see that channel, but everyone can get these answers.",
    more: "I'm still reading. The rest will be there in a minute or two.",
    full: (most: number) => `This server has ${most} notes, the most I keep.`,
  },

  // Saying no: what to do next, in at most 200 characters.
  refusal: {
    gone: "That question isn't here any more. Reload the page.",
    checksFull: "Too many questions are marked already. Clear some first.",
    answering: "The AI is still answering it. Try again in a moment.",
    checkOld: "It's older than 30 days, so it can't be marked.",
    answeredAlready: "This question was answered already.",
    leftWaiting: "It isn't in Waiting any more.",
    noteGone: "That note isn't here any more. Reload the page.",
    reload: "This page changed. Reload it and try again.",
    staff: "Only staff can do this.",
    timedOut: COPY.timedOut,
    claimed: (name: string) => `${name} is on it already.`,
    doneAlready: "This request is done already.",
    handled: "Someone answered or dismissed this question already.",
    writeAnswer: "Write your answer first.",
    nothingToDo: "Tick Save it as a note, or tell the person who asked. To drop the question, press Dismiss.",
    privateUnsaved: "They asked privately, so I can't tell them. Turn on Save it as a note, or press Dismiss.",
    privateUntitled: "They asked privately, so I won't use their words. Give the note a title of your own, or press Dismiss.",
    cantSeeChannel: "You can't read that channel in Discord, so I won't read it for you.",
    cantCheckChannel: "I couldn't check that you can read that channel. Make sure I'm added there with /camel add, then try again.",
    cap: (most: number) => `This server has ${most} notes, the most I keep. Remove some in the Notes tab first.`,
    writeNote: "Give each note a question or topic and an answer.",
    noNotes: "Add a note first.",
    alsoTooLong: "Other ways people ask can be 300 characters in all. Remove a few.",
    staffChannel: "I can't make notes from the help requests channel. The staff talk there, and everyone can get the answers I make from notes.",
    cantRead: (name: string) => `I can't read ${hash(name)} yet. Run /camel add there to add me, then try again.`,
    notSynced: "That channel isn't synced any more. Reload the page.",
    busy: COPY.busy,
    number: (label: string) => `Write a number for ${label}.`,
    zone: "I don't know that time zone. Write one like Europe/London or America/New_York.",
    roles: "Those staff roles didn't save. Pick them again, then save.",
    /** Verification's Verified role picked as a staff role (verification's page refuses it in the same words). */
    verifiedStaff: "Staff roles can't include the Verified role, or everyone who verifies would count as staff. Pick staff roles of their own. Nothing was saved.",
    /** A help channel the person can't read in Discord: the help desk would show them what people ask there. */
    cantSeeHelpChannel: "You can't read one of those channels in Discord, so you can't make it a help channel. Ask someone who can read it.",
  },
} as const;
