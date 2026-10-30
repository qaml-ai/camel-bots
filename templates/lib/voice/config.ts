// Voice's switches and limits, the same in every server (settings.ts has what each server's staff change in /settings).
// README.md says what each one changes.

/** It talks in calls (the manifest's `speak`). false: a listen-only note taker that joins muted and never talks. */
export const TALKS: boolean = true;

/**
 * Where it joins by itself (the manifest's `autoJoin`): true for any voice channel a person comes into, a list of voice
 * channel ids for only those (a "Talk to Mochi" channel), or false for only when someone uses `voice join`.
 */
export const AUTO_JOIN: boolean | readonly string[] = true;

/**
 * It answers messages addressed to it (a mention, its name first, a reply to it) in writing, as the same character.
 * false for a voice-only bot. With ai-character or ai-helpdesk in the bot they answer text, and voice stays out by itself.
 */
export const TEXT_REPLIES: boolean = true;

/** It says hello aloud when someone brings it in with `voice join` (ctx.voice.prompt: a cent or so of AI budget). */
export const GREET_ON_JOIN: boolean = true;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Joining and leaving over and over would spend the shared AI budget: a person joins this often at most, a server is greeted this often. */
export const JOIN_COOLDOWN_MS = 30_000;
export const GREET_EVERY_MS = 5 * MINUTE;

/** Notes it keeps about one person (the oldest go first), and a note's length. */
export const NOTES_PER_PERSON = 30;
export const NOTE_CHARS = 200;
/** Who spoke this long ago still counts as in the call (who asked, server_info). */
export const IN_CALL_MS = 15 * MINUTE;
/** A text reply per person at most this often. */
export const TEXT_COOLDOWN_MS = 3_000;
/** Keep look-ups and text replies within 20,000 context tokens by summarizing older messages. */
export const CONTEXT_TOKENS = 20_000;
/** post_in_chat once this often per server; a post waiting for the call's next speech is dropped after OUTBOX_MS. */
export const POST_COOLDOWN_MS = 10_000;
export const POST_CHARS = 1_500;
export const OUTBOX_MS = 10 * MINUTE;
export const OUTBOX_MAX = 5;
/** A waiting crisis line (the call chat was busy when it went) is kept this long for the next speech, and dropped last. */
export const OUTBOX_KEEP_MS = HOUR;
/** The how-to line once this often per server; the crisis line once this often per person. */
export const HINT_EVERY_MS = 6 * HOUR;
export const CRISIS_EVERY_MS = HOUR;
/** A helpline Discord said wait for goes again this much later (a timer, then core's own retries). */
export const CRISIS_RETRY_MS = 15_000;
/** Members tuned out of a call at most (camel's ignore list holds 50, other bots included). */
export const IGNORE_MAX = 40;
/** A quiet call it could not leave (camel refused for a reason other than "wait") is tried again this much later. */
export const QUIET_RETRY_MS = 5 * MINUTE;
/** `voice join` won't move it away from a call where someone spoke this recently. */
export const BUSY_CALL_MS = 5 * MINUTE;
/** `voice forget` resets this many text chats in a run (each is a platform call; a run may make 1,000), the rest in timers. */
export const CHATS_PER_RUN = 200;
export const FORGET_AGAIN_MS = 30_000;
/** A run stops resetting chats when this little of its time is left (each reset takes a moment); the timer does the rest. */
export const RESET_ROOM_MS = 5_000;
/** A text chat nobody has written in for this long has nothing left to reset (camelRun drops the conversation), and its row goes. */
export const CHATS_MS = 30 * DAY;
/** Two clocks (camel's, this code's) are taken to agree within this. */
export const CLOCK_SKEW_MS = 5_000;
/** A call quiet this long may have ended: the next speech asks camel (ctx.voice.list) whether it is a new one. */
export const QUIET_CALL_MS = MINUTE;
/** Call notes: lines kept this long, the summary written this long after the last speech, from this many characters. */
export const LINES_MS = 7 * DAY;
export const NOTES_AFTER_MS = 10 * MINUTE;
export const NOTES_CHARS = 12_000;
/** `voice notes` mid-call reuses a summary written this recently, rather than writing it again. */
export const SUMMARY_FRESH_MS = MINUTE;
/** People rows (who spoke, no words) go this long after they last spoke; saved notes a year after last saved or read. */
export const PEOPLE_MS = DAY;
export const SAVED_NOTES_MS = 365 * DAY;
