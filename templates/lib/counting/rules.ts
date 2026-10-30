// The counting game's rules, as code: which number comes next, what a message's number is, and what a number does to
// the count. "Count by 2s", "allow math" or "count in words" change `parseCount` and `nextNumber` here.
import type { FetchedMessage } from "camel-bots";

/** Every SAVE_EVERY-th number earns the channel a save (with saves on), up to SAVES_MAX. */
export const SAVE_EVERY = 100;
export const SAVES_MAX = 3;
/** The same number as the last one, by someone else this soon after it (Discord's clock), is a tie, not a mistake. */
export const TIE_MS = 2_000;
/** The look-back (before calling a mistake): only on runs this long, at most once in this long a channel. */
export const LOOKBACK_FROM = 5;
export const LOOKBACK_EVERY_MS = 10_000;
/** Messages read back, and how far past the count a number may be taken when the bot fell behind. */
export const LOOKBACK_MESSAGES = 50;
export const BEHIND_MAX = 100;

/** The number after `current`. */
export function nextNumber(current: number): number {
  return current + 1;
}

/**
 * The whole number a message starts with: "57", "57!", "57 lol", "1,000", "1 000", "1.000" (groups of three digits);
 * null for anything else (talk). "57.5" isn't a count, and neither are "2nd", "3am" or "10k": no letter right after the digits.
 */
export function parseCount(text: string): number | null {
  const found = /^(\d{1,3}(?:[,. ]\d{3})+|\d+)(?![\p{L}\d]|[.,]\d)/u.exec(text.trim());
  if (!found) return null;
  const value = Number(found[1]!.replace(/[,. ]/g, ""));
  return Number.isSafeInteger(value) ? value : null;
}

/** A channel's count as the rules read it. */
export interface CountState {
  current: number;
  lastUser: string;
  lastAt: number;
  lastMessage: string;
}

/** What a number does: counts, ties the last one, or would be a mistake (a wrong number, or the same person twice). */
export type Verdict = "count" | "tie" | "wrong" | "twice";

export function judge(state: CountState, said: number, user: string, at: number, twiceAllowed: boolean): Verdict {
  const sameUser = state.lastUser !== "" && state.lastUser === user;
  if (said === nextNumber(state.current)) return sameUser && !twiceAllowed ? "twice" : "count";
  if (said === state.current && !sameUser && state.lastUser !== "" && at - state.lastAt <= TIE_MS) return "tie";
  return "wrong";
}

/**
 * What reading back explains, before a number is called a mistake (games.md 5.11), in this order: numbers the bot
 * missed that this one carries on from; the last count deleted and this one saying it again; the last count edited;
 * the bot too far behind to see the last count, and this number not far past it. null: it is a mistake.
 */
export type LookBack =
  | { kind: "missed"; counted: FetchedMessage[] }
  | { kind: "deleted" }
  | { kind: "edited"; says: string }
  | { kind: "behind" }
  | null;

export function lookBack(messages: readonly FetchedMessage[], state: CountState, said: number, user: string, twiceAllowed: boolean): LookBack {
  const people = messages.filter(message => !message.author.bot);
  const at = state.lastMessage ? people.findIndex(message => message.id === state.lastMessage) : -1;
  if (at >= 0) {
    // Numbers after the last count, in turn (talk between them is fine), that this one carries on from.
    const counted: FetchedMessage[] = [];
    let current = state.current, last = state.lastUser;
    for (const message of people.slice(at + 1)) {
      const number = parseCount(message.content);
      if (number === null) continue;
      if (number !== nextNumber(current) || (!twiceAllowed && message.author.id === last)) break;
      counted.push(message);
      current = number;
      last = message.author.id;
    }
    if (counted.length && said === nextNumber(current) && (twiceAllowed || user !== last)) return { kind: "missed", counted };
    // The last count was edited: this number is forgiven only when it follows what the message says now.
    const says = parseCount(people[at]!.content);
    return says !== null && says !== state.current && said === nextNumber(says) ? { kind: "edited", says: String(says) } : null;
  }
  if (!state.lastMessage) return null;
  // The messages reach back past the last count (or are all the channel has), yet it isn't among them: deleted.
  const reachesBack = messages.length < LOOKBACK_MESSAGES || (messages[0] !== undefined && isOlder(messages[0].id, state.lastMessage));
  if (reachesBack) return said === state.current ? { kind: "deleted" } : null;
  return said > state.current && said - state.current <= BEHIND_MAX ? { kind: "behind" } : null;
}

/** Whether Discord id `a` is older than `b` (ids grow with time). */
function isOlder(a: string, b: string): boolean {
  return a.length < b.length || (a.length === b.length && a < b);
}

/** Whether Discord message id `a` is newer than `b`. */
export function isNewer(a: string, b: string): boolean {
  return isOlder(b, a);
}
