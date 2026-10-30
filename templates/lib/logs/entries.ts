// The log's entries: each is buffered (logs_buffer) and posted within 5 seconds, 10 embeds a message, a bulk delete's
// .txt on its own. Deleted and edited messages come from moderation's message cache when moderation is in the bot
// (its `moderation:deleted` and `moderation:edited`), else from this module's own (store.ts).
import type { AuditEvent, Ctx, Embed, MemberEvent, Message } from "camel-bots";
import { COLORS, LIMITS, channelMention, fitText, timestamp, userMention } from "../core/index.ts";
import { LOG, SERVER_CHANGES, STAFF_ACTIONS, quoted } from "./copy.ts";
import type { LogsCore, LogsSettings } from "./settings.ts";

/** Entries posted by one flush, and the characters one message may hold (Discord's 6,000, with room for what it counts we don't). */
const FLUSH_ROWS = 50;
const EMBED_ROOM = LIMITS.embedTotal - 200;

/** Accounts younger than this are "new" for "Only new accounts". */
const NEW_ACCOUNT_MS = 7 * 86_400_000;

export interface Logged { id: string; user: string; name: string; text: string; at: number }

/** Buffer an entry; the flush timer posts it within 5 seconds. */
async function entry(ctx: Ctx, core: LogsCore, guild: string, embed: Embed, file?: string): Promise<void> {
  await ctx.sql.exec(
    "insert into logs_buffer (guild_id, id, data, at) select ?, coalesce(max(id), 0) + 1, ?, ? from logs_buffer where guild_id = ?",
    guild, JSON.stringify(file === undefined ? { embed } : { embed, file }), Date.now(), guild);
  await core.timers.set({ guild, kind: "flush", key: guild, when: 5_000, sooner: true });
}

/** Whether a channel's messages are logged: a log is set, and it isn't the log itself or a skipped channel. */
export const logged = (settings: LogsSettings, channel: string) => settings.logChannel !== null && channel !== settings.logChannel && !settings.logSkip.includes(channel);

export async function logDeleted(ctx: Ctx, core: LogsCore, guild: string, channel: string, messages: readonly Logged[], count: number): Promise<void> {
  const settings = await core.settings(guild);
  if (!messages.length || !settings.logDeletes || !logged(settings, channel)) return;
  if (count > 1) {
    const text = messages.map(row => `[${new Date(row.at).toISOString().slice(11, 16)}] ${row.name}: ${row.text}`).join("\n");
    return entry(ctx, core, guild, { title: LOG.bulk(count, channelMention(channel)), color: COLORS.bad }, text);
  }
  const row = messages[0]!;
  await entry(ctx, core, guild, {
    title: LOG.deleted, color: COLORS.bad, description: quoted(fitText(row.text, 1000)),
    fields: [{ name: "By", value: `${userMention(row.user)} ${row.name}`, inline: true }, { name: "In", value: channelMention(channel), inline: true }, { name: "Sent", value: timestamp(row.at), inline: true }],
    footer: { text: row.id },
  });
}

export async function logEdited(ctx: Ctx, core: LogsCore, guild: string, channel: string, message: string, who: { user: string; name: string }, before: string, after: string): Promise<void> {
  const settings = await core.settings(guild);
  if (before === after || !settings.logEdits || !logged(settings, channel)) return;
  await entry(ctx, core, guild, {
    title: LOG.edited, color: COLORS.warn, description: LOG.goTo(`https://discord.com/channels/${guild}/${channel}/${message}`),
    fields: [
      { name: "Before", value: quoted(fitText(before, 1000)) }, { name: "After", value: quoted(fitText(after, 1000)) },
      { name: "By", value: `${userMention(who.user)} ${who.name}`, inline: true }, { name: "In", value: channelMention(channel), inline: true },
    ],
  });
}

/** Joins and leaves ("Only new accounts" by default; leaves only with "Everyone"). */
export async function logMember(event: MemberEvent, ctx: Ctx, core: LogsCore): Promise<void> {
  const settings = await core.settings(event.guild);
  if (!settings.logChannel || settings.logJoins === "off" || event.member.bot) return;
  const made = accountMadeAt(event.user.id), young = Date.now() - made < NEW_ACCOUNT_MS;
  if (event.action === "leave" ? settings.logJoins !== "all" : settings.logJoins === "new" && !young) return;
  await entry(ctx, core, event.guild, { title: event.action === "join" ? LOG.joined : LOG.left, color: young ? COLORS.warn : COLORS.muted, description: LOG.joinLine(`${userMention(event.user.id)} ${event.user.name}`, made) });
}

