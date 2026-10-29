// The server log, once a "Server log" channel is set: deleted and edited messages (from the message cache, since
// Discord says neither what a deleted message said nor who deleted it), bulk deletes as one entry with a .txt, joins
// and leaves, role changes, staff's bans, kicks and timeouts in Discord (each kept as a case too), and server changes.
// Entries are buffered and posted every 5 seconds at most, 10 embeds a message. Never logged: bots, the Mod alerts and
// Server log channels, "Channels the log skips", the bot's own deletes (its cases cover them), and deletes of messages
// the cache doesn't have.
import type { AuditEvent, Ctx, Embed, MemberEvent, MessageDeletedEvent } from "camel-bots";
import { COLORS, channelMention, fitText, timestamp, userMention } from "../core/index.ts";
import { LOG, quoted } from "./copy.ts";
import { cachedMessages, markRemoved, type Cached } from "./store.ts";
import { newCase } from "./cases.ts";
import { youngerThan, accountMadeAt } from "./checks.ts";
import type { ModCore, ModSettings } from "./settings.ts";

/** Buffer an entry; the flush timer posts within 5 seconds. A bulk delete's `.txt` rides along. */
async function entry(ctx: Ctx, core: ModCore, guild: string, embed: Embed, file?: string): Promise<void> {
  await ctx.sql.exec(
    "insert into moderation_logbuf (guild_id, id, kind, data, at) select ?, coalesce(max(id), 0) + 1, ?, ?, ? from moderation_logbuf where guild_id = ?",
    guild, file ? "file" : "embed", JSON.stringify(file ? { embed, file } : { embed }), Date.now(), guild);
  await core.timers.set({ guild, kind: "log:flush", key: guild, when: 5_000, sooner: true });
}

/** Whether a channel's messages are logged. */
const logged = (settings: ModSettings, channel: string) =>
  settings.logChannel !== null && channel !== settings.logChannel && channel !== settings.alertChannel && !settings.logSkip.includes(channel);

export async function logEdit(ctx: Ctx, core: ModCore, settings: ModSettings, guild: string, before: Cached, after: string, channel: string): Promise<void> {
  if (!settings.logEdits || !logged(settings, channel)) return;
  await entry(ctx, core, guild, {
    title: LOG.edited, color: COLORS.warn,
    description: `[Go to it](https://discord.com/channels/${guild}/${channel}/${before.message_id})`,
    fields: [
      { name: "Before", value: quoted(fitText(before.text, 1000)) }, { name: "After", value: quoted(fitText(after, 1000)) },
      { name: "By", value: `${userMention(before.user_id)} ${before.user_name}`, inline: true }, { name: "In", value: channelMention(channel), inline: true },
    ],
  });
}

export async function onDeleted(event: MessageDeletedEvent, ctx: Ctx, core: ModCore): Promise<void> {
  const settings = await core.settings(event.guild);
  if (!settings.logDeletes || !logged(settings, event.channel)) return;
  const rows = (await cachedMessages(ctx, event.guild, event.messages)).filter(row => !row.removed);
  if (!rows.length) return;
  // Gone: nothing deletes them again (a scam's cleanup, a raid's).
  await markRemoved(ctx, event.guild, rows.map(row => row.message_id));
  if (event.messages.length > 1) {
    const text = rows.map(row => `[${new Date(row.at).toISOString().slice(11, 16)}] ${row.user_name}: ${row.text}`).join("\n");
    await entry(ctx, core, event.guild, { title: LOG.bulk(event.messages.length, channelMention(event.channel)), color: COLORS.bad }, text);
    return;
  }
  const row = rows[0]!;
  await entry(ctx, core, event.guild, {
    title: LOG.deleted, color: COLORS.bad, description: quoted(fitText(row.text, 1000)),
    fields: [{ name: "By", value: `${userMention(row.user_id)} ${row.user_name}`, inline: true }, { name: "In", value: channelMention(row.channel_id), inline: true }, { name: "Sent", value: timestamp(row.at), inline: true }],
    footer: { text: row.message_id },
  });
}

/** Joins and leaves ("Only new accounts" by default). */
export async function logMember(event: MemberEvent, ctx: Ctx, core: ModCore, settings: ModSettings): Promise<void> {
  if (!settings.logChannel || settings.logJoins === "off" || event.member.bot) return;
  const young = youngerThan(event.user.id, settings.newAccount);
  if (event.action === "leave" ? settings.logJoins !== "all" : settings.logJoins === "new" && !young) return;
  await entry(ctx, core, event.guild, { title: event.action === "join" ? LOG.joined : LOG.left, color: young ? COLORS.warn : COLORS.muted, description: LOG.joinLine(`${userMention(event.user.id)} ${event.user.name}`, accountMadeAt(event.user.id)) });
}

