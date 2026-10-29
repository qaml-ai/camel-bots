// Small helpers every economy file uses: amounts, safe text, the server's days, the log channel.
import type { Button, LayoutComponent, LayoutContainer, LayoutMessage, Message, Row } from "camel-bots";
import { COLORS, escapeMarkdown, formatNumber, plural, zonedParts, zonedTime } from "../core/index.ts";
import type { EconomyCore, Values } from "./settings.ts";

/** The command group (`/coins daily`). Renaming it is this line and COMMANDS' group in index.ts. */
export const GROUP = "coins";
export const DAY = 86_400_000;

/** A command as members type it: "/coins daily". */
export const cmd = (name: string) => `/${GROUP} ${name}`;

/** An amount as members see it: the server's emoji and the number ("🪙 1,250"). */
export const money = (s: Values, amount: number) => `${s.currencyEmoji} ${formatNumber(amount)}`;

/** Text someone typed (a note, a name), shown as written: markdown escaped, and an @ that can never ping. */
export const safe = (text: string) => noPing(escapeMarkdown(text));
/** Staff's own words (an item's message): markdown kept, but no pings. */
export const noPing = (text: string) => text.replace(/@/g, "@​");
/** A note in quotes. */
export const quote = (note: string | null | undefined) => (note ? ` "${safe(note)}"` : "");

/** A day as a number (days since 1970) in the server's time zone. */
export function dayOf(at: number, zone: string): number {
  if (zone === "UTC") return Math.floor(at / DAY);
  const p = zonedParts(at, zone);
  return Date.UTC(p.year, p.month - 1, p.day) / DAY;
}

/** When `day` starts in the server's time zone. */
export function dayStart(day: number, zone: string): number {
  const d = new Date(day * DAY);
  return zonedTime({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: 0, minute: 0 }, zone);
}

/** A wait in words: "3 days", "12 hours", "30 minutes". */
export function inWords(ms: number): string {
  if (ms >= DAY && ms % DAY === 0) return plural(ms / DAY, "day");
  if (ms >= 3_600_000) return plural(Math.round(ms / 3_600_000), "hour");
  return plural(Math.max(1, Math.round(ms / 60_000)), "minute");
}

/** A whole number from `low` to `high`. */
export const roll = (low: number, high: number) => Math.min(low, high) + Math.floor(Math.random() * (Math.abs(high - low) + 1));

type Part = Exclude<LayoutComponent, LayoutContainer>;

/** A card of parts (text, sections, rows; null, "" and empty rows left out): core's card(), with sections. */
export function box(parts: ReadonlyArray<Part | string | null | false | undefined>, ephemeral = true, color: number = COLORS.brand): LayoutMessage {
  const components = parts.filter((part): part is Part | string => !!part && !(typeof part !== "string" && part.type === "row" && !part.components.length))
    .map(part => (typeof part === "string" ? { type: "text" as const, content: part } : part));
  return { layout: [{ type: "container", accentColor: color, components }], ...(ephemeral ? { ephemeral: true } : {}) };
}

/** A message as an edit takes it: a private card edited in place stays private, and an edit can't say so. */
export function forEdit(message: Message): Message {
  if (typeof message === "string" || !message.ephemeral) return message;
  const { ephemeral: _, ...rest } = message;
  return rest as Message;
}

/** A section: text with a button beside it. */
export const beside = (text: string | string[], accessory: Button): Part => ({ type: "section", text, accessory });

/** A row of buttons, the missing ones left out. */
export const buttons = (...list: Array<Button | null | false>): Row => ({ type: "row", components: list.filter((one): one is Button => !!one) });

/** A button whose customId is `economy:<id>`. */
export const button = (id: string, label: string, style: Button["style"] = "secondary", more: Partial<Button> = {}): Button =>
  ({ type: "button", customId: `economy:${id}`, label, style, ...more });

/** A line in the log channel, when the server has one. */
export async function log(core: EconomyCore, s: Values, guild: string, text: string): Promise<void> {
  if (s.logChannel) await core.post({ guild, channel: s.logChannel, purpose: "log" }, text);
}
