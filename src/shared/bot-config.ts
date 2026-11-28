/** A setting's value. Channel and role settings store Discord ids, never names; `channels` and `roles` arrays of them. */
export type ConfigValue = string | number | boolean | string[];
export type ConfigValues = Record<string, ConfigValue>;
/** The kinds of channel a channel setting may offer. Threads are not here: Discord's channel listing doesn't list them. */
export const CONFIG_CHANNEL_KINDS = ["text", "announcement", "voice", "stage", "forum", "media", "category"] as const;
export type ConfigChannelKind = (typeof CONFIG_CHANNEL_KINDS)[number];
interface ConfigOptionBase {
  label: string;
  /** Omitted means "guild": a server setting, whose server value falls back to the owner's bot-wide one. */
  scope?: "bot" | "guild";
  description?: string;
  group?: string;
  /** One literal: an array-valued option (`channels`, `roles`) is never a showIf target. */
  showIf?: { key: string; equals: string | number | boolean };
}
export type ConfigOption = ConfigOptionBase & (
  | { type: "boolean"; default: boolean }
  | { type: "text"; default: string; multiline?: boolean; /** Characters, at most 8,000. */ max?: number }
  | { type: "number"; default: number; min?: number; max?: number }
  | { type: "select"; default: string; choices: Array<{ label: string; value: string }> }
  // Discord pickers: server settings only, storing ids. "" or [] is "none set", their only default.
  | { type: "channel"; default: ""; /** Omitted: any kind. */ channelTypes?: ConfigChannelKind[]; /** What none set means. */ empty?: string }
  | { type: "channels"; default: string[]; channelTypes?: ConfigChannelKind[]; /** How many may be chosen. */ max?: number }
  | { type: "role"; default: ""; empty?: string }
  | { type: "roles"; default: string[]; max?: number }
  /** Milliseconds; people type "10m", "2h" or "1d". */
  | { type: "duration"; default: number; min?: number; max?: number }
  /** An IANA time zone name ("Europe/London"). */
  | { type: "timezone"; default: string }
);
export type ConfigSchema = Record<string, ConfigOption>;
/** Every field is a server setting unless it declares `scope: "bot"`. */
export const isServerField = (field: { scope?: "bot" | "guild" }) => (field.scope ?? "guild") === "guild";
export type PickerType = "channel" | "channels" | "role" | "roles";
/** A channel or role setting: its value is one server's ids, so it has no bot-wide value and is checked with that server. */
export const isPickerField = (field: { type: string }) => field.type === "channel" || field.type === "channels" || field.type === "role" || field.type === "roles";
/** Nothing chosen: "" or []. */
export const isUnset = (value: unknown) => value === "" || (Array.isArray(value) && value.length === 0);
/** Values compared by what they hold: arrays element by element, in order. */
export function sameConfigValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((entry, index) => entry === b[index]);
  return a === b;
}
/** A Discord id (GuildAccess's GUILD_ID rule). */
export const SNOWFLAKE = /^\d{15,21}$/;
/** A picker value's ids: "" is none. */
export const pickedIds = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : typeof value === "string" && value ? [value] : [];
export type ConfigOverrides = Record<string, { type: ConfigOption["type"]; value: ConfigValue }>;
// Bound the payload carried into the sandbox and, twice, in a change notification.
export const CONFIG_LIMITS = { schemaBytes: 32 * 1024, valuesBytes: 32 * 1024, text: 8_000 } as const;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
export function configValueProblem(option: ConfigOption, value: unknown): string | null {
  if (option.type === "boolean") return typeof value === "boolean" ? null : "Choose on or off";
  if (option.type === "number" || option.type === "duration") {
    if (typeof value !== "number" || !Number.isFinite(value)) return option.type === "duration" ? "Enter a duration like 10m, 2h or 1d" : "Enter a finite number";
    if (option.type === "duration" && (value < 0 || !Number.isInteger(value))) return "Enter a duration of 0 or more whole milliseconds";
    const shown = (limit: number) => option.type === "duration" ? formatDuration(limit) : String(limit);
    if (option.min !== undefined && value < option.min) return `Enter at least ${shown(option.min)}`;
    if (option.max !== undefined && value > option.max) return `Enter at most ${shown(option.max)}`;
    return null;
  }
  if (option.type === "channels" || option.type === "roles") {
    const what = option.type === "channels" ? "channel" : "role";
    if (!Array.isArray(value) || !value.every(id => typeof id === "string" && SNOWFLAKE.test(id))) return `Choose ${what}s by their Discord ids`;
    if (new Set(value).size !== value.length) return `Choose each ${what} once`;
    if (option.max !== undefined && value.length > option.max) return `Choose at most ${option.max}`;
    return null;
  }
  if (typeof value !== "string") return "Enter text";
  if (option.type === "channel" || option.type === "role") return value === "" || SNOWFLAKE.test(value) ? null : `Choose a ${option.type} by its Discord id`;
  if (option.type === "timezone") return canonicalTimeZone(value) === value ? null : "Enter a time zone like Europe/London or America/New_York";
  if (value.length > CONFIG_LIMITS.text) return `Use at most ${CONFIG_LIMITS.text} characters; keep documents in bot storage`;
  if (option.type === "text" && option.max !== undefined && value.length > option.max) return `Use at most ${option.max} characters`;
  if (option.type === "select" && !option.choices.some(choice => choice.value === value)) return "Choose one of the listed values";
  return null;
}
/**
 * What a layer may store: a valid value, and at the bot-wide layer a picker only unset. These types can't hold a
 * bot-wide server-specific id (docs/design/bot-config.md, "Guild pickers").
 */
