/**
 * Whether `value` parses as a URL. Falls back to `new URL(...)` when `URL.canParse` is missing
 * (Safari < 17 and older iOS/Android in-app WebViews).
 */
export function canParseUrl(value: string, base?: string): boolean {
  if (typeof URL.canParse === "function") {
    return base === undefined ? URL.canParse(value) : URL.canParse(value, base);
  }
  try {
    if (base === undefined) new URL(value);
    else new URL(value, base);
    return true;
  } catch {
    return false;
  }
}
