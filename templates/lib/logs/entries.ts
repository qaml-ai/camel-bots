// The log's entries: each is buffered (logs_buffer) and posted within 5 seconds, 10 embeds a message, a bulk delete's
// .txt on its own. Deleted and edited messages come from moderation's message cache when moderation is in the bot
// (its `moderation:deleted` and `moderation:edited`), else from this module's own (index.ts). Each entry belongs to a
// group (GROUPS), which posts in its own channel when one is set, else in the server log.
import type { AuditEvent, Ctx, Embed, MemberEvent, Message } from "camel-bots";
import { COLORS, LIMITS, channelMention, fitText, timestamp, userMention, type PostProblem } from "../core/index.ts";
import { LOG, SERVER_CHANGES, STAFF_ACTIONS, quoted } from "./copy.ts";
import type { LogsCore, LogsSettings } from "./settings.ts";

/** Entries posted by one flush, and the characters one message may hold (Discord's 6,000, with room for what it counts we don't). */
const FLUSH_ROWS = 50;
const EMBED_ROOM = LIMITS.embedTotal - 200;

/** Accounts younger than this are "new" for "Joins of new accounts". */
const NEW_ACCOUNT_MS = 7 * 86_400_000;

/** What's logged, in four groups. Each posts in its own channel when one is set, else in the server log. */
export const GROUPS = ["messages", "joins", "roles", "server"] as const;
export type Group = typeof GROUPS[number];
/** Each group's own channel (settings.ts). */
export const GROUP_CHANNEL = { messages: "messagesChannel", joins: "joinsChannel", roles: "rolesChannel", server: "serverChannel" } as const satisfies Record<Group, keyof LogsSettings>;
/** core.post's purposes: the server log's, and a group's own channel's, so one channel's refusals don't stop the others. */
export const PURPOSES = ["log", ...GROUPS.map(group => `log-${group}`)] as const;

/**
 * After a settings change, from /settings or the dashboard (the same function): kept text's expiry moves with Keep
 * message text for, and a log channel moved, cleared or set clears the log's problems.
 */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: LogsCore): Promise<void> {
  if (changed.includes("keepText")) {
    // Kept text now lasts for the new time from when it was sent.
    await ctx.sql.exec("update logs_messages set until = at + ? where guild_id = ?", (await core.settings(guild)).keepText, guild);
  }
  if (changed.includes("logChannel") || Object.values(GROUP_CHANNEL).some(key => changed.includes(key))) {
    // Each problem was about the channel its purpose had. Moving a group can leave a purpose unused and its problem
    // in /settings for good. The next entry tries the new channel and records a new problem if it refuses too.
    for (const purpose of PURPOSES) await core.problem(guild, purpose, null);
  }
}

export interface Logged { id: string; user: string; name: string; text: string; at: number }

/** Buffer an entry of a group; the flush timer posts it within 5 seconds. */
async function entry(ctx: Ctx, core: LogsCore, guild: string, to: Group, embed: Embed, file?: string): Promise<void> {
  await ctx.sql.exec(
    "insert into logs_buffer (guild_id, id, data, at) select ?, coalesce(max(id), 0) + 1, ?, ? from logs_buffer where guild_id = ?",
    guild, JSON.stringify(file === undefined ? { embed, to } : { embed, file, to }), Date.now(), guild);
  await core.timers.set({ guild, kind: "flush", key: guild, when: 5_000, sooner: true });
}

/** Whether a group is on: what it logs isn't all switched off. */
export function groupOn(settings: LogsSettings, group: Group): boolean {
  switch (group) {
    case "messages": return settings.logDeletes || settings.logEdits;
    case "joins": return settings.logJoins !== "off";
    case "roles": return settings.logRoles;
    case "server": return settings.logServer;
  }
}

/**
 * Whether a channel's messages are logged: a log is set, and it isn't one the log posts in (the server log, a group's
 * own) or a skipped channel.
 */
export const logged = (settings: LogsSettings, channel: string) => settings.logChannel !== null && channel !== settings.logChannel
  && !GROUPS.some(group => settings[GROUP_CHANNEL[group]] === channel) && !settings.logSkip.includes(channel);

/**
 * Each entry as the log posts it, from what happened. The log and the dashboard's samples both build them here.
 * `where` is the channel as the entry shows it (its mention).
 */
