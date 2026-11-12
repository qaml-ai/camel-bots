/** Literal defaults and submitted values use the same time and emoji syntax. */
export const pageTime = (value: unknown): value is string =>
  typeof value === "string" && value.length === 5 && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

// /^\p{RGI_Emoji}$/v, constructed so this module also typechecks with the ES2023 target. The web app imports this
// module too (the showIf matcher), and a browser without the `v` flag (Safari before 17) throws on it: there the
// module still loads, and only `pageEmoji`, which the web doesn't call, can't read a unicode emoji.
let rgiEmoji: RegExp | null = null;
try { rgiEmoji = new RegExp("^\\p{RGI_Emoji}$", "v"); } catch { /* an engine without the v flag */ }
export const PAGE_CUSTOM_EMOJI = /^<a?:([A-Za-z0-9_]{2,32}):(\d{15,21})>$/;
export function pageCustomEmoji(value: unknown): { name: string; id: string; animated: boolean } | undefined {
  if (typeof value !== "string") return;
  const match = PAGE_CUSTOM_EMOJI.exec(value);
  return match?.[0] === value ? { name: match[1], id: match[2], animated: value.startsWith("<a:") } : undefined;
}
export const pageEmoji = (value: unknown): boolean =>
  typeof value === "string" && (rgiEmoji?.exec(value)?.[0] === value || pageCustomEmoji(value) !== undefined);

/** Old tabs show integer defaults as decimal text. Bare hex needs a letter to distinguish it. */
export function pageColor(value: unknown): number | undefined {
  if (typeof value === "string") {
    if (/^\d+$/.exec(value)?.[0] === value) value = Number(value);
    else if (/^#?[0-9a-fA-F]{6}$/.exec(value)?.[0] === value) value = parseInt(value.replace(/^#/, ""), 16);
  }
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff ? value : undefined;
}

/** Text is trimmed; choices keep their value type. Lists match when any selected value matches any condition. */
export function showIfMatches(value: unknown, equals: unknown): boolean {
  const wanted = Array.isArray(equals) ? equals : [equals];
  const matches = (entry: unknown) => wanted.some(expected =>
    typeof entry === "string" ? entry.trim() === expected
      : (typeof entry === "boolean" || typeof entry === "number") && entry === expected);
  return Array.isArray(value) ? value.some(matches) : matches(value);
}
