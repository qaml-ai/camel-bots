import { canonicalTimeZone, formatDuration, parseDuration, SNOWFLAKE, type ConfigOption, type ConfigValue } from "@shared/bot-config";
import type { ConfigChannel, ConfigRole } from "@/api/types";

/** What a settings form holds while someone edits a field: text as typed (numbers, durations, zones), a switch, ids. */
export type ConfigEdit = string | boolean | string[];
export type PickerTarget = { id: string; name: string; detail: string | null; color?: number };

/** A field's value as the form first shows it for editing: durations as "10m", numbers as text. */
export function editOf(option: ConfigOption, value: ConfigValue): ConfigEdit {
  if (option.type === "duration" && typeof value === "number") return formatDuration(value);
  if (option.type === "number" && typeof value === "number") return String(value);
  return Array.isArray(value) ? [...value] : typeof value === "number" ? String(value) : value;
}

/** What an edit saves as; NaN for a number or duration that doesn't read as one (configValueProblem names it). */
export function valueOf(option: ConfigOption, edit: ConfigEdit): ConfigValue {
  if (option.type === "number") return typeof edit === "string" && edit.trim() === "" ? Number.NaN : Number(edit);
  if (option.type === "duration") return typeof edit === "string" ? parseDuration(edit) ?? Number.NaN : Number.NaN;
  if (option.type === "timezone" && typeof edit === "string") return canonicalTimeZone(edit) ?? edit.trim();
  return edit;
}

/** A setting's choices: the channels of the kinds it takes, or the roles; each with what tells it apart (its category, its kind). */
export function targetsFor(option: ConfigOption, channels: ConfigChannel[] | undefined, roles: ConfigRole[] | undefined): PickerTarget[] | undefined {
  if (option.type === "channel" || option.type === "channels") {
    return channels?.filter(channel => !option.channelTypes || option.channelTypes.includes(channel.kind))
      .map(channel => ({ id: channel.id, name: channel.kind === "category" ? channel.name : `#${channel.name}`, detail: channel.category, kind: channel.kind }))
      .map(({ kind, ...target }) => ({ ...target, detail: [target.detail, kind === "text" ? null : kind].filter(Boolean).join(" · ") || null }));
  }
  if (option.type === "role" || option.type === "roles") return roles?.map(role => ({ id: role.id, name: `@${role.name}`, detail: null, color: role.color }));
  return undefined;
}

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
export function pastedId(text: string): string | null {
  const id = /^<(?:#|@&)(\d{15,21})>$/.exec(text.trim())?.[1] ?? text.trim();
  return SNOWFLAKE.test(id) ? id : null;
}
