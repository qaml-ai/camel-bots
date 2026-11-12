// Sending to channels a server picked, safely. A channel can be deleted, hidden from the bot, or one it was never added
// to; a bot that keeps posting there fails on every schedule (one failed 1,791 times). post() catches Discord's
// refusals, counts them per server and purpose, stops after STOP_AFTER in a row (trying again every RETRY_MS), and
// shows the problem on the module's /settings page with a Recheck button. Problems a module notes itself
// (core.problem) show there too.
import type { Embed, LayoutComponent, LayoutMessage, Message } from "camel-bots";
import type { Scope } from "./scope.ts";
import type { ModuleProblem, PostProblem, PostResult, PostTarget } from "./module.ts";
import { LIMITS, channelMention, errorText, fitText } from "./text.ts";

/** Refusals in a row to one channel before post() stops trying there. */
export const STOP_AFTER = 3;
/** How long a stopped post waits before it tries once more (the server may have fixed it). */
export const RETRY_MS = 6 * 3_600_000;

export interface ProblemRow { module: string; purpose: string; channel_id: string; failures: number; kind: string; detail: string; at: number }

export async function post(scope: Scope, module: string, to: PostTarget, message: Message): Promise<PostResult> {
  if (!to.channel) return { ok: false, problem: "no_channel", text: "No channel is set for this." };
  const fitted = fitMessage(message);
  if (!fitted) return { ok: false, problem: "empty", text: "There was nothing to send." };
  const { sql, discord } = scope.ctx;
  const [state] = await sql.query<ProblemRow>(
    "select module, purpose, channel_id, failures, kind, detail, at from core_problems where guild = ? and module = ? and purpose = ?", to.guild, module, to.purpose);
  const sameChannel = state?.channel_id === to.channel;
  if (state && sameChannel && state.failures >= STOP_AFTER && Date.now() - state.at < RETRY_MS) {
    return { ok: false, problem: "stopped", text: state.detail };
  }
  try {
    const sent = await discord.send(to.channel, fitted);
    if (state) await clearProblem(scope, to.guild, module, to.purpose);
    return { ok: true, id: sent.id };
  } catch (error) {
    const said = errorText(error);
    const problem = classifyRefusal(said);
    if (problem === "busy") {
      console.warn(`[${module}] ${to.purpose}: Discord was busy, not sent this time: ${said}`);
      return { ok: false, problem, text: said };
    }
    const failures = (sameChannel ? state.failures : 0) + 1;
    const detail = refusalText(problem, to.channel, said);
    await saveProblem(scope, to.guild, module, to.purpose, { channel: to.channel, failures, kind: problem, detail });
    if (failures === STOP_AFTER) console.warn(`[${module}] ${to.purpose}: stopped posting in ${to.channel} after ${STOP_AFTER} refusals (shown in /settings): ${said}`);
    else console.warn(`[${module}] ${to.purpose}: not sent (${problem}): ${said}`);
    return { ok: false, problem, text: detail };
  }
}

