// What every economy file uses: `Here` (this event in one server), amounts, safe text, the server's days, cards and
// buttons, the log channel.
import type { Button, Ctx, InteractionEvent, LayoutComponent, LayoutContainer, LayoutMessage, Message, Row } from "camel-bots";
import { COLORS, escapeMarkdown, formatNumber, joinList, plural, zonedParts, zonedTime } from "../core/index.ts";
import type { EconomyCore, Values } from "./settings.ts";

/** The command group (`/coins daily`). Renaming it is this line. */
export const GROUP = "coins";
export const DAY = 86_400_000;

/**
 * This event in one server: its ctx and core, the server and the event's channel ("" for none), its economy settings,
 * now, and its day and time zone.
 */
export interface Here { ctx: Ctx; core: EconomyCore; guild: string; channel: string; s: Values; now: number; day: number; zone: string }

export async function here(ctx: Ctx, core: EconomyCore, guild: string, channel = ""): Promise<Here> {
  const now = Date.now(), zone = await core.timezone(guild);
  return { ctx, core, guild, channel, s: await core.settings(guild), now, zone, day: dayOf(now, zone) };
}

/** Read the settings again, after the module changed one (core.setSetting). */
export async function reread(h: Here): Promise<Values> {
  return (h.s = await h.core.settings(h.guild));
}

/** Discord permissions that let someone press economy's staff buttons: the click carries them (event.permissions). */
export const STAFF_PERMISSIONS: readonly string[] = ["administrator", "manageServer", "manageMessages"];

/**
 * Whether a click's presser may act as staff: one of the server's staff roles or its owner (core.isStaff), or one of
 * STAFF_PERMISSIONS, which every click carries, so no lookup. A button doesn't get `requires`, and an old card or a
 * changed role must not let someone past it.
 */
export async function staffOnly(h: Here, event: InteractionEvent): Promise<boolean> {
  if (event.permissions?.some(permission => STAFF_PERMISSIONS.includes(permission))) return true;
  return h.core.isStaff(h.guild, event.user.id);
}

/**
 * Staff powers a shop role can't have, with Discord's names for them: coins must never buy what only staff can give.
 * The same list as leveling's POWERS (lib/leveling/config.ts), which refuses them for level rewards; a module can't
 * import another's files, so it is kept here too. Change both together.
 */
export const STAFF_POWERS: Readonly<Record<string, string>> = {
  administrator: "Administrator", manageServer: "Manage Server", manageRoles: "Manage Roles", manageChannels: "Manage Channels",
  manageMessages: "Manage Messages", kick: "Kick Members", ban: "Ban Members", timeout: "Timeout Members",
  mentionEveryone: "Mention Everyone", manageNicknames: "Manage Nicknames", manageThreads: "Manage Threads",
};

/** A role's staff powers in words, in the list's order ("Manage Server and Ban Members"), or "" when it has none. */
export const staffPowers = (permissions: readonly string[]) =>
  joinList(Object.keys(STAFF_POWERS).filter(power => permissions.includes(power)).map(power => STAFF_POWERS[power]!));

/** One of economy's commands as members type it: "/daily" in a bot of economy alone, "/coins daily" beside others. */
export const cmd = (h: { core: EconomyCore }, name: string) => `/${h.core.command(name)}`;

/** A role by its name (a role mention would ping it once any module turns on role pings), or a mention without one. */
export const roleName = (id: string, name: string | null | undefined) => (name ? `@${safe(name)}` : `<@&${id}>`);

/** An amount as members see it: the server's emoji and the number ("🪙 1,250"). */
export const money = (h: { s: Values }, amount: number) => `${h.s.currencyEmoji} ${formatNumber(amount)}`;

/** Text someone typed (a note, a name), shown as written: markdown escaped, and an @ that can never ping. */
export const safe = (text: string) => noPing(escapeMarkdown(text));
/** Staff's own words (an item's message): markdown kept, but no pings. */
export const noPing = (text: string) => text.replace(/@/g, "@\u200b");
/** A note in quotes, after a space. */
export const quote = (note: string | null | undefined) => (note ? ` "${safe(note)}"` : "");
/** Lines with the empty ones left out. */
export const lines = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join("\n");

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

/**
 * A wait in words: "7 days", "12 hours", "30 minutes", "30 seconds". Each unit is rounded first and becomes the next
 * when it reaches it (59.6 minutes is "1 hour", never "60 minutes"); from 2 days on, and on a whole day, it is days.
 */
export function inWords(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return plural(seconds, "second");
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.round(ms / 3_600_000);
  if (hours < 48 && !(ms % DAY === 0)) return plural(hours, "hour");
  return plural(Math.round(ms / DAY), "day");
}

/** A whole number from `low` to `high`. */
export const roll = (low: number, high: number) => Math.min(low, high) + Math.floor(Math.random() * (Math.abs(high - low) + 1));

type Part = Exclude<LayoutComponent, LayoutContainer>;

/** A private card of parts (text, sections, rows; null, "" and empty rows left out): core's card(), with sections. */
export function box(parts: ReadonlyArray<Part | string | null | false | undefined>, ephemeral = true): LayoutMessage {
  const components = parts.filter((part): part is Part | string => !!part && !(typeof part !== "string" && part.type === "row" && !part.components.length))
    .map(part => (typeof part === "string" ? { type: "text" as const, content: part } : part));
  return { layout: [{ type: "container", accentColor: COLORS.brand, components }], ...(ephemeral ? { ephemeral: true } : {}) };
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

/** A role picker whose customId is `economy:<id>`: staff pick a role Discord knows, as a form's role select does. */
export const picker = (id: string, placeholder: string): Row =>
  ({ type: "row", components: [{ type: "roleSelect", customId: `economy:${id}`, placeholder }] });

/** A select whose customId is `economy:<id>`, of up to 25 options. */
export const select = (id: string, placeholder: string, options: Array<{ label: string; value: string }>, modal?: string): Row =>
  ({ type: "row", components: [{ type: "select", customId: `economy:${id}`, placeholder, options: options.slice(0, 25), ...(modal ? { modal } : {}) }] });

/** A line in the log channel, when the server has one. */
export async function log(h: Here, text: string): Promise<void> {
  if (h.s.logChannel) await h.core.post({ guild: h.guild, channel: h.s.logChannel, purpose: "log" }, text);
}
