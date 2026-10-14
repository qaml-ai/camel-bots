/**
 * Adding an email with a 6-digit code (components/discord/email-verify.tsx): the address check, the code's six boxes,
 * and the wait before another code.
 */

export const CODE_LENGTH = 6;
/** The longest address the server takes. */
export const ADDRESS_MAX = 254;

/** Why an address can't be sent a code, in the server's words; null when it can. */
export function addressProblem(address: string): string | null {
  const trimmed = address.trim();
  return trimmed.length <= ADDRESS_MAX && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(trimmed) ? null : "Enter a valid email address";
}

/** The digits of a code however it came ("123 456", "Your camel bots code: 123456"), six at most. */
export const codeDigits = (text: string) => text.replace(/\D/g, "").slice(0, CODE_LENGTH);

/** The six boxes, and which one has the focus next. */
export interface CodeBoxes {
  boxes: string[];
  focus: number;
}

/** A paste into box `index`: a whole code fills all six; a part fills from that box on. */
export function pasteDigits(boxes: readonly string[], index: number, text: string): CodeBoxes {
  const digits = codeDigits(text);
  if (!digits) return { boxes: [...boxes], focus: index };
  const from = digits.length === CODE_LENGTH ? 0 : index;
  const next = [...boxes];
  for (const [offset, digit] of [...digits].entries()) if (from + offset < CODE_LENGTH) next[from + offset] = digit;
  return { boxes: next, focus: Math.min(from + digits.length, CODE_LENGTH - 1) };
}

/**
 * Box `index` now holds `value`: what was typed (over the digit it had, before or after it), or what the phone filled
 * in (the whole code, into the first box). Emptied, it's cleared.
 */
export function enterDigits(boxes: readonly string[], index: number, value: string): CodeBoxes {
  const before = boxes[index] ?? "";
  let typed = value.replace(/\D/g, "");
  if (before && typed.length > 1) {
    if (typed.startsWith(before)) typed = typed.slice(before.length);
    else if (typed.endsWith(before)) typed = typed.slice(0, -before.length);
  }
  if (!typed) {
    const next = [...boxes];
    next[index] = "";
    return { boxes: next, focus: index };
  }
  return pasteDigits(boxes, index, typed);
}

/** Seconds left until `until` (epoch ms), rounded up. */
export const secondsLeft = (until: number, now: number) => Math.max(0, Math.ceil((until - now) / 1000));
/** "0:42", "1:00". */
export const countdown = (seconds: number) => `${Math.floor(Math.max(0, seconds) / 60)}:${String(Math.max(0, seconds) % 60).padStart(2, "0")}`;
