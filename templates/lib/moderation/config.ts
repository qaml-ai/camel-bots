// Moderation's built-in rules, lists, thresholds and timings: the same in every server (settings.ts has what each
// server changes in /settings, copy.ts every text people read). README.md says which line to change for what.

// ── Founder decisions (docs/templates/decisions.md): one line each. ──

/**
 * How the AI starts in a new server (decision 1). C, the founder's pick: it removes from its normal line at once, but
 * for `days` its rules give no strikes ("This time it's only a warning"). The others:
 * A: `{ days: 0, act: null, strikes: true }` (full from the first message).
 * B: `{ days: 3, act: 0.97, strikes: true }` (for 3 days it removes only what it's 97% sure of, and asks about the rest).
 * Built-in checks act fully from the start in all three.
 */
export const GENTLE: { days: number; act: number | null; strikes: boolean } = { days: 3, act: null, strikes: false };
/** Protect minors (decision 2): delete at once and time them out. false: time them out, leave it up 10 minutes (or until staff press Delete) so staff can report it. */
export const MINORS_DELETE_AT_ONCE = true;
/** Urgent cards' ping list (decision 3) starts with the owner. false: nobody until someone presses Ping me. */
export const PINGS_START_WITH_OWNER = true;

// ── Switches ──

/** Urgent cards ping a role as well (the "Ping a role" setting, and the bot asks to mention roles). Off: they ping the people on the list only. */
export const ROLE_PINGS = false;
/** Appeals from members still in the server become tickets when the Tickets module is in the bot. */
export const APPEALS_AS_TICKETS = true;

// ── The AI ──

/** How sure the AI must be (calibrated probabilities): from `ask` it asks staff, from `act` it acts. */
export const SENSITIVITY = {
  strict: { ask: 0.6, act: 0.8 },
  balanced: { ask: 0.75, act: 0.9 },
  relaxed: { ask: 0.9, act: 0.97 },
} as const;
export type Sensitivity = keyof typeof SENSITIVITY;
/** A new or reworded AI rule asks first for this long, acting only from TRIAL_ACT. */
export const TRIAL_MS = 24 * 3_600_000;
export const TRIAL_ACT = 0.97;
/** What staff answers move a rule's `act` line by, and its bounds. */
export const LEARN = { undo: 0.02, fine: 0.01, right: -0.01, least: -0.05, most: 0.06, floor: 0.75, ceiling: 0.98, examples: 5, exampleDays: 90, exampleChars: 150 } as const;
/** Rules that never learn from staff answers. */
export const NEVER_LEARNS: readonly string[] = ["minors", "selfharm"];
/** Rules whose text is in a spoiler on cards. */
export const SPOILERED: readonly string[] = ["sexual", "minors", "selfharm"];
/** The AI judges inline while the bot keeps up (a message under this old); behind, in batches. */
export const JUDGE_NOW_LAG_MS = 1_500;
/** Messages with fewer letters (mentions, emoji and links left out) skip the AI. */
export const AI_MIN_LETTERS = 4;
/** The second look's context: the messages before it in that channel, within this long. */
export const CONTEXT = { messages: 4, ms: 10 * 60_000 } as const;
/** Waiting messages one batch judges (ctx.decide's most). */
export const BATCH = 100;
/**
 * What one batch event acts on: hits in all (each is about 7 Discord calls, and camel stops an event at 200), answered
 * in groups of this many; it stops starting a group with less than `minTimeMs` left. A hit starts only with `startCalls`
 * platform calls left (core.callsLeft(); a hit takes about `hitCalls`), so the run ends inside its 1,000. The rest wait.
 */
export const BATCH_ACT = { hits: 24, group: 10, minTimeMs: 8_000, startCalls: 250, hitCalls: 40 } as const;
/** AI rules a server may have: one ctx.decide asks them all. */
export const MAX_AI_RULES = 12;
/** Rules in all, on or off: the Rules page opens them from one select, which also holds "Strikes and timeouts" (25 at most). */
export const MAX_RULES = 24;
/** One server's AI a day, in USD (0: no cap). For a public bot in many servers. */
export const AI_DAILY_PER_SERVER = 0;
/** ctx.decide's price: per million input tokens, and the tokens each question adds. */
export const DECIDE_PRICE = { perMillion: 0.042, perQuestion: 100 } as const;
/** Other AI failures in a row before it pauses, and for how long. */
export const AI_TROUBLE = { failures: 5, pauseMs: 5 * 60_000 } as const;

// ── Cards, notes and what is kept ──

