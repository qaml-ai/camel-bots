// Applications' founder calls, limits and AI thresholds: one line each, so a change is one edit. Settings staff change
// in Discord are in settings.ts; positions and their questions in positions.ts; every word people see in copy.ts.

const MINUTE = 60_000;
export const DAY = 86_400_000;

// The founder's calls (docs/templates/decisions.md, and the spec's review), each with its recommended default.
/** Posting the panel with no review channel set makes a private #staff-applications that only the reviewers see. */
export const MAKE_REVIEW_CHANNEL = true;
/** AI notes include a two-sentence summary (ctx.ai) on top of the scores and flags (ctx.decide). */
export const AI_SUMMARY = true;
/** While someone answers, one cheap AI check may hold back an obvious non-answer ("brb"), with a button to keep it. */
export const HOLD_NON_ANSWERS = true;
/** A denied application's thread is locked as well as archived, so the reason is said once. */
export const LOCK_DENIED = true;
/** An accepted one is only archived, so they can say thanks. */
export const LOCK_ACCEPTED = false;

// Limits.
/** Drafts open at once in a server: past this, Apply asks people to wait a few minutes. */
export const MAX_DRAFTS = 100;
/** Apply presses a person, at most one in this long. */
export const APPLY_COOLDOWN = 30_000;
/** After cancelling or withdrawing, how long until they may start again. */
export const RESTART_WAIT = 10 * MINUTE;
/** How long outcomes (who decided, and the reason the applicant was told) are kept, in days. */
export const RECORD_DAYS = 365;
/** How long a cancelled or expired draft's row is kept, in days (its answers go at once). */
export const ENDED_DAYS = 30;
/** Characters a short answer may have, and a long one keeps. */
export const SHORT_MAX = 200;
export const LONG_MAX = 4_000;
/** People a new application pings by name, at most. */
export const PING_MAX = 10;
/** User ids pinged for every new application in every server, besides those who pressed Ping me (a one-server bot). */
export const DEFAULT_PINGS: readonly string[] = [];
/** The nudge comes this long before Time to finish runs out (only when that is 2 days or more). */
export const NUDGE_BEFORE = DAY;
/** A cancelled, withdrawn or expired application's thread is deleted this long after (so the reply shows first). */
export const DELETE_AFTER = MINUTE;
export const MAX_POSITIONS = 25;
export const MAX_QUESTIONS = 25;
/** Panels kept up to date a server (a sixth replaces the oldest), and positions shown as sections before a select. */
export const MAX_PANELS = 5;
export const PANEL_SECTIONS = 8;
/** Pages of 100 messages read back from a thread when picking up edited answers. */
export const READ_PAGES = 3;

// AI thresholds (ai.ts, thread.ts).
/** A message this short (or shorter) that isn't a reply gets the non-answer check; held at this probability. */
export const NOT_ANSWER_LENGTH = 80;
export const NOT_ANSWER_AT = 0.9;
/** Flags on an answer, by ctx.decide's probability. "May not be their own words" is the likeliest to be unfair, so highest. */
export const FLAG_AT = { lowEffort: 0.85, notOwnWords: 0.92, concern: 0.8, steers: 0.8 } as const;
/** A long answer under this many characters is flagged "very short" (no AI). */
export const VERY_SHORT = 20;
/** Answers this long or longer are compared with other members' (the "same as" flag). */
export const HASH_MIN = 40;
