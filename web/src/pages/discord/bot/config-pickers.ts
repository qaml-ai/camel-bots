import { canonicalTimeZone, formatDuration, parseDuration, SNOWFLAKE, type ConfigOption, type ConfigValue } from "@shared/bot-config";
import type { ConfigChannel, ConfigRole, ConfigThread } from "@/api/types";

/** What a settings form holds while someone edits a field: text as typed (numbers, durations, zones), a switch, ids. */
export type ConfigEdit = string | boolean | string[];
/**
 * A choice in a picker. Kit 3's page fields add a person's picture (`avatar`), and a channel's kind and category
 * (`kind`, `group`), which a page's list draws as a mark and a heading.
 */
export type PickerTarget = { id: string; name: string; detail: string | null; color?: number; avatar?: string | null; kind?: string; group?: string | null };

/** A field's value as the form first shows it for editing: durations as "10m", numbers as text. */
export function editOf(option: ConfigOption, value: ConfigValue): ConfigEdit {
  if (option.type === "duration" && typeof value === "number") return formatDuration(value);
  if (option.type === "number" && typeof value === "number") return String(value);
  return Array.isArray(value) ? [...value] : typeof value === "number" ? String(value) : value;
}

const SPOKEN_UNITS: ReadonlyArray<readonly ["week" | "day" | "hour" | "minute" | "second", number]> = [["week", 604_800_000], ["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000], ["second", 1_000]];
/**
 * A length in words, in the person's language, to the window's own measure (`formatDuration`, its two largest units):
 * "1 minute" for 1m (never read as a month), "2 hours, 30 minutes" for 2h 30m, "1 day"; under a second, milliseconds.
 * Intl says the units, singular or plural, in every language the app has.
 */
export function durationText(ms: number, locale: string): string {
  const unit = (amount: number, name: string) => new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "long" }).format(amount);
  if (ms > 0 && ms < 1_000) return unit(Math.round(ms), "millisecond");
  const parts: string[] = [];
  let rest = Math.max(0, Math.round(ms / 1000) * 1000);
  for (const [name, size] of SPOKEN_UNITS) {
    if (rest >= size && parts.length < 2) { parts.push(unit(Math.floor(rest / size), name)); rest %= size; }
  }
  return parts.length ? new Intl.ListFormat(locale, { style: "long", type: "unit" }).format(parts) : unit(0, "second");
}

/**
 * A setting's value in words, for a line about it (the test settings a publish offers), never for editing: what the
 * Configuration window's field holds (`editOf`: a number as a number, a time zone by its name, text as it is), a choice
 * by its label, a switch On or Off, and a duration in words ("1 minute", where the field reads "1m"). `words`: the
 * app's words for on, off and an empty text, already translated, and the person's language.
 */
export function valueText(option: ConfigOption, value: ConfigValue, words: { on: string; off: string; empty: string; locale: string }): string {
  if (option.type === "boolean") return value === true ? words.on : words.off;
  if (option.type === "select") return option.choices.find(choice => choice.value === value)?.label ?? String(value);
  if (option.type === "duration" && typeof value === "number") return durationText(value, words.locale);
  const edit = editOf(option, value);
  const text = Array.isArray(edit) ? edit.join(", ") : String(edit);
  return text.trim() ? text : words.empty;
}

/** What an edit saves as; NaN for a number or duration that doesn't read as one (configValueProblem names it). */
export function valueOf(option: ConfigOption, edit: ConfigEdit): ConfigValue {
  if (option.type === "number") return typeof edit === "string" && edit.trim() === "" ? Number.NaN : Number(edit);
  if (option.type === "duration") return typeof edit === "string" ? parseDuration(edit) ?? Number.NaN : Number.NaN;
  if (option.type === "timezone" && typeof edit === "string") return canonicalTimeZone(edit) ?? edit.trim();
  return edit;
}

