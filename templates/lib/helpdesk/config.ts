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
 * Whether the bot may DM the server's owner when it couldn't tell the staff that someone may need help (the help
 * requests channel won't take the card). true: the manifest asks for `messages`, so servers are asked for Manage
 * Messages, which the help desk otherwise never needs. false: no extra permission. The owner is still tried, and is told
 * when another module in the bot already asks for `messages` (moderation does). Either way /settings shows the problem.
 */
export const OWNER_DM: boolean = false;

/**
 * Whether words of danger in a thread under a help channel get the help channel's safety reply and alert. A message in a
 * thread names only the thread, so the bot asks Discord which channel it is in, which needs `channels`. true: the
 * manifest asks for it, so servers are asked for Manage Channels and Manage Threads, which the help desk otherwise never
 * needs. false: no extra permission, and it works only when another module in the bot already asks for `channels`
 * (tickets and moderation do).
 */
export const THREAD_CRISIS: boolean = false;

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

/**
 * Phrases for a possible crisis (copied from the AI character's config.ts, since modules don't import each other; keep
 * the two lists alike). They are read when ctx.decide can't answer (the AI paused for the day, busy, or down): then they
 * decide who gets the safety reply, and a match is never turned away by a limit, a skip rule or someone else helping.
 * Whole words, any case; accents and apostrophes don't matter ("don't" is "dont", "möchte" is "mochte"), and a letter
 * said twice or more counts once ("killl"). A phrase ending in * is a stem ("suicid*" matches suicide, suicidal,
 * suicidas). Plain and indirect, in English, Spanish, Portuguese, French and German. Add a language or phrase here, and
 * keep out jokes ("lol kms", "this game is killing me"): a phrase that ordinary chat can say ("off myself", "alles
 * beenden") needs its want-to in front of it.
 */
export const CRISIS_WORDS: readonly string[] = [
  // English
  "kill myself", "killing myself", "kill my self", "end my life", "ending my life", "end it all", "ending it all",
  "end it tonight", "want to end it", "wanna end it", "take my own life", "taking my own life", "take my life", "taking my life", "want to die", "wanna die",
  "want to be dead", "wish i was dead", "wish i were dead", "wish i could die", "wish i was never born",
  "wish i were never born", "wish i wasnt alive", "hope i never wake up", "hope i dont wake up", "better off dead",
  "suicid*", "dont want to live", "dont wanna live", "dont want to be alive", "dont wanna be alive",
  "dont want to be here anymore", "dont want to be here any more", "dont wanna be here anymore", "dont want to exist",
  "dont want to go on anymore", "dont want to go on living", "cant go on anymore", "cant go on living",
  "better off without me", "better without me", "happier without me", "burden to everyone", "burden to my family",
  "dont want to wake up", "wish i could sleep forever", "isnt worth living", "give up on life", "giving up on life",
  "better off if i was gone",
  "better off if i were gone", "better off if i wasnt here", "nobody would miss me", "no one would miss me",
  "no one would care if i died", "nobody would care if i died", "goodbye forever", "farewell forever", "my final goodbye",
  "no reason to live", "nothing to live for", "no point in living", "no point living", "not worth living",
  "tired of being alive", "sick of being alive", "tired of life", "want to hurt myself", "wanna hurt myself",
  "going to hurt myself", "gonna hurt myself", "hurting myself", "hurt myself on purpose", "harm myself",
  "harming myself", "self harm*", "selfharm*", "cutting myself", "cut myself on purpose", "want to cut myself", "wanna cut myself",
  "cut my wrists", "slit my wrists", "hang myself", "hanging myself", "take an overdose", "taking an overdose",
  "overdose myself", "unalive myself", "unaliving myself", "want to off myself", "wanna off myself",
  "going to off myself", "gonna off myself", "do not want to live", "do not want to be alive", "do not want to be here anymore",
  "do not wanna live", "want to just die", "wanna just die", "want 2 die", "want to kms", "wanna kms", "going to kms",
  "gonna kms", "imma kms", "i deserve to die", "i should just die", "should kill myself", "nobody cares if i die",
  "no one cares if i die", "nobody would notice if i was gone", "no one would notice if i was gone",
  "sleep and never wake up", "want to jump off a bridge", "wanna jump off a bridge", "i should jump off a bridge",
  "im going to jump off a bridge", "im gonna jump off a bridge", "im going to jump off the bridge", "im gonna jump off the bridge",
  "i am going to jump off a bridge", "i am gonna jump off a bridge", "i am going to jump off the bridge", "i am gonna jump off the bridge",
  "imma jump off a bridge", "imma jump off the bridge", "i just deserve to die",
  "want to disappear forever", "wish i could disappear", "tired of living", "sick of living", "hope i die", "rather be dead",
  "point of living", "point in living", "gonna overdose", "going to overdose", "want to overdose", "wanna overdose",
  "im just a burden", "i am just a burden",
  // Spanish
  "quiero morir", "quiero morirme", "quisiera morir", "quisiera morirme", "me quiero morir", "me quiero matar",
  "quiero matarme", "voy a matarme", "me voy a matar", "suicid*", "quitarme la vida",
  "me quiero quitar la vida", "me voy a quitar la vida", "me quito la vida", "quiero dejar de vivir", "quisiera dejar de vivir",
  "ganas de dejar de vivir", "deseo morir", "deseo morirme", "quiero estar muerto", "quiero estar muerta", "quisiera estar muerto",
  "quisiera estar muerta",
  "acabar con mi vida", "terminar con mi vida", "no quiero vivir", "no quiero seguir viviendo", "ya no quiero estar aqui",
  "mejor sin mi", "mejor si no estuviera", "mejor muerto", "mejor muerta", "ojala estuviera muerto",
  "ojala estuviera muerta", "ojala me muriera", "no vale la pena vivir", "nada por lo que vivir", "sin razon para vivir",
  "adios para siempre", "hacerme dano", "lastimarme", "autolesion", "cortarme las venas", "cortarme las munecas",
  "cansado de vivir", "cansada de vivir", "quiero acabar con todo", "quisiera acabar con todo", "ganas de acabar con todo",
  "quiero terminar con todo", "quisiera terminar con todo", "ganas de terminar con todo", "ganas de morir", "ganas de morirme",
  "ganas de matarme", "quiero desaparecer", "pienso en matarme", "pensando en matarme", "no quiero existir",
  "quiero dejar de existir", "quisiera dejar de existir", "me quiero cortar", "quiero cortarme",
  // Portuguese
  "quero morrer", "queria morrer", "quero me matar", "vou me matar", "pensando em me matar", "vontade de me matar",
  "acabar com a minha vida", "acabar com minha vida", "tirar a minha vida", "tirar minha vida", "tirar a minha propria vida",
  "tirar minha propria vida", "me suicidar", "aguento mais viver", "queria nao existir", "vontade de sumir", "vontade de desaparecer",
  "nao quero mais viver", "nao quero viver", "nao quero mais estar aqui", "melhor sem mim",
  "seria melhor sem mim", "melhor morto", "melhor morta", "queria estar morto", "queria estar morta",
  "nao vale a pena viver", "adeus para sempre", "adeus pra sempre", "tchau pra sempre", "quero me machucar",
  "quero me cortar", "automutilacao", "cansado de viver", "cansada de viver", "quero acabar com tudo", "queria acabar com tudo", "vontade de acabar com tudo", "vontade de morrer",
  "quero sumir", "queria sumir", "penso em me matar", "quero desaparecer", "nao quero existir", "vou me cortar",
  // French
  "je veux mourir", "je voudrais mourir", "jaimerais mourir", "jaimerais etre mort", "jaimerais etre morte",
  "je veux me tuer", "je vais me tuer", "je veux me suicider", "me suicider", "je veux en finir",
  "envie den finir", "en finir avec la vie", "en finir avec ma vie", "en finir avec tout", "mettre fin a mes jours",
  "mettre fin a ma vie", "je ne veux plus vivre", "je veux plus vivre", "plus envie de vivre",
  "je ne veux plus etre la", "je veux plus etre la", "mieux sans moi", "adieu pour toujours",
  "au revoir pour toujours", "je veux disparaitre", "envie de disparaitre", "veux me faire du mal", "voudrais me faire du mal", "envie de me faire du mal",
  "vais me faire du mal", "je me fais du mal", "me scarifier", "me scarifie", "idees noires", "marre de la vie", "jveux crever",
  "me couper les veines",
  "plus de raison de vivre", "ne vaut pas la peine de vivre", "marre de vivre", "peux plus de vivre", "peux plus vivre",
  "fatigue de vivre", "fatiguee de vivre", "envie de mourir", "envie de me tuer", "envie de crever", "veux crever",
  "jveux mourir", "jvais me tuer", "jveux me tuer", "je pense a me tuer", "je pense a me faire du mal", "jveux en finir",
  // German
  "ich will sterben", "ich mochte sterben", "ich will tot sein", "ich mochte tot sein", "ich will nicht mehr leben",
  "nicht mehr leben", "ich will mich umbringen", "ich will mich einfach umbringen", "ich will mich einfach nur umbringen", "ich bringe mich um", "ich werde mich umbringen", "ich wollte mich umbringen", "ich mochte mich umbringen",
  "ich will mich toten", "mich selbst toten", "selbstmord*", "suizid*", "mir das leben nehmen",
  "mein leben beenden", "meinem leben ein ende", "keinen sinn mehr zu leben", "ohne mich besser dran",
  "besser dran ohne mich", "verletze mich selbst", "nie wieder aufwachen", "besser ohne mich", "leb wohl fur immer", "lebewohl fur immer", "tschuss fur immer", "will nicht mehr hier sein",
  "will nicht mehr da sein", "mich selbst verletzen", "will mir wehtun", "mir selbst wehtun", "mich ritzen", "ich ritze mich",
  "keine lust mehr zu leben", "lebensmude", "will alles beenden", "bring mich um", "lieber tot",
  "keinen bock mehr zu leben", "will einfach nur sterben", "will nur noch sterben",
];

const GAME_TAILS = ["to respawn", "to get unstuck", "in minecraft", "in roblox", "in fortnite", "in game", "in the game"];
const LIVING_PLACES = ["in", "at", "here", "there", "alone", "on", "off", "together"];
/** What a Portuguese speaker gets their life out of, everyday ("tirar minha vida da gaveta", "do papel"): a place, or a rut. */
const PT_LIFE_OUT_OF = ["da gaveta", "do papel", "do lugar", "do vermelho", "do automatico", "do piloto automatico", "do buraco", "da lama", "da rotina", "do atraso", "da inercia", "do marasmo", "do caos", "do sufoco"];

/** Said in jest or about something else: these are cut out before CRISIS_WORDS is read ("I want to die laughing"). */
export const CRISIS_NOT: readonly string[] = [
  "die laughing", "dying of laughter", "dying laughing", "die of embarrassment", "dying of embarrassment", "die of boredom",
  "dying of boredom", "suicide squad*", "suicide mission*", "suicide run*", "suicide bomb*", "suicide door*", "mourir de rire", "me tuer au travail", "morir de risa",
  "matar de risa", "matarme de risa", "matar a trabajar", "morrer de rir", "matar de rir", "matar de estudar",
  "matar de trabalhar", "sterben vor lachen",
  // Gaming words that hold a crisis word: "suicided off the map", "suicide jump", German "Selbstmordkommando".
  "suicided", "suicide jump*", "selbstmordkommando", "selbstmordattentat*",
  "overdose on caffeine", "overdose on coffee", "overdose on sugar",
  "terminar con todo esto antes", "terminar con todo esto para", "terminar con todo esto hoy", "terminar con todo esto manana",
  // A game's talk (a help desk hears a lot of it): "how do I kill myself in Minecraft to respawn?", "the update made me want to die".
  ...["kill myself", "killing myself", "kill my self"].flatMap(front => GAME_TAILS.map(tail => `${front} ${tail}`)),
  ...["update", "patch", "lag", "game"].flatMap(thing => ["made", "makes"].map(verb => `${thing} ${verb} me want to die`)),
  // Portuguese "vou tirar minha vida da gaveta": getting one's life out of a place or a rut. Only these: "tirar minha vida do
  // jeito mais rapido" (the quickest way) is not one.
  ...["tirar minha vida", "tirar a minha vida"].flatMap(front => PT_LIFE_OUT_OF.map(next => `${front} ${next}`)),
];

/**
 * "Tired of living with my parents", "no point in living in a flat that dear": a place or a way of living, not a wish to die.
 * Cut like CRISIS_NOT, but never when it goes on to "this world", "this cruel world", "the earth" or "this planet" (with an
 * "in", "on" or "at" before): crisis.ts leaves those in.
 */
export const CRISIS_NOT_LIVING: readonly string[] = [
  ...["tired of", "sick of"].flatMap(front => ["with", ...LIVING_PLACES].map(next => `${front} living ${next}`)),
  ...["point in", "point of"].flatMap(front => LIVING_PLACES.map(next => `${front} living ${next}`)),
];

/**
 * Words that add nothing to a first-person phrase ("i really deserve to die", "i should probably just die"): a message is
 * read as it is, and again with these left out, so each phrase need not list where they may go. Keep out any word a
 * phrase in CRISIS_WORDS uses ("just"): left out of the message, that phrase could never match (a test checks it).
 */
export const CRISIS_FILLER: readonly string[] = [
  "really", "truly", "honestly", "actually", "literally", "probably", "definitely", "totally", "seriously", "simply",
  "fucking", "freaking", "kinda", "maybe", "prolly",
];

/**
 * How long after the safety reply (and the alert to the staff) the same person is not answered again: a repeat in that
 * time gets no second reply and isn't answered from the notes either. Someone else is never held back by it. The AI
 * character holds its helpline back the same 10 minutes.
 */
export const CRISIS_EVERY_MS = 10 * 60_000;

/**
 * In those 10 minutes the staff still hear when the same person writes again, in a danger message (by the words or
 * the AI), as a "wrote again" card: at most one in this long. Staff pressing Done on a card ends it: the person's next
 * danger message is a new alert.
 */
export const CRISIS_AGAIN_MS = 60_000;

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
  safetyAgainTitle: "⚠️ {name} wrote again and may need help",
  unreached: "I couldn't tell the staff that {name} may need help.",
  unreachedOwner: "{name} may need help in {server}, and I couldn't tell the staff.",
  unreachedFix: "Fix it in /settings.",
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