export function layerValueProblem(option: ConfigOption, value: unknown, guildLayer: boolean): string | null {
  const problem = configValueProblem(option, value);
  if (problem || guildLayer || !isPickerField(option) || isUnset(value)) return problem;
  return "Channels and roles are chosen per server: choose a server first";
}

/**
 * The IANA name for what a person typed ("europe/london", "UTC", "GMT", or a city: "tokyo", "New York"), as Intl names
 * it; null when it isn't a zone. A value is valid when it is its own name here (configValueProblem).
 */
export function canonicalTimeZone(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  if (/^(utc|gmt|z|etc\/utc|etc\/gmt)$/i.test(text)) return "UTC";
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const lower = text.toLowerCase();
  // Names only: Intl also takes offsets like "+05:00", which aren't zones and don't follow daylight saving.
  if (/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(text)) {
    let resolved: string | undefined;
    try { resolved = new Intl.DateTimeFormat("en-US", { timeZone: text }).resolvedOptions().timeZone; }
    catch { /* not a zone's name: maybe a city */ }
    if (resolved) {
      if (resolved.toLowerCase() === lower) return resolved;
      // An alias. Engines differ on which name is "canonical" (America/Argentina/Buenos_Aires is America/Buenos_Aires
      // to Node's ICU), so it is kept as written, in the zone list's case when the list has it.
      return zones.find(zone => zone.toLowerCase() === lower) ?? text;
    }
  }
  // A city alone: the zone it names.
  const city = `/${lower.replace(/\s+/g, "_")}`;
  return zones.find(zone => zone.toLowerCase().endsWith(city)) ?? null;
}
/** Common zones for a time zone picker, labelled with places people know (the template core's /settings list). */
export const COMMON_TIME_ZONES: ReadonlyArray<readonly [string, string]> = [
  ["UTC", "UTC"], ["Pacific/Honolulu", "Honolulu"], ["America/Anchorage", "Anchorage"], ["America/Los_Angeles", "Los Angeles"], ["America/Denver", "Denver"],
  ["America/Chicago", "Chicago"], ["America/New_York", "New York"], ["America/Mexico_City", "Mexico City"], ["America/Bogota", "Bogotá and Lima"],
  ["America/Sao_Paulo", "São Paulo and Brasília"], ["America/Argentina/Buenos_Aires", "Buenos Aires"], ["Europe/London", "London and Lisbon"],
  ["Europe/Paris", "Paris, Berlin and Madrid"], ["Europe/Athens", "Athens, Helsinki and Kyiv"], ["Europe/Istanbul", "Istanbul"], ["Europe/Moscow", "Moscow"],
  ["Asia/Riyadh", "Riyadh"], ["Asia/Dubai", "Dubai"], ["Asia/Karachi", "Karachi"], ["Asia/Kolkata", "India"], ["Asia/Bangkok", "Bangkok and Jakarta"],
  ["Asia/Shanghai", "China, Singapore and Manila"], ["Asia/Tokyo", "Tokyo and Seoul"], ["Australia/Sydney", "Sydney"], ["Pacific/Auckland", "Auckland"],
];
/** The common zones as a time zone picker's options, for both of a bot's Settings (its page's and its dashboard's): the
 * zone's name, and the places it is known by beside it, unless the name already says them (no "America/Chicago ·
 * Chicago"). */