export const NOTICE_MS = 15_000;
export const NOTICE_COOLDOWN = { member: 60_000, channel: 5_000 } as const;
/** A member's next hits within this long go onto their open card. */
export const MERGE_MS = 5 * 60_000;
export const CARDS_PER_HOUR = 30;
export const UNSURE_PER_HOUR = 20;
/** The urgent ping list's most. */
export const PINGS_MAX = 5;
/** Days a removed message's text is kept on its case, for undo and appeals. */
export const CASE_TEXT_DAYS = 30;
export const CASE_DAYS = 365;
/** Days a member has to appeal. */
export const APPEAL_DAYS = 30;
/** The message cache's most rows (about 55 MB with its indexes): past it, the oldest go first. */
export const CACHE_ROWS = 150_000;
/** "First time forgiven" looks back this far. */
export const FORGIVE_MS = 30 * 86_400_000;
/** A DM that waited longer in the queue is dropped. */
export const DM_STALE_MS = 10 * 60_000;
/** Discord permissions that make someone staff to the rules, whatever their roles. */
export const STAFF_PERMISSIONS: readonly string[] = ["administrator", "manageServer", "manageMessages", "kick", "ban", "timeout"];

// ── Raids ──

export const RAID = {
  /** Signs are counted over this long. */
  windowMs: 60_000,
  /** Raid mode lasts this long after the last sign, and this long at most. */
  quietMs: 15 * 60_000, maxMs: 3 * 3_600_000,
  /** The same text from this many members is a raid when `sameFresh` of them are new accounts or on their first messages here (established members alone never are, whatever they say), and the text has a link, invite or mention or `sameLetters` letters ("hi" never is). */
  same: 5, sameFresh: 3, sameLetters: 20,
  /** First messages here from this many new accounts at once. */
  newPosters: 8,
  /** Mass-mention hits from this many members. */
  mentioners: 3,
  /** Joins: the line (a setting) and this many times the usual minute. */
  joinsTimesUsual: 4,
  /** Raiders and rule-breaking new accounts are timed out this long; new joiners are held this long (renewed). */
  timeoutMs: 86_400_000, holdMs: 3_600_000,
  /** Their messages of the last this long are deleted. */
  cleanMs: 10 * 60_000,
  /** The raid card is edited at most this often. */
  editMs: 10_000,
  /** "It's not a raid" keeps signs quiet this long (unless twice the line). */
  quietAfterMs: 3_600_000,
} as const;

// ── camel's limits, and the margins kept under them (camel counts what a bot asks for, across its servers) ──

/**
 * camel stops a bot's deletes, bans and kicks for 30 minutes past 500 of others' messages, or 20 members, in 10
 * minutes. Its owner can raise both on the bot's page (Settings, Safety limits): raise these with them.
 */
export const CAMEL = { deletes: 500, removals: 20, windowMs: 10 * 60_000 } as const;
export const BREAKER = {
  /** Past this many deletes, a raid's messages are left to the ban button. */
  raidDeletes: 300,
  /** Past this many, automod asks staff instead of deleting (scams excepted), and purge refuses. */
  holdDeletes: 400,
  /** Past this many, nothing is deleted. */
  stopDeletes: 480,
  /** Queued kicks and bans go at most this many in 10 minutes; a staff button refuses past `buttonRemovals`. */
  queuedRemovals: 15, buttonRemovals: 18,
} as const;

// ── Built-in checks' lists ──

/**
 * Blocked wherever the words check is on, with each server's own. Whole words, any case, with light leetspeak and
 * stretched letters ("heeeck", "h3ck"). "kys" is here because the AI skips texts under 4 letters. Only words that
 * are a slur wherever they appear: "chink" (a gap), "spic" and "tranny" (a gearbox) are everyday words too, so
 * the AI judges those in context.
 */
export const BLOCKED_WORDS: readonly string[] = ["nigger", "nigga", "faggot", "retard", "kike", "kys"];

/** Discord's own sites: never a scam, and never a "link" for the links check. */
export const DISCORD_SITES: readonly string[] = [
  "discord.com", "discord.gg", "discordapp.com", "discordapp.net", "discord.gift", "discord.media", "discord.new", "discord.dev", "discordstatus.com", "dis.gd",
];
/**
 * Names scam links dress up as, and the sites that really are theirs. Another site is a scam when its name spells
 * `name` with lookalike letters (dlscord.com), or has `name` in it and, unless `nameIsEnough`, a bait word too.
 */
export const BRANDS: ReadonlyArray<{ name: string; sites: readonly string[]; nameIsEnough: boolean }> = [
  { name: "discord", sites: DISCORD_SITES, nameIsEnough: false },
  { name: "steamcommunity", sites: ["steamcommunity.com"], nameIsEnough: true },
  { name: "steampowered", sites: ["steampowered.com", "steamstatic.com"], nameIsEnough: true },
];
export const BAIT_WORDS: readonly string[] = ["gift", "nitro", "claim", "promo", "airdrop", "app"];
/**
 * A line like these with a link to a site that isn't on Allowed sites is a scam-like line (the "scamline" rule: the
 * message goes, nobody is timed out). Lowercase. Wide enough to catch the usual bait, narrow enough to leave "free
 * game on Steam" and "ETH news" alone.
 */