const STAFF_ACTIONS: Readonly<Record<string, string>> = { ban: "Banned", kick: "Kicked", unban: "Unbanned" };
const SERVER_CHANGES: Readonly<Record<string, string>> = {
  channelCreate: "Channel created", channelDelete: "Channel deleted", channelUpdate: "Channel changed", roleCreate: "Role created", roleDelete: "Role deleted",
  roleUpdate: "Role changed", permissionCreate: "Permissions changed", permissionUpdate: "Permissions changed", permissionDelete: "Permissions changed",
  webhookCreate: "Webhook made", botAdd: "Bot added", serverUpdate: "Server changed",
};

/** An audit log entry: role changes, staff's actions in Discord (a case each, no card) and server changes. This bot's own are left out. */
export async function onAudit(event: AuditEvent, ctx: Ctx, core: ModCore): Promise<void> {
  const { entry: found, guild } = event;
  // This bot's own actions: camel writes "camel bot <name> (<its id>)" and its reasons carry "[case N]".
  if (found.reason && (found.reason.includes(`(${event.bot})`) || found.reason.includes("[case "))) return;
  const settings = await core.settings(guild);
  const by = found.user ? userMention(found.user) : "someone";
  const target = found.target ?? "";
  const timeout = found.action === "memberUpdate" && found.changes?.find(change => change.key === "communication_disabled_until");
  const staff = STAFF_ACTIONS[found.action] ?? (timeout ? (timeout.new ? "Timed out" : "Timeout lifted") : null);
  if (staff && target) {
    await newCase(ctx, guild, { user_id: target, kind: `discord-${found.action === "memberUpdate" ? "timeout" : found.action}`, by_id: found.user ?? "", reason: found.reason ?? "", status: "right" });
    if (settings.logRoles && settings.logChannel) await entry(ctx, core, guild, { title: LOG.roles, color: COLORS.muted, description: LOG.staffAction(staff, userMention(target), by, found.reason) });
    return;
  }
  if (!settings.logChannel) return;
  if (found.action === "memberRoleUpdate" && settings.logRoles) {
    const lines: string[] = [];
    for (const change of found.changes ?? []) {
      const roles = Array.isArray(change.new) ? (change.new as Array<{ name?: string }>) : [];
      for (const role of roles) lines.push(change.key === "$add" ? LOG.gave(by, userMention(target), role.name ?? "a role") : LOG.took(by, userMention(target), role.name ?? "a role"));
    }
    if (lines.length) await entry(ctx, core, guild, { title: LOG.roles, color: COLORS.brand, description: lines.join("\n") });
    return;
  }
  const what = SERVER_CHANGES[found.action];
  if (what && settings.logServer) {
    const name = found.changes?.find(change => change.key === "name");
    const named = String(name?.new ?? name?.old ?? (found.action.startsWith("channel") || found.action.startsWith("permission") ? channelMention(found.channel ?? target) : target));
    await entry(ctx, core, guild, { title: what, color: COLORS.muted, description: LOG.server(what, named, by) });
  }
}

/** The flush timer: buffered entries, 10 embeds a message (a bulk delete's file on its own), then any left an hour are dropped. */
export async function flushLog(ctx: Ctx, core: ModCore, guild: string): Promise<void> {
  const rows = await ctx.sql.query<{ id: number; kind: string; data: string }>("select id, kind, data from moderation_logbuf where guild_id = ? order by id limit 50", guild);
  if (!rows.length) return;
  const settings = await core.settings(guild);
  await ctx.sql.exec("delete from moderation_logbuf where guild_id = ? and (id <= ? or at < ?)", guild, rows.at(-1)!.id, Date.now() - 3_600_000);
  if (!settings.logChannel) return;
  const to = { guild, channel: settings.logChannel, purpose: "log" };
  let embeds: Embed[] = [];
  for (const row of rows) {
    const data = JSON.parse(row.data) as { embed: Embed; file?: string };
    if (data.file !== undefined) {
      await core.post(to, { embeds: [data.embed], files: [{ name: "deleted-messages.txt", data: utf8(data.file), contentType: "text/plain" }] });
      continue;
    }
    embeds.push(data.embed);
    if (embeds.length === 10) { await core.post(to, { embeds }); embeds = []; }
  }
  if (embeds.length) await core.post(to, { embeds });
  if (rows.length === 50) await core.timers.set({ guild, kind: "log:flush", key: guild, when: 1_000 });
}

/** What welcome reads (core.module("moderation").joinLog): which joins this log shows ("off" with no log channel). */
export async function joinLog(core: ModCore, guild: string): Promise<"all" | "new" | "off"> {
  const settings = await core.settings(guild);
  return settings.logChannel ? settings.logJoins : "off";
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
