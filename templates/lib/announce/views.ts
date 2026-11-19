// What announce looks like: a post as it is sent, repeats in words, and the time zone select, plus the small builders
// the other files use. Every time people see is a Discord timestamp, shown in each reader's own zone. Change the
// post's colour and layout in postMessage.
import type { Button, InteractionEvent, Ctx, LayoutComponent, LayoutContainer, Message, PickerSelect, Row } from "camel-bots";
import { COLORS, fillTemplate, fitText, joinList, userMention, zonedParts, type Repeat } from "../core/index.ts";
import { ZONES } from "../core/panel.ts";
import { EVERYONE, ROLE_PINGS, ROTATION, TEXT } from "./config.ts";

export const say = (text: string, values: Record<string, string | number> = {}) => fillTemplate(text, values);
export const button = (customId: string, label: string, style: Button["style"] = "secondary", extra: Partial<Button> = {}): Button => ({ type: "button", customId, label: fitText(label, 80), style, ...extra });
/** A row of the components given, leaving out those that are false or empty (a button only some cards have). */
export const row = (...components: Array<Row["components"][number] | null | undefined | false | "">): Row => ({ type: "row", components: components.filter(Boolean) as Row["components"] });
export const channelSelect = (customId: string, placeholder: string, channel?: string): PickerSelect =>
  ({ type: "channelSelect", customId, placeholder, channelTypes: ["text", "announcement"], ...(channel ? { defaults: [channel] } : {}) });
export const jump = (guild: string, channel: string, message: string) => `https://discord.com/channels/${guild}/${channel}/${message}`;
/** A private card: one container, its text and rows. */
export const panel = (text: string, rows: Row[] = [], color: number = COLORS.muted): Message =>
  ({ layout: [{ type: "container", accentColor: color, components: [{ type: "text", content: text }, ...rows] }], ephemeral: true });
/** A click's answer: its own message edited in place (through the interaction), or a new private one. */
export const show = (event: InteractionEvent, ctx: Ctx, message: Message) => (event.message ? ctx.discord.edit(event.message.id, message) : ctx.reply(message));
/** Copy that names one of announce's commands ({post}, {posts}, {remind}, {reminders}), as people type it in this bot. */
export const named = (core: { command(name: string): string }, text: string) => text.replace(/\{(post|posts|remind|reminders)\}/g, (_, name: string) => `/${core.command(name)}`);

/** "New York" for America/New_York, "UTC+02:00" for an offset. */
export const zoneName = (zone: string) => (/^[+-]/.test(zone) ? `UTC${zone}` : (zone.split("/").pop() ?? zone).replace(/_/g, " "));