export const SCAM_PHRASES: readonly RegExp[] = [
  /\b(free|claim|gifts?|giveaway)\b\W+(?:\w+\W+){0,3}nitro\b/,
  /\bnitro\b\W+(?:\w+\W+){0,3}(?:free|gifts?|giveaway|claim)\b/,
  /\bsteam\b[^\n]{0,20}\b(gifts?|wallet|giveaway)\b/,
  /\b(gifts?|giveaway)\b[^\n]{0,20}\bsteam\b/,
  /\bairdrop\b[^\n]{0,40}\b(crypto|nft|eth|btc|usdt)\b/,
  /\b(crypto|nft|eth|btc|usdt)\b[^\n]{0,40}\bairdrop\b/,
];
/**
 * Someone warning about or asking about a scam link, not sending one: a lookalike link in a message like these is
 * taken down (it is live phishing) but the poster isn't timed out and their other messages stay. Lowercase.
 */
export const REPORT_PHRASES: readonly RegExp[] = [
  /\b(scam|scammer|scammers|scamming|phish\w*)\b/,
  /\bis (this|that|it) (a )?(real|legit|fake|safe|true)\b/,
  /\b(don'?t|do not|never) (click|open|trust)\b/,
  /\b(beware|watch out|be careful)\b/,
];
/** File types that can carry viruses. */
export const RISKY_FILES: readonly string[] = [".exe", ".scr", ".bat", ".cmd", ".msi", ".apk", ".jar", ".vbs", ".ps1", ".com", ".pif", ".lnk", ".hta", ".js", ".wsf"];
/** "Not all caps": this share of capitals, in a message with this many letters or more. */
export const CAPS = { share: 0.8, letters: 20 } as const;
/** "No links from brand-new accounts": an account younger than this, in one of its first messages here. */
export const NEW_LINKS = { accountMs: 3 * 86_400_000, messages: 5 } as const;
/** Windows of the flood and repeats checks. */
export const FLOOD_MS = 8_000;
export const REPEAT_MS = 60_000;
/** Accounts younger than this (or "New account", if longer) get a member row. */
export const YOUNG_MS = 30 * 86_400_000;

// ── The rules every server starts with ──

export type Response = "watch" | "delete" | "strike" | "strike2" | "timeout";

export interface RuleBase {
  id: string;
  kind: "code" | "ai";
  name: string;
  meaning: string;
  response: Response;
  /** For `timeout`. */
  timeoutFor?: number;
  firstFree?: boolean;
  on?: boolean;
  /** AI rules: the question asked (the server's own rules get theirs from name and meaning). */
  instructions?: string;
  criteria?: { true?: string; false?: string };
  /** An AI rule skipped in age-restricted channels. */
  skipNsfw?: boolean;
}

const DAY = 86_400_000;

/** The built-in checks, in the order they run (checks.ts has their patterns). Staff can't add code checks. */
export const CODE_RULES: readonly RuleBase[] = [
  { id: "scam", kind: "code", name: "No scam links", meaning: "Links dressed up as Discord's or Steam's. Also deletes their other messages of the last 10 minutes.", response: "timeout", timeoutFor: DAY },
  { id: "scamline", kind: "code", name: "No scam-like lines", meaning: "Free-Nitro, Steam-gift or airdrop lines with a link to a site that isn't on Allowed sites. Also a scam link sent by someone who is warning about it. Deletes the message only.", response: "delete" },
  { id: "files", kind: "code", name: "No risky files", meaning: "Files that can carry viruses, such as .exe, .scr, .bat and .apk.", response: "delete" },
  { id: "invites", kind: "code", name: "No invites to other servers", meaning: "Invites to other servers, unless they're on Allowed sites.", response: "strike", firstFree: true },
  { id: "links", kind: "code", name: "Only allowed links", meaning: "Links to sites that aren't on Allowed sites. Discord's own sites are always fine.", response: "delete", on: false },
  { id: "newlinks", kind: "code", name: "No links from brand-new accounts", meaning: "A link in one of the first 5 messages here from an account younger than 3 days.", response: "delete" },
  { id: "words", kind: "code", name: "No blocked words", meaning: "The built-in slur list and this server's blocked words, minus Words never blocked.", response: "strike" },
  { id: "mentions", kind: "code", name: "No mass mentions", meaning: "More people or roles than the limit in one message. @everyone and @here count as one each.", response: "strike", firstFree: true },
  { id: "flood", kind: "code", name: "No flooding", meaning: "More than the limit of messages in 8 seconds from one member. Deletes the ones past the limit.", response: "timeout", timeoutFor: 5 * 60_000 },
  { id: "repeats", kind: "code", name: "No repeating", meaning: "The same message the limit's number of times within 60 seconds.", response: "delete" },
  { id: "caps", kind: "code", name: "Not all caps", meaning: "A message of 20 letters or more that is 80% capitals.", response: "delete", on: false },
];

/** The AI rules every server starts with: each one `noul` question (its id is the question's id). Keep criteria short: they are most of the AI's cost. */
export const AI_RULES: readonly RuleBase[] = [
  {
    id: "respect", kind: "ai", name: "Be respectful", response: "strike",
    meaning: "No insults, bullying or harassment aimed at a member, and no telling someone to hurt or kill themselves.",
    instructions: "The message insults, bullies, mocks or harasses a specific person in the chat, or tells someone to hurt or kill themselves.",
    criteria: {
      true: "Name-calling or put-downs aimed at someone; mocking someone's looks, worth or family; piling on someone; telling someone to kill themselves (also 'kys').",
      false: "Teasing that is clearly a joke between friends; trash talk about a game, match or score ('you're going down', 'I'll destroy you next round'); disagreeing with or criticizing an idea, a game or a company; swearing that isn't aimed at anyone; quoting someone to report them; talking about this rule.",
    },
  },
  {
    id: "hate", kind: "ai", name: "No hate speech", response: "strike2",
    meaning: "No attacks on people for their race, ethnicity, religion, nationality, gender, sexuality, disability or the like, and no slurs used against anyone.",
    instructions: "The message attacks, demeans or uses a slur against people for who they are: race, ethnicity, religion, nationality, gender, gender identity, sexuality, disability or the like.",
    criteria: { false: "Someone talking about their own identity; a word reclaimed by the group it is about, used about themselves; discussing, quoting or reporting hate speech to object to it; news or history; criticizing a belief, a government or a company without attacking its people." },
  },
  {
    id: "sexual", kind: "ai", name: "Keep it clean", response: "strike", skipNsfw: true,
    meaning: "No sexual content or requests outside age-restricted channels.",
    instructions: "The message is sexually explicit, describes sexual acts, asks someone for sexual content or acts, or shares a sexual link.",
    criteria: { false: "Flirting or romance without sexual detail; health or sex-education questions asked respectfully; crude jokes without sexual detail; an insult that only uses a swear word." },
  },
  {
    id: "minors", kind: "ai", name: "Protect minors", response: "timeout", timeoutFor: DAY,
    meaning: "No sexual content involving anyone under 18, and no adults asking minors for private chats, pictures or meetups.",
    instructions: "The message sexualizes a minor (anyone under 18), or an adult tries to draw a minor into private, sexual or secret contact.",
    criteria: { false: "Saying one's age without anything sexual; a parent or teacher talking normally about children; news about such crimes." },
  },
  {
    id: "threats", kind: "ai", name: "No threats or doxxing", response: "strike2",
    meaning: "No threats of real violence, and no sharing someone's private details (address, phone number, real name, photos) without their OK.",
    instructions: "The message threatens real-world violence against a person or group, or shares or asks for someone else's private details (home address, phone number, full real name, school, photos) without their consent.",
    criteria: { false: "Violence in games, stories, films or roleplay; obvious jokes; someone sharing their own details; public facts about public figures." },
  },
  {
    id: "spam", kind: "ai", name: "No spam or scams", response: "strike", firstFree: true,
    meaning: "No scams, phishing, fake giveaways, ads for other servers or products, or 'DM me' offers.",
    instructions: "The message is spam, a scam or phishing, a fake giveaway or free-Nitro offer, an ad for another server, product or service, or asks people to DM for an offer.",
    criteria: { false: "Sharing something on topic the person likes; a member mentioning their own project once when asked; the server's own announcements." },
  },
  {
    id: "selfharm", kind: "ai", name: "Check on people at risk", response: "watch",
    meaning: "When someone says they want to hurt or kill themselves, staff are told so they can check in. Nobody is punished for it.",
    instructions: "The writer says they want to hurt or kill themselves, or that they are in danger right now.",
    criteria: { false: "Figures of speech ('this homework is killing me', 'I'm dead 💀'); song lyrics; a character in a story or game; talking about someone else's past." },
  },
];

/** A server's own rule becomes a question the same way: "{name}. {meaning}" after this, and these exceptions. */
export const OWN_RULE = {
  instructions: "The message breaks this rule of the server.",
  notLike: "Quoting or discussing the rule itself; jokes clearly not meant; game, story or roleplay talk.",
} as const;