export const ENTRY = {
  deleted: (row: Logged, where: string): Embed => ({
    title: LOG.deleted, color: COLORS.bad, description: quoted(fitText(row.text, 1000)),
    fields: [{ name: "By", value: `${userMention(row.user)} ${row.name}`, inline: true }, { name: "In", value: where, inline: true }, { name: "Sent", value: timestamp(row.at), inline: true }],
    footer: { text: LOG.messageId(row.id) },
  }),
  bulk: (count: number, where: string): Embed => ({ title: LOG.bulk(count, where), color: COLORS.bad }),
  edited: (link: string, who: { user: string; name: string }, before: string, after: string, where: string): Embed => ({
    title: LOG.edited, color: COLORS.warn, description: LOG.goTo(link),
    fields: [
      { name: "Before", value: quoted(fitText(before, 1000)) }, { name: "After", value: quoted(fitText(after, 1000)) },
      { name: "By", value: `${userMention(who.user)} ${who.name}`, inline: true }, { name: "In", value: where, inline: true },
    ],
  }),
  member: (action: "join" | "leave", user: { id: string; name: string }, made: number): Embed => ({
    title: action === "join" ? LOG.joined : LOG.left, color: Date.now() - made < NEW_ACCOUNT_MS ? COLORS.warn : COLORS.muted,
    description: LOG.joinLine(`${userMention(user.id)} ${user.name}`, made),
  }),
  staff: (what: string, target: string, by: string, reason: string | null): Embed => ({ title: LOG.staffTitle(what), color: COLORS.muted, description: LOG.staffAction(target, by, reason) }),
  roles: (lines: readonly string[]): Embed => ({ title: LOG.roles, color: COLORS.brand, description: lines.join("\n") }),
  server: (what: string, name: string, by: string): Embed => ({ title: what, color: COLORS.muted, description: LOG.server(name, by) }),
};

/** A message's link in Discord. */
export const messageLink = (guild: string, channel: string, message: string) => `https://discord.com/channels/${guild}/${channel}/${message}`;

export async function logDeleted(ctx: Ctx, core: LogsCore, guild: string, channel: string, messages: readonly Logged[], count: number): Promise<void> {
  const settings = await core.settings(guild);
  if (!messages.length || !settings.logDeletes || !logged(settings, channel)) return;
  if (count > 1) {
    const text = messages.map(row => `[${new Date(row.at).toISOString().slice(11, 16)}] ${row.name}: ${row.text}`).join("\n");
    return entry(ctx, core, guild, "messages", ENTRY.bulk(count, channelMention(channel)), text);
  }
  await entry(ctx, core, guild, "messages", ENTRY.deleted(messages[0]!, channelMention(channel)));
}

export async function logEdited(ctx: Ctx, core: LogsCore, guild: string, channel: string, message: string, who: { user: string; name: string }, before: string, after: string): Promise<void> {
  const settings = await core.settings(guild);
  if (before === after || !settings.logEdits || !logged(settings, channel)) return;
  await entry(ctx, core, guild, "messages", ENTRY.edited(messageLink(guild, channel, message), who, before, after, channelMention(channel)));
}

/** Joins and leaves ("Joins of new accounts" by default; leaves only with "Every join and leave"). */
export async function logMember(event: MemberEvent, ctx: Ctx, core: LogsCore): Promise<void> {
  const settings = await core.settings(event.guild);
  if (!settings.logChannel || settings.logJoins === "off" || event.member.bot) return;
  const made = accountMadeAt(event.user.id), young = Date.now() - made < NEW_ACCOUNT_MS;
  if (event.action === "leave" ? settings.logJoins !== "all" : settings.logJoins === "new" && !young) return;
  await entry(ctx, core, event.guild, "joins", ENTRY.member(event.action, event.user, made));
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
  if (staff && target && settings.logRoles) return entry(ctx, core, guild, "roles", ENTRY.staff(staff, userMention(target), by, found.reason));
  if (found.action === "memberRoleUpdate" && settings.logRoles) {
    const lines = (found.changes ?? []).flatMap(change => (Array.isArray(change.new) ? (change.new as Array<{ name?: string }>) : [])
      .map(role => (change.key === "$add" ? LOG.gave(by, userMention(target), role.name ?? "a role") : LOG.took(by, userMention(target), role.name ?? "a role"))));
    if (lines.length) await entry(ctx, core, guild, "roles", ENTRY.roles(lines));
    return;
  }
  const what = SERVER_CHANGES[found.action];
  if (!what || !settings.logServer) return;
  const name = found.changes?.find(change => change.key === "name");
  const channel = found.action.startsWith("channel") || found.action.startsWith("permission");
  await entry(ctx, core, guild, "server", ENTRY.server(what, String(name?.new ?? name?.old ?? (channel ? channelMention(found.channel ?? target) : target)), by));
}

/** The characters Discord counts in an embed: its title, description, footer and fields (6,000 across a message's embeds). */
const embedChars = (embed: Embed) => (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.text.length ?? 0)
  + (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);

