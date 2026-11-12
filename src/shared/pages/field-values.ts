/** Literal defaults and submitted values use the same time and emoji syntax. */
export const pageTime = (value: unknown): value is string =>
  typeof value === "string" && value.length === 5 && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

// /^\p{RGI_Emoji}$/v, constructed so this module also typechecks with the ES2023 target.
const rgiEmoji = new RegExp("^\\p{RGI_Emoji}$", "v");
export function pageCustomEmoji(value: unknown): { name: string; id: string } | undefined {
  if (typeof value !== "string") return;
  const match = /^<a?:([A-Za-z0-9_]{2,32}):(\d{15,21})>$/.exec(value);
  return match?.[0] === value ? { name: match[1], id: match[2] } : undefined;
}
export const pageEmoji = (value: unknown): boolean =>
  typeof value === "string" && (rgiEmoji.exec(value)?.[0] === value || pageCustomEmoji(value) !== undefined);

/** Older tabs submit colour text. Only six hex digits, with an optional #, can become an integer. */
export function pageColor(value: unknown): number | undefined {
  if (typeof value === "string" && /^#?[0-9a-fA-F]{6}$/.exec(value)?.[0] === value) value = parseInt(value.replace(/^#/, ""), 16);
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff ? value : undefined;
}
