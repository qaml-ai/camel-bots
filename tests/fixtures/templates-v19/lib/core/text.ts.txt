// Small text helpers: fitting Discord's limits, escaping, plurals, numbers and durations ("10m", "2h", "1d").

/** Discord's limits on what a bot sends. */
export const LIMITS = {
  content: 2000, embedTitle: 256, embedDescription: 4096, embedFields: 25, embedFieldName: 256, embedFieldValue: 1024,
  embedFooter: 2048, embedTotal: 6000, embeds: 10, layoutText: 4000, layoutComponents: 40, buttonLabel: 80,
  selectOptions: 25, selectLabel: 100, customId: 80,
} as const;

/** `text` cut to `max` characters, at a word boundary when one is near, ending with "…". */
export function fitText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, max);
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > max * 0.8 ? cut.slice(0, space) : cut}…`;
}

/** Text shown as written: Discord's markdown characters escaped (a name with * or _ in it). */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`|>#\[\]()-])/g, "\\$1");
}

/** "1 level", "3 levels"; `many` for irregular words ("1 entry", plural(n, "entry", "entries")). */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${formatNumber(count)} ${count === 1 ? one : many}`;
}

/** 12345 → "12,345". */
export function formatNumber(value: number): string {
  // By hand, not toLocaleString: number formatting costs about 8 ms the first time in each event's fresh sandbox.
  if (!Number.isFinite(value) || Math.abs(value) >= 1e15) return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  const sign = value < 0 ? "-" : "";
  const [whole = "0", fraction] = (Math.round(Math.abs(value) * 100) / 100).toString().split(".");
  return `${sign}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${fraction ? `.${fraction}` : ""}`;
}

/** "a, b and c". */
export function joinList(items: readonly string[], last = "and"): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`;
}

/** A bar of `width` blocks, `share` (0 to 1) of them full: "▰▰▰▱▱▱". */
export function progressBar(share: number, width = 12): string {
  const full = Math.max(0, Math.min(width, Math.round(share * width)));
  return "▰".repeat(full) + "▱".repeat(width - full);
}

export const userMention = (id: string) => `<@${id}>`;
export const channelMention = (id: string) => `<#${id}>`;
export const roleMention = (id: string) => `<@&${id}>`;

/** Fill `{name}` placeholders from `values`; unknown ones stay as written. */
export function fillTemplate(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : whole));
}

const UNITS: ReadonlyArray<[string, number]> = [["w", 604_800_000], ["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1_000]];
const UNIT_WORDS: Readonly<Record<string, number>> = {
  s: 1_000, sec: 1_000, secs: 1_000, second: 1_000, seconds: 1_000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};

/** "90s", "10m", "2h 30m", "1d", "1 week" → ms; null when it isn't a duration. A bare number is minutes. */
export function parseDuration(text: string): number | null {
  const input = text.trim().toLowerCase();
  if (!input) return null;
  if (/^\d+(\.\d+)?$/.test(input)) return Math.round(Number(input) * 60_000);
  let total = 0;
  let rest = input;
  const part = /^(\d+(?:\.\d+)?)\s*([a-z]+)[\s,]*/;
  while (rest) {
    const found = part.exec(rest);
    const unit = found ? UNIT_WORDS[found[2]!] : undefined;
    if (!found || unit === undefined) return null;
    total += Number(found[1]) * unit;
    rest = rest.slice(found[0].length);
  }
  return Math.round(total);
}

/** ms → "2h 30m" (its two largest units), "45s", "0s". */
export function formatDuration(ms: number): string {
  const parts: string[] = [];
  let rest = Math.max(0, Math.round(ms / 1000) * 1000);
  for (const [unit, size] of UNITS) {
    if (rest >= size && parts.length < 2) {
      parts.push(`${Math.floor(rest / size)}${unit}`);
      rest %= size;
    }
  }
  return parts.join(" ") || "0s";
}

/** A Discord timestamp that each reader sees in their own time zone: "<t:…:R>" says "in 5 minutes". */
export function timestamp(at: number | Date, style: "R" | "f" | "F" | "d" | "t" = "R"): string {
  const ms = typeof at === "number" ? at : at.getTime();
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/** An error's message, for logs and replies. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