/** One message of the log, and the buffer rows it carries. */
type Packed = { ids: number[]; message: Message };
type Buffered = { id: number; data: string };
type Data = { embed: Embed; file?: string; to?: Group };

/** Buffered entries as messages, in order: embeds together up to 10 and under 6,000 characters, a bulk delete's file on its own. */
function pack(rows: ReadonlyArray<{ id: number; data: Data }>): Packed[] {
  const packed: Packed[] = [];
  let open: { ids: number[]; embeds: Embed[]; chars: number } | null = null;
  const close = () => { if (open) packed.push({ ids: open.ids, message: { embeds: open.embeds } }); open = null; };
  for (const { id, data } of rows) {
    if (data.file !== undefined) {
      close();
      packed.push({ ids: [id], message: { embeds: [data.embed], files: [{ name: "deleted-messages.txt", data: utf8(data.file), contentType: "text/plain" }] } });
      continue;
    }
    const chars = embedChars(data.embed);
    if (open && (open.embeds.length === LIMITS.embeds || open.chars + chars > EMBED_ROOM)) close();
    open ??= { ids: [], embeds: [], chars: 0 };
    open.ids.push(id);
    open.embeds.push(data.embed);
    open.chars += chars;
  }
  close();
  return packed;
}

/**
 * Where a group's entries post now: its own channel, else the server log. An entry buffered before groups (no `to`)
 * goes to the server log. The purpose is the server log's whenever that is the channel.
 */
export function targetOf(settings: LogsSettings, to: Group | undefined): { channel: string; purpose: string } | null {
  const channel = (to ? settings[GROUP_CHANNEL[to]] : null) ?? settings.logChannel;
  if (!channel) return null;
  // Groups sharing a channel share its first group's purpose, so they pack and stop together.
  return { channel, purpose: channel === settings.logChannel ? "log" : `log-${GROUPS.find(group => settings[GROUP_CHANNEL[group]] === channel)}` };
}

/** What a flush did: entries posted and dropped, whether Discord was busy, and each channel that refused (its purpose). */
export interface Flushed { posted: number; dropped: number; busy: boolean; refused: Array<{ purpose: string; problem: PostProblem }> }

/**
 * The flush timer: buffered entries posted in order, per channel (a group's own, or the server log), 10 embeds a
 * message at most and under Discord's 6,000 characters (a bulk delete's file on its own). A row leaves the buffer only
 * after its message was posted. A busy Discord means a try again in 30 seconds. A channel that can't be posted to (no
 * permission, a deleted channel) keeps its rows for the hour they live and tries again with the next entry, and the
 * other channels go on; core stops asking Discord after 3 refusals, per channel's purpose. A message Discord calls
 * invalid is dropped and isn't counted against the log. One it refuses for no reason about the channel ("other") is
 * dropped too, so it can't hold up the entries after it; that counts as a refusal.
 */
export async function flush(ctx: Ctx, core: LogsCore, guild: string): Promise<Flushed> {
  const done: Flushed = { posted: 0, dropped: 0, busy: false, refused: [] };
  const settings = await core.settings(guild);
  if (!settings.logChannel) {
    await ctx.sql.exec("delete from logs_buffer where guild_id = ?", guild);
    return done;
  }
  // The groups ("" for entries from before groups) whose channel refused in this run: their rows wait, the next read skips them.
  const stuck: string[] = [];
  for (let round = 0; round <= GROUPS.length; round++) {
    const rows = stuck.length
      ? await ctx.sql.query<Buffered>("select id, data from logs_buffer where guild_id = ? and coalesce(json_extract(data, '$.to'), '') not in (select value from json_each(?)) order by id limit ?", guild, JSON.stringify(stuck), FLUSH_ROWS)
      : await ctx.sql.query<Buffered>("select id, data from logs_buffer where guild_id = ? order by id limit ?", guild, FLUSH_ROWS);
    if (!rows.length) return done;
    // Each channel's rows, in the order its first one came.
    const targets = new Map<string, { channel: string; purpose: string; groups: Set<string>; rows: Array<{ id: number; data: Data }> }>();
    for (const row of rows) {
      const data = JSON.parse(row.data) as Data, target = targetOf(settings, data.to)!;
      const key = `${target.purpose}:${target.channel}`;
      const at = targets.get(key) ?? { ...target, groups: new Set<string>(), rows: [] };
      at.groups.add(data.to ?? "");
      at.rows.push({ id: row.id, data });
      targets.set(key, at);
    }
    let refused = false;
    for (const { channel, purpose, groups, rows: theirs } of targets.values()) {
      for (const { ids, message } of pack(theirs)) {
        const sent = await core.post({ guild, channel, purpose }, message);
        if (!sent.ok && sent.problem === "busy") {
          await core.timers.set({ guild, kind: "flush", key: guild, when: 30_000 });
          return { ...done, busy: true };
        }
        if (!sent.ok && (sent.problem === "invalid" || sent.problem === "other")) {
          console.warn(`[logs] dropped ${ids.length} entries Discord refused as they were: ${sent.text}`);
          if (sent.problem === "invalid") await core.problem(guild, purpose, null);
          done.dropped += ids.length;
        } else if (!sent.ok) {
          done.refused.push({ purpose, problem: sent.problem });
          stuck.push(...groups);
          refused = true;
          break;
        } else done.posted += ids.length;
        await ctx.sql.exec("delete from logs_buffer where guild_id = ? and id in (select value from json_each(?))", guild, JSON.stringify(ids));
      }
    }
    if (rows.length < FLUSH_ROWS) return done;
    // A full read: the next 50 go on in a second, or now past a channel that refused.
    if (!refused) {
      await core.timers.set({ guild, kind: "flush", key: guild, when: 1_000 });
      return done;
    }
  }
  await core.timers.set({ guild, kind: "flush", key: guild, when: 1_000 });
  return done;
}