/** A setting's choices: the channels of the kinds it takes, or the roles; a channel with its kind and its category. */
export function targetsFor(option: ConfigOption, channels: ConfigChannel[] | undefined, roles: ConfigRole[] | undefined): PickerTarget[] | undefined {
  if (option.type === "channel" || option.type === "channels") return channelTargets(channels, option.channelTypes);
  if (option.type === "role" || option.type === "roles") return roleTargets(roles);
  return undefined;
}
/**
 * A server's channels as a picker offers them, as Discord's own lists them: of the given kinds (every kind when none
 * are given), each by its name alone with its kind (drawn as its mark, never a "#" in the name) and its category, the
 * grey word at the line's end. The dashboard's Settings say a kind other than text in grey too (page/pick.tsx).
 */
export function channelTargets(channels: ConfigChannel[] | undefined, kinds?: readonly string[]): PickerTarget[] | undefined {
  return channels?.filter(channel => !kinds || kinds.includes(channel.kind))
    .map(channel => ({ id: channel.id, name: channel.name, detail: channel.category, kind: channel.kind }));
}
/**
 * A server's channels as a page's channel field offers them (kit 3): of the given kinds, each with its kind (drawn as
 * its mark, never a word) and its category (a heading over its channels), in the server's order. Where the kinds name
 * "thread", the server's active `threads` follow their channel, set in under it: only under a channel the field offers
 * (one in `channels`, of its kinds), so a thread never sits under another channel. A thread whose channel isn't offered
 * (a forum's post when the field doesn't take forums) isn't either; one saved before still passes the server's check.
 */
export function channelChoices(channels: ConfigChannel[] | undefined, kinds?: readonly string[], threads?: readonly ConfigThread[]): PickerTarget[] | undefined {
  const under = new Map<string, ConfigThread[]>();
  if (kinds?.includes("thread")) for (const thread of threads ?? []) under.set(thread.parent, [...(under.get(thread.parent) ?? []), thread]);
  return channels?.flatMap(channel => !kinds || kinds.includes(channel.kind) ? [
    { id: channel.id, name: channel.name, detail: null, kind: channel.kind, group: channel.category },
    ...(under.get(channel.id) ?? []).map(thread => ({ id: thread.id, name: thread.name, detail: null, kind: "thread", group: channel.category })),
  ] : []);
}
/** A server's roles as a picker offers them, each with its colour. */
export const roleTargets = (roles: ConfigRole[] | undefined): PickerTarget[] | undefined => roles?.map(role => ({ id: role.id, name: `@${role.name}`, detail: null, color: role.color }));

/** The choices whose name or id has what was typed (case aside), in the server's order. */
export function searchTargets(targets: PickerTarget[], query: string): PickerTarget[] {
  const typed = query.trim().toLowerCase().replace(/^[#@]/, "");
  if (!typed) return targets;
  return targets.filter(target => target.name.toLowerCase().replace(/^[#@]/, "").includes(typed) || target.id === typed);
}

/**
 * A chosen id as the form names it: its channel's or role's name; "unavailable" when the server's list is known and it
 * isn't there (deleted since, or the bot can't see it any more); just the id when there is no list to look in.
 */
export function chosenLabel(id: string, targets: PickerTarget[] | undefined): { name: string; state: "listed" | "unavailable" | "unlisted" } {
  if (!targets) return { name: id, state: "unlisted" };
  const found = targets.find(target => target.id === id);
  return found ? { name: found.name, state: "listed" } : { name: id, state: "unavailable" };
}

/** A pasted channel or role: its id, or a mention of it (`<#id>`, `<@&id>`); null when it is neither. */
export const pastedId = (text: string): string | null => pastedOf(text);
/**
 * The same with a `kind` (a page's picker field, kit 3): only that kind's mention, `<#id>` a channel, `<@&id>` a role,
 * `<@id>` or `<@!id>` a person. With none, a channel's or a role's, as Settings takes them.
 */
export function pastedOf(text: string, kind?: "channel" | "role" | "member"): string | null {
  const mention = kind === "channel" ? /^<#(\d{15,21})>$/ : kind === "role" ? /^<@&(\d{15,21})>$/ : kind === "member" ? /^<@!?(\d{15,21})>$/ : /^<(?:#|@&)(\d{15,21})>$/;
  const id = mention.exec(text.trim())?.[1] ?? text.trim();
  return SNOWFLAKE.test(id) ? id : null;
}