/** What kind of refusal an error from ctx.discord.send is, by what camel-bots and Discord say. */
export function classifyRefusal(text: string): PostProblem {
  if (/isn't added to channel/.test(text)) return "not_added";
  if (/\(50013\)|Missing Permissions|lacks the .{1,60} permission/.test(text)) return "no_permission";
  if (/\(50001\)|Missing Access|can't see that channel/.test(text)) return "no_access";
  if (/\(10003\)|Unknown Channel|doesn't exist any more/.test(text)) return "gone";
  if (/^(\w*Error: )?invalid (message|layout|embed|components?)\b/i.test(text)) return "invalid";
  // Over what one event may do (200 Discord actions, 32 files, 48 MiB of files): the post goes through in a later event,
  // so it's no refusal.
  if (/slow down|rate.?limit|failed: 5\d\d|timed out|ECONNRESET|fetch failed|how fast the app opens DMs|Discord actions per event|an event has \d+ files at most|an event's files are [\d.]+ MiB at most/i.test(text)) return "busy";
  return "other";
}

function refusalText(problem: PostProblem, channel: string, said: string): string {
  const where = channelMention(channel);
  switch (problem) {
    case "not_added": return `The bot isn't added to ${where}. Add it there, or pick another channel.`;
    case "no_permission": return `The bot can't post in ${where}: its role needs Send Messages (and Embed Links) there.`;
    case "no_access": return `The bot can't see ${where}: its role needs View Channel there.`;
    case "gone": return `${where} was deleted. Pick another channel.`;
    case "invalid": return `Discord refused the message as the bot wrote it, a bug in the bot's code: ${fitText(said, 200)}`;
    default: return `Discord refused it in ${where}: ${fitText(said, 200)}`;
  }
}

export async function saveProblem(scope: Scope, guild: string, module: string, purpose: string, problem: { channel?: string; failures: number; kind: string; detail: string }) {
  await scope.ctx.sql.exec(
    `insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild, module, purpose) do update set channel_id = excluded.channel_id, failures = excluded.failures, kind = excluded.kind, detail = excluded.detail, at = excluded.at`,
    guild, module, purpose, problem.channel ?? "", problem.failures, problem.kind, fitText(problem.detail, 500), Date.now(),
  );
}

export async function clearProblem(scope: Scope, guild: string, module: string, purpose: string) {
  await scope.ctx.sql.exec("delete from core_problems where guild = ? and module = ? and purpose = ?", guild, module, purpose);
  if (scope.serverStorage && scope.guild !== null) {
    await scope.ctx.shared.sql.exec("delete from core_problems where guild = ? and module = ? and purpose = ?", guild, module, purpose);
  }
}

/** A server's problems, of one module or all, newest first. */
export async function listProblems(scope: Scope, guild: string, module?: string): Promise<ProblemRow[]> {
  const read = (sql: Scope["ctx"]["sql"]) => module === undefined
    ? sql.query<ProblemRow>("select module, purpose, channel_id, failures, kind, detail, at from core_problems where guild = ? order by at desc limit 50", guild)
    : sql.query<ProblemRow>("select module, purpose, channel_id, failures, kind, detail, at from core_problems where guild = ? and module = ? order by at desc limit 10", guild, module);
  const rows = await read(scope.ctx.sql);
  if (!scope.serverStorage || scope.guild === null) return rows;
  const shared = await read(scope.ctx.shared.sql);
  return [...rows, ...shared].sort((a, b) => b.at - a.at).slice(0, module === undefined ? 50 : 10);
}

/** A channel a problem's text names: `<#id>`, or the host's "channel <id>" (with its name, when it gave one). */
const CHANNEL = /<#(\d{15,21})>|\bchannel (\d{15,21})(?: \(#([^)]{1,100})\))?/gi;

/**
 * A module's problems in a server for a web page (core.problems): listProblems' rows, newest first, one per purpose,
 * their text in plain words. Only when a text names a channel is the server's channel list read (one listChannels,
 * which needs no flag): a channel not in it (deleted, hidden from the bot), or a read that fails, is "the channel".
 */
export async function plainProblems(scope: Scope, guild: string, module: string): Promise<ModuleProblem[]> {
  const purposes = new Set<string>();
  const rows: ProblemRow[] = [];
  for (const row of await listProblems(scope, guild, module)) {
    if (purposes.has(row.purpose)) continue;
    purposes.add(row.purpose);
    rows.push(row);
  }
  let names = new Map<string, string>();
  if (rows.some(row => new RegExp(CHANNEL.source, "i").test(row.detail))) {
    try {
      names = new Map((await scope.ctx.discord.listChannels(guild)).map(channel => [channel.id, channel.name]));
    } catch {
      // Said as "the channel".
    }
  }
  return rows.map(row => ({ purpose: row.purpose, kind: row.kind, text: plainText(row.detail, names), at: Number(row.at) }));
}

/**
 * A problem's words for a web page, with no Discord markup: a channel by `names` (its name by id), else "the
 * channel"; a role "the role", a person "someone", a command "/name", a time in UTC; no bare ids, bold, code or
 * spoiler marks, escapes, control or direction characters, or line breaks.
 */
export function plainText(text: string, names: ReadonlyMap<string, string>): string {
  const channel = (id: string, shown?: string) => {
    const name = names.get(id) ?? shown;
    return name ? `#${name}` : "the channel";
  };
  const time = (seconds: string) => {
    const at = new Date(Number(seconds) * 1000);
    return Number.isFinite(at.getTime()) ? `${at.toISOString().slice(0, 16).replace("T", " ")} UTC` : "a time";
  };
  return text
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(CHANNEL, (_, mention?: string, id?: string, shown?: string) => channel(mention ?? id!, shown))
    .replace(/<@&\d{15,21}>/g, "the role")
    .replace(/<@!?\d{15,21}>/g, "someone")
    .replace(/<\/([\w-]{1,32}(?: [\w-]{1,32}){0,2}):\d{15,21}>/g, "/$1")
    .replace(/<t:(-?\d{1,13})(?::[tTdDfFR])?>/g, (_, seconds: string) => time(seconds))
    .replace(/<a?:(\w{2,32}):\d{15,21}>/g, ":$1:")
    .replace(/\b\d{15,21}\b/g, "")
    .replace(/(?<!\\)(\*\*|__|~~|\|\||`)/g, "")
    .replace(/\\([^\w\s])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:;!?])(?=\s|$)/g, "$1")
    .replace(/(^|[.!?] )(the channel|the role|someone)\b/g, (_, lead: string, word: string) => lead + word[0]!.toUpperCase() + word.slice(1))
    .trim();
}

/**
 * A message cut to Discord's limits, its empty parts left out (an empty embed field is refused): content to 2,000
 * characters, embeds to theirs, a layout's texts to 4,000 in all. Null when nothing is left to send.
 */
export function fitMessage(message: Message): Message | null {
  if (typeof message === "string") return message.trim() ? fitText(message, LIMITS.content) : null;
  if (message.layout) return fitLayout(message);
  const content = message.content?.trim() ? fitText(message.content, LIMITS.content) : undefined;
  const embeds = fitEmbeds(message.embeds ?? []);
  if (!content && !embeds.length && !message.components?.length && !message.files?.length) return null;
  return { ...message, content, embeds: embeds.length ? embeds : undefined };
}

function fitEmbeds(embeds: readonly Embed[]): Embed[] {
  const fitted: Embed[] = [];
  for (const embed of embeds.slice(0, LIMITS.embeds)) {
    const fields = (embed.fields ?? []).filter(field => field.name?.trim() && field.value?.trim()).slice(0, LIMITS.embedFields)
      .map(field => ({ ...field, name: fitText(field.name, LIMITS.embedFieldName), value: fitText(field.value, LIMITS.embedFieldValue) }));
    const title = embed.title?.trim() ? fitText(embed.title, LIMITS.embedTitle) : undefined;
    const description = embed.description?.trim() ? fitText(embed.description, LIMITS.embedDescription) : undefined;
    const footer = embed.footer?.text?.trim() ? { text: fitText(embed.footer.text, LIMITS.embedFooter) } : undefined;
    if (!title && !description && !fields.length && !embed.image && !embed.thumbnail) continue;
    fitted.push({ ...embed, title, description, footer, fields: fields.length ? fields : undefined });
  }
  // Discord's 6,000 characters across a message's embeds: the longest descriptions give way.
  const size = () => fitted.reduce((sum, e) => sum + (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0)
    + (e.fields ?? []).reduce((all, field) => all + field.name.length + field.value.length, 0), 0);
  for (let over = size() - LIMITS.embedTotal; over > 0; over = size() - LIMITS.embedTotal) {
    const longest = fitted.reduce((best, e) => ((e.description?.length ?? 0) > (best.description?.length ?? 0) ? e : best));
    if (!longest.description || longest.description.length < 50) break;
    longest.description = fitText(longest.description, Math.max(40, longest.description.length - over));
  }
  return fitted;
}

/** One text of a layout, wherever it is (a text component, or one of a section's texts), to read and cut. */
type TextSlot = { read(): string; write(text: string): void };

function fitLayout(message: LayoutMessage): LayoutMessage | null {
  const layout = dropEmptyTexts(JSON.parse(JSON.stringify(message.layout)) as LayoutComponent[]);
  if (!layout.length) return null;
  const slots = textSlots(layout);
  const total = () => slots.reduce((sum, slot) => sum + slot.read().length, 0);
  for (let over = total() - LIMITS.layoutText; over > 0; over = total() - LIMITS.layoutText) {
    const longest = slots.reduce((best, slot) => (slot.read().length > best.read().length ? slot : best));
    const text = longest.read();
    if (text.length < 50) break;
    longest.write(fitText(text, Math.max(40, text.length - over)));
  }
  return { ...message, layout };
}

function dropEmptyTexts(components: LayoutComponent[]): LayoutComponent[] {
  const kept: LayoutComponent[] = [];
  for (const component of components) {
    if (component.type === "text" && !component.content.trim()) continue;
    if (component.type === "container") {
      const inner = dropEmptyTexts(component.components) as typeof component.components;
      if (inner.length) kept.push({ ...component, components: inner });
      continue;
    }
    if (component.type === "section") {
      const texts = (typeof component.text === "string" ? [component.text] : component.text).map(text => (text.trim() ? text : "…"));
      kept.push({ ...component, text: texts });
      continue;
    }
    kept.push(component);
  }
  return kept;
}

function textSlots(components: LayoutComponent[]): TextSlot[] {
  const slots: TextSlot[] = [];
  for (const component of components) {
    if (component.type === "text") slots.push({ read: () => component.content, write: text => { component.content = text; } });
    if (component.type === "container") slots.push(...textSlots(component.components));
    if (component.type === "section" && Array.isArray(component.text)) {
      const texts = component.text;
      texts.forEach((_, index) => slots.push({ read: () => texts[index]!, write: text => { texts[index] = text; } }));
    }
  }
  return slots;
}