/** An audit entry: role changes, staff's bans, kicks and timeouts in Discord, server changes. This bot's own are left out. */
export async function logAudit(event: AuditEvent, ctx: Ctx, core: LogsCore): Promise<void> {
  const { entry: found, guild } = event;
  // This bot's own actions: camel writes "camel bot <name> (<its id>)", and moderation's carry "[case N]".
  if (found.reason && (found.reason.includes(`(${event.bot})`) || found.reason.includes("[case "))) return;
  const settings = await core.settings(guild);
  if (!settings.logChannel) return;
  const by = found.user ? userMention(found.user) : LOG.someone, target = found.target ?? "";
  const timeout = found.action === "memberUpdate" ? found.changes?.find(change => change.key === "communication_disabled_until") : undefined;
  const staff = STAFF_ACTIONS[found.action] ?? (timeout ? (timeout.new ? "Timed out" : "Timeout lifted") : null);
  if (staff && target && settings.logRoles) return entry(ctx, core, guild, { title: LOG.staffTitle(staff), color: COLORS.muted, description: LOG.staffAction(staff, userMention(target), by, found.reason) });
  if (found.action === "memberRoleUpdate" && settings.logRoles) {
    const lines = (found.changes ?? []).flatMap(change => (Array.isArray(change.new) ? (change.new as Array<{ name?: string }>) : [])
      .map(role => (change.key === "$add" ? LOG.gave(by, userMention(target), role.name ?? "a role") : LOG.took(by, userMention(target), role.name ?? "a role"))));
    if (lines.length) await entry(ctx, core, guild, { title: LOG.roles, color: COLORS.brand, description: lines.join("\n") });
    return;
  }
  const what = SERVER_CHANGES[found.action];
  if (!what || !settings.logServer) return;
  const name = found.changes?.find(change => change.key === "name");
  const channel = found.action.startsWith("channel") || found.action.startsWith("permission");
  await entry(ctx, core, guild, { title: what, color: COLORS.muted, description: LOG.server(what, String(name?.new ?? name?.old ?? (channel ? channelMention(found.channel ?? target) : target)), by) });
}

/** The characters Discord counts in an embed: its title, description, footer and fields (6,000 across a message's embeds). */
const embedChars = (embed: Embed) => (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.text.length ?? 0)
  + (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);

/** One message of the log, and the buffer rows it carries. */
type Packed = { ids: number[]; message: Message };

/** Buffered entries as messages, in order: embeds together up to 10 and under 6,000 characters, a bulk delete's file on its own. */
function pack(rows: ReadonlyArray<{ id: number; data: string }>): Packed[] {
  const packed: Packed[] = [];
  let open: { ids: number[]; embeds: Embed[]; chars: number } | null = null;
  const close = () => { if (open) packed.push({ ids: open.ids, message: { embeds: open.embeds } }); open = null; };
  for (const row of rows) {
    const data = JSON.parse(row.data) as { embed: Embed; file?: string };
    if (data.file !== undefined) {
      close();
      packed.push({ ids: [row.id], message: { embeds: [data.embed], files: [{ name: "deleted-messages.txt", data: utf8(data.file), contentType: "text/plain" }] } });
      continue;
    }
    const chars = embedChars(data.embed);
    if (open && (open.embeds.length === LIMITS.embeds || open.chars + chars > EMBED_ROOM)) close();
    open ??= { ids: [], embeds: [], chars: 0 };
    open.ids.push(row.id);
    open.embeds.push(data.embed);
    open.chars += chars;
  }
  close();
  return packed;
}

/**
 * The flush timer: buffered entries posted in order, 10 embeds a message at most and under Discord's 6,000 characters
 * (a bulk delete's file on its own). A row leaves the buffer only after its message was posted. A busy Discord means
 * a try again in 30 seconds. A log that can't be posted to (no permission, a deleted channel) keeps its rows for the
 * hour they live and tries again with the next entry; core stops asking Discord after 3 refusals. A message Discord
 * calls invalid is dropped and isn't counted against the log. One it refuses for no reason about the channel ("other")
 * is dropped too, so it can't hold up the entries after it; that counts as a refusal.
 */
export async function flush(ctx: Ctx, core: LogsCore, guild: string): Promise<void> {
  const channel = (await core.settings(guild)).logChannel;
  if (!channel) return void (await ctx.sql.exec("delete from logs_buffer where guild_id = ?", guild));
  const rows = await ctx.sql.query<{ id: number; data: string }>("select id, data from logs_buffer where guild_id = ? order by id limit ?", guild, FLUSH_ROWS);
  if (!rows.length) return;
  for (const { ids, message } of pack(rows)) {
    const sent = await core.post({ guild, channel, purpose: "log" }, message);
    if (!sent.ok && sent.problem === "busy") return core.timers.set({ guild, kind: "flush", key: guild, when: 30_000 });
    if (!sent.ok && (sent.problem === "invalid" || sent.problem === "other")) {
      console.warn(`[logs] dropped ${ids.length} entries Discord refused as they were: ${sent.text}`);
      if (sent.problem === "invalid") await core.problem(guild, "log", null);
    } else if (!sent.ok) return;
    await ctx.sql.exec("delete from logs_buffer where guild_id = ? and id in (select value from json_each(?))", guild, JSON.stringify(ids));
  }
  if (rows.length === FLUSH_ROWS) await core.timers.set({ guild, kind: "flush", key: guild, when: 1_000 });
}

/** When a Discord account was made, from its id. */
export function accountMadeAt(id: string): number {
  try { return Number(BigInt(id) >> 22n) + 1_420_070_400_000; } catch { return 0; }
}

/** Text as UTF-8 bytes, for a .txt file (the sandbox has no TextEncoder). */
function utf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(bytes);
}