/** "09:00" (or "9:0") → "9:00 AM". */
export function clockText(time: string): string {
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}
/** The other half of the day's clock time at `at`: "Make it 9:00 PM". */
export function otherHalf(at: number, zone: string): string {
  const p = zonedParts(at, zone);
  return clockText(`${(p.hour + 12) % 24}:${p.minute}`);
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** 1st, 2nd, 3rd, 4th … 31st (a day of the month). */
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** A repeat in words: "every Monday at 9:00 AM", "every other Friday at 8:00 PM", "every 6 hours". */
export function describeRule(rule: Repeat): string {
  if (rule.kind === "hours") return rule.every === 1 ? "every hour" : `every ${rule.every} hours`;
  const at = `at ${clockText(rule.time)}`;
  if (rule.kind === "daily") return `every ${(rule.every ?? 1) > 1 ? `${rule.every} days` : "day"} ${at}`;
  if (rule.kind === "weekdays") return `every weekday ${at}`;
  if (rule.kind === "monthly") return `every month on the ${ordinal(rule.day)} ${at}`;
  return `every ${rule.every === 2 ? "other " : ""}${joinList(rule.days.map(day => DAY_NAMES[day]!))} ${at}`;
}

/** A repeat in few words for a table: "Mon 9:00 AM", "Weekdays 6:00 PM", "1st of month 6:00 PM", "Every 6 hours". */
export function shortRule(rule: Repeat): string {
  if (rule.kind === "hours") return rule.every === 1 ? "Every hour" : `Every ${rule.every} hours`;
  const at = clockText(rule.time);
  if (rule.kind === "daily") return (rule.every ?? 1) > 1 ? `Every ${rule.every} days ${at}` : `Daily ${at}`;
  if (rule.kind === "weekdays") return `Weekdays ${at}`;
  if (rule.kind === "monthly") return `${ordinal(rule.day)} of month ${at}`;
  if (rule.days.length === 7) return `Daily ${at}`;
  const names = rule.days.map(day => DAY_NAMES[day]!.slice(0, 3)).join(", ");
  return `${rule.every === 2 ? "Every other " : ""}${names} ${at}`;
}

/** The time zone select (core's list, as /settings > General has it): each zone with its time now, so people pick the clock they see. */
export function zoneSelect(customId: string, placeholder: string = TEXT.pickZone): Row {
  const options = ZONES.map(([value, label]) => ({ value, label: `${label} · ${new Intl.DateTimeFormat("en-US", { timeZone: value, hour: "numeric", minute: "2-digit" }).format(Date.now())}` }));
  return row({ type: "select", customId, placeholder, options });
}

/** A post's variants: its text split at lines of only ---, empty ones dropped, 50 at most. */
export function variantsOf(body: string): string[] {
  const parts = body.split(/^\s*---\s*$/m).map(part => part.trim()).filter(Boolean);
  return (parts.length ? parts : [body]).slice(0, 50);
}

export interface PostLook {
  title: string; body: string; picture: string; variant: number; zone: string; style: string;
  color?: number;
  /** The 🔔 button, when this post pings the ping list; a role to ping at its top. */
  bell: boolean; role?: string | null; preview?: boolean;
}

/** A post as it is sent: a card (or plain), its placeholders ({date}, {time}, {count}) filled for when it goes out. */
export function postMessage(look: PostLook, at: number, count: number): Message {
  const variants = variantsOf(look.body);
  const index = ROTATION === "random" ? Math.floor(Math.random() * variants.length) : look.variant % variants.length;
  const parts = zonedParts(at, look.zone);
  const date = new Intl.DateTimeFormat("en-US", { timeZone: look.zone, weekday: "long", month: "long", day: "numeric" }).format(at);
  const quiet = (text: string) => {
    const roles = !ROLE_PINGS || look.preview ? text.replace(/<@&\d+>/g, "@role") : text;
    return !EVERYONE || look.preview ? roles.replace(/@(everyone|here)\b/g, "@\u200b$1") : roles;
  };
  const text = quiet(say(variants[index]!, { date, time: clockText(`${parts.hour}:${parts.minute}`), count }));
  const title = quiet(look.title);
  const role = look.role ? `<@&${look.role}>` : "";
  const image = /^https:\/\//i.test(look.picture) ? look.picture : "";
  const link = image ? "" : look.picture;
  const bell = look.bell ? [row(button("announce:bell", TEXT.bell))] : [];
  if (look.style === "plain") {
    const content = [role, title ? `**${title}**` : "", text, link].filter(Boolean).join("\n");
    return { content: fitText(content, 2000), ...(image ? { embeds: [{ image: { url: image } }] } : {}), components: bell };
  }
  const inner: LayoutComponent[] = [
    ...(role ? [{ type: "text" as const, content: role }] : []),
    { type: "text", content: fitText(`${title ? `## ${title}\n` : ""}${text}`, 3_400) },
    ...(image ? [{ type: "gallery" as const, items: [{ url: image }] }] : []),
    ...(link ? [{ type: "text" as const, content: link }] : []),
    ...bell,
  ];
  return { layout: [{ type: "container", accentColor: look.color ?? COLORS.brand, components: inner as LayoutContainer["components"] }] };
}

/** A message laid out as one container, whatever its look (a plain post in a preview). */
export function asContainer(message: Message): LayoutContainer {
  if (typeof message !== "string" && message.layout) return message.layout[0] as LayoutContainer;
  const plain = typeof message === "string" ? { content: message } : message;
  const picture = plain.embeds?.[0]?.image?.url;
  return { type: "container", components: [{ type: "text", content: plain.content || "…" }, ...(picture ? [{ type: "gallery" as const, items: [{ url: picture }] }] : []), ...(plain.components ?? [])] };
}

/** Mentions in lines of 80, 5 messages at most (400 people); past that, how many more. */
export function mentionLines(users: readonly string[], line: string, more: string): string[] {
  const lines: string[] = [];
  for (let at = 0; at < Math.min(users.length, 400); at += 80) lines.push(say(line, { mentions: users.slice(at, at + 80).map(userMention).join(" ") }));
  if (users.length > 400) lines.push(say(more, { count: users.length - 400 }));
  return lines;
}
