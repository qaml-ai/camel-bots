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

/**
 * The realtime voice model calls run on (founder decision #15: try the mini model by ear first, then decide). "default"
 * is camelRun's default model, about $2.30 an hour of talk on the $5 daily budget; "mini" is about 2.5 times the talk
 * for the same money. Bot code can't pick the model yet (camel-bots passes none to camelRun), so this records the
 * choice for the team and changes nothing in a call until the platform reads it.
 */
export const VOICE_MODEL: "default" | "mini" = "default";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Notes it keeps about one person (the oldest go first), and a note's length. */
export const NOTES_PER_PERSON = 30;
export const NOTE_CHARS = 200;
/** Who spoke this long ago still counts as in the call (who asked, server_info). */
export const IN_CALL_MS = 15 * MINUTE;
/** A text reply per person at most this often. */
export const TEXT_COOLDOWN_MS = 3_000;
/** post_in_chat once this often per server; a post waiting for the call's next speech is dropped after OUTBOX_MS. */
export const POST_COOLDOWN_MS = 10_000;
export const POST_CHARS = 1_500;
export const OUTBOX_MS = 10 * MINUTE;
export const OUTBOX_MAX = 5;
/** The how-to line once this often per server; the crisis line once this often per person. */
export const HINT_EVERY_MS = 6 * HOUR;
export const CRISIS_EVERY_MS = HOUR;
/** Members tuned out of a call at most (camel's ignore list holds 50, other bots included). */
export const IGNORE_MAX = 40;
/** `voice join` won't move it away from a call where someone spoke this recently. */
export const BUSY_CALL_MS = 5 * MINUTE;
/** A call quiet this long may have ended: the next speech asks camel (ctx.voice.list) whether it is a new one. */
export const QUIET_CALL_MS = MINUTE;
/** Call notes: lines kept this long, the summary written this long after the last speech, from this many characters. */
export const LINES_MS = 7 * DAY;
export const NOTES_AFTER_MS = 10 * MINUTE;
export const NOTES_CHARS = 12_000;
/** People rows (who spoke, no words) go this long after they last spoke; saved notes a year after last saved or read. */
export const PEOPLE_MS = DAY;
export const SAVED_NOTES_MS = 365 * DAY;