export const TIME_ZONE_OPTIONS: ReadonlyArray<{ value: string; label: string; detail?: string }> = COMMON_TIME_ZONES.map(([value, places]) => {
  const plain = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/[\s_/-]+/g, " ");
  return plain(value).includes(plain(places)) ? { value, label: value } : { value, label: value, detail: places };
});

const DURATION_UNITS: ReadonlyArray<readonly [string, number]> = [["w", 604_800_000], ["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1_000]];
const DURATION_WORDS: Readonly<Record<string, number>> = {
  ms: 1, s: 1_000, sec: 1_000, secs: 1_000, second: 1_000, seconds: 1_000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};
/** "90s", "10m", "2h 30m", "1d", "1 week" → ms; null when it isn't a duration. A bare number is minutes, as the template core reads it. */
export function parseDuration(text: string): number | null {
  const input = text.trim().toLowerCase();
  if (!input) return null;
  if (/^\d+(\.\d+)?$/.test(input)) return Math.round(Number(input) * 60_000);
  let total = 0, rest = input;
  const part = /^(\d+(?:\.\d+)?)\s*([a-z]+)[\s,]*/;
  while (rest) {
    const found = part.exec(rest);
    const unit = found ? DURATION_WORDS[found[2]!] : undefined;
    if (!found || unit === undefined) return null;
    total += Number(found[1]) * unit;
    rest = rest.slice(found[0].length);
  }
  return Math.round(total);
}
/** ms → "2h 30m" (its two largest units), "45s", "0s"; under a second, "250ms". */
export function formatDuration(ms: number): string {
  if (ms > 0 && ms < 1_000) return `${Math.round(ms)}ms`;
  const parts: string[] = [];
  let rest = Math.max(0, Math.round(ms / 1000) * 1000);
  for (const [unit, size] of DURATION_UNITS) {
    if (rest >= size && parts.length < 2) { parts.push(`${Math.floor(rest / size)}${unit}`); rest %= size; }
  }
  return parts.join(" ") || "0s";
}

export function resolveConfig(schema: ConfigSchema = {}, overrides: ConfigOverrides = {}, bounded = true): { values: ConfigValues; resetKeys: string[] } {
  const values: ConfigValues = {}, resetKeys: string[] = [];
  for (const [name, field] of Object.entries(schema)) {
    const saved = Object.hasOwn(overrides, name) ? overrides[name] : undefined;
    if (saved && (saved.type !== field.type || layerValueProblem(field, saved.value, false))) resetKeys.push(name);
    values[name] = saved && !resetKeys.includes(name) ? saved.value : field.default;
  }
  if (bounded && configValuesTooLarge(values)) {
    const saved = Object.keys(values).filter(name => !sameConfigValue(values[name], schema[name]!.default))
      .sort((a, b) => bytes(values[b]) - bytes(schema[b]!.default) - (bytes(values[a]) - bytes(schema[a]!.default)) || a.localeCompare(b));
    for (const name of saved) {
      values[name] = schema[name]!.default;
      if (!resetKeys.includes(name)) resetKeys.push(name);
      if (!configValuesTooLarge(values)) break;
    }
  }
  return { values, resetKeys };
}
export function configVisible(option: ConfigOption, values: ConfigValues): boolean {
  return !option.showIf || sameConfigValue(values[option.showIf.key], option.showIf.equals);
}
export function configValuesTooLarge(values: unknown): boolean { return bytes(values) > CONFIG_LIMITS.valuesBytes; }
export type ConfigSource = "default" | "bot" | "guild";

/** Resolve both layers before bounding: guild values fall back to bot values, then bot values to defaults. */
export function resolveConfigLayers(schema: ConfigSchema = {}, bot: ConfigOverrides = {}, guild?: ConfigOverrides, bounded = true) {
  const base = resolveConfig(schema, bot, false);
  const values = { ...base.values };
  const sources: Record<string, ConfigSource> = {};
  const resetKeys = new Set(base.resetKeys);
  for (const [name, field] of Object.entries(schema)) {
    sources[name] = Object.hasOwn(bot, name) && !base.resetKeys.includes(name) ? "bot" : "default";
    if (!isServerField(field) || !guild || !Object.hasOwn(guild, name)) continue;
    const saved = guild[name]!;
    if (saved.type !== field.type || configValueProblem(field, saved.value)) { resetKeys.add(name); continue; }
    values[name] = saved.value;
    sources[name] = "guild";
  }
  if (bounded && configValuesTooLarge(values)) {
    const fallBack = (source: ConfigSource, fallback: ConfigValues) => {
      const names = Object.keys(values).filter(name => sources[name] === source)
        .sort((a, b) => bytes(values[b]) - bytes(fallback[b]) - (bytes(values[a]) - bytes(fallback[a])) || a.localeCompare(b));
      for (const name of names) {
        values[name] = fallback[name]!;
        sources[name] = source === "guild" && Object.hasOwn(bot, name) && !base.resetKeys.includes(name) ? "bot" : "default";
        resetKeys.add(name);
        if (!configValuesTooLarge(values)) break;
      }
    };
    fallBack("guild", base.values);
    if (configValuesTooLarge(values)) fallBack("bot", Object.fromEntries(Object.entries(schema).map(([name, field]) => [name, field.default])));
  }
  const layer = guild ?? bot;
  const layerSource = guild ? "guild" : "bot";
  const overrides = Object.fromEntries(Object.keys(schema).filter(name => sources[name] === layerSource && Object.hasOwn(layer, name)).map(name => [name, values[name]!])) as ConfigValues;
  return { values, sources, overrides, resetKeys: [...resetKeys], inheritedValues: guild ? resolveConfig(schema, bot).values : Object.fromEntries(Object.entries(schema).map(([name, field]) => [name, field.default])) };
}
export interface BotConfigView {
  schema: ConfigSchema;
  values: ConfigValues;
  resetKeys: string[];
  revision: number;
  schemaVersion: string;
  guild: string | null;
  guilds: Array<{ id: string; name: string }>;
  overrides: ConfigValues;
  inheritedValues: ConfigValues;
  sources: Record<string, ConfigSource>;
  baseRevision: number;
  /** Servers whose merge with these values would pass 32 KiB, so reads there fall back (a bot-wide save still stands). */
  overflowingGuilds: string[];
}
export interface ConfigPatch {
  values: Record<string, ConfigValue | null>;
  revision: number;
  schemaVersion: string;
  resetAll?: boolean;
  baseRevision?: number;
}
/**
 * A bot-wide setting saved while testing whose value differs from what the live bot uses: offered for copying to the
 * live bot (on the first publish with settings, and from Configuration after). `value` is the test value, `live` what
 * the live bot resolves today (its default when nothing is set). Picker fields never appear: they have no bot-wide
 * value, only per-server ones.
 */
export interface TestSetting {
  key: string;
  field: ConfigOption;
  value: ConfigValue;
  live: ConfigValue;
}