/** How many entries wait to post, and when the oldest was logged (0 when none). */
export async function waiting(ctx: Ctx, guild: string): Promise<{ count: number; oldest: number }> {
  const [row] = await ctx.sql.query<{ count: number; oldest: number | null }>("select count(*) as count, min(at) as oldest from logs_buffer where guild_id = ?", guild);
  return { count: Number(row?.count ?? 0), oldest: Number(row?.oldest ?? 0) };
}

/**
 * Post them now (the dashboard, every log channel) and /settings' Recheck (its one channel): the stops cleared, as
 * Recheck clears them, then the flush the next entry's timer would run. What it did, and how many still wait.
 */
export async function postWaiting(ctx: Ctx, core: LogsCore, guild: string, purposes: readonly string[] = PURPOSES): Promise<Flushed & { left: number }> {
  for (const purpose of purposes) await core.problem(guild, purpose, null);
  const result = await flush(ctx, core, guild);
  return { ...result, left: (await waiting(ctx, guild)).count };
}

/** /settings' Recheck posts waiting entries at once. Without a server log, leave the buffer for later. */
export async function recheckLog(ctx: Ctx, core: LogsCore, guild: string, purpose: string): Promise<string | undefined> {
  if (!PURPOSES.some(known => known === purpose) || !(await core.settings(guild)).logChannel) return;
  const result = await postWaiting(ctx, core, guild, [purpose]);
  if (result.refused.some(r => r.purpose === purpose)) return LOG.recheck.still;
  if (result.posted > 0) return LOG.recheck.posted(result.posted, result.left);
  if (result.busy) return LOG.recheck.busy;
  if (result.dropped > 0) return LOG.recheck.dropped;
  return LOG.recheck.none;
}

/**
 * A test entry in each channel the log posts in now (the server log, and each group's own that is on), through that
 * channel's purpose, its stop cleared first as /settings' Recheck clears it: a refusal counts as an entry's would. Discord
 * busy stops there.
 */
export async function sendTest(core: LogsCore, guild: string, by: string): Promise<{ sent: number; total: number; busy: boolean; refused: Array<{ purpose: string; problem: PostProblem }> }> {
  const settings = await core.settings(guild), result = { sent: 0, total: 0, busy: false, refused: [] as Array<{ purpose: string; problem: PostProblem }> };
  if (!settings.logChannel) return result;
  const targets = new Map<string, { channel: string; purpose: string; groups: Group[] }>([[`log:${settings.logChannel}`, { channel: settings.logChannel, purpose: "log", groups: [] }]]);
  for (const group of GROUPS) {
    if (!groupOn(settings, group)) continue;
    const target = targetOf(settings, group)!, key = `${target.purpose}:${target.channel}`;
    const at = targets.get(key) ?? { ...target, groups: [] };
    at.groups.push(group);
    targets.set(key, at);
  }
  result.total = targets.size;
  for (const { channel, purpose, groups } of targets.values()) {
    await core.problem(guild, purpose, null);
    const rest = groups.length ? LOG.gets(groups.map(group => LOG.group[group])) : GROUPS.some(group => groupOn(settings, group)) ? LOG.ownChannels : LOG.allOff;
    const sent = await core.post({ guild, channel, purpose }, { embeds: [{ title: LOG.test, color: COLORS.brand, description: LOG.testLine(userMention(by), rest) }] });
    if (sent.ok) result.sent++;
    else if (sent.problem === "busy") return { ...result, busy: true };
    else result.refused.push({ purpose, problem: sent.problem });
  }
  return result;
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
