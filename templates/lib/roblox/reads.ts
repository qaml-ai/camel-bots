// Small shared reads: whether ctx.roblox said "busy", the ranking key, the group's name, and the log channels. Roblox
// reads go through ctx.roblox only (cached by camel and shared by every bot on its nodes), never ctx.fetch.
import type { Ctx, GuildRole, InteractionEvent, RobloxGroup } from "camel-bots";
import { COLORS, errorText, isBusy } from "../core/index.ts";
import { RANKING, RANKING_SERVERS, TEXT } from "./config.ts";
import type { RobloxCore, Values } from "./settings.ts";
import { getPerson, getServer, updateServer } from "./store.ts";

/**
 * ctx.roblox's "Roblox's limit is used up: try again in N s" is core's isBusy; its timeout, 5xx and malformed-outage
 * answers ("didn't answer", "answered 5xx", "unexpected response", "try again in") are the same wait. Never treated as
 * "not a member" or a failure: existing roles stay untouched and the check tries again later.
 */
export function isRobloxBusy(error: unknown): boolean {
  return isBusy(error) || /didn't answer|answered 5\d\d|unexpected response|try again in \d|temporarily unavailable|\b(?:429|502|503|504)\b/i.test(errorText(error));
}

/** Most recent successful sync timestamp in this server (from individual checks or Update everyone), or null if never run. */
export async function lastSyncAt(ctx: Ctx, guild: string): Promise<number | null> {
  const rows = await ctx.sql.query<{ n: number }>(
    "select max(n) as n from roblox_counters where guild_id = ? and name in ('last_sync_at', 'everyone_done_at')", guild);
  const at = rows[0]?.n;
  return typeof at === "number" && at > 0 ? at : null;
}

export type GroupProbe =
  | { state: "none" }
  | { state: "ok"; group: RobloxGroup }
  | { state: "invalid" }
  | { state: "busy" };

/** Read-only group probe: distinguishes unconfigured, valid, missing/invalid group, and temporary Roblox rate limit/outage. */
export async function probeGroup(ctx: Ctx, id: number): Promise<GroupProbe> {
  if (id <= 0) return { state: "none" };
  try {
    const group = await ctx.roblox.group(id);
    return group ? { state: "ok", group } : { state: "invalid" };
  } catch (error) {
    if (isRobloxBusy(error)) return { state: "busy" };
    throw error;
  }
}

/** Discord permissions that make someone staff to the buttons: every click carries them, so no lookup. */
const STAFF_PERMISSIONS: readonly string[] = ["administrator", "manageServer", "manageMessages", "kick", "ban", "timeout"];

/** Whether a press may act as staff: a staff role or the owner, or the Discord permissions the click carries. */
export async function staffPress(event: InteractionEvent, core: RobloxCore): Promise<boolean> {
  if (event.permissions?.some(permission => STAFF_PERMISSIONS.includes(permission))) return true;
  return core.isStaff(event.guild!, event.user.id);
}

/** Setup and its pages are Manage Server's, as the command is: the presser's permissions come with the click. */
export function mayConfigure(event: InteractionEvent): boolean {
  return event.permissions?.some(permission => permission === "manageServer" || permission === "administrator") ?? false;
}

/** The roles below the bot's own (Discord gives only those); all of them when botRole can't be read. */
export async function rolesBelowBot(ctx: Ctx, guild: string, roles: readonly GuildRole[]): Promise<GuildRole[]> {
  const bot = await ctx.discord.botRole(guild).catch(() => null);
  return bot ? roles.filter(role => role.position < bot.position) : [...roles];
}

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/**
 * A Key name the bot uses: a secret's name that starts with ROBLOX_. A server's manager sets it, so it never names
 * another of the owner's secrets (the rank call would send that one to Roblox).
 */
export const validKeyName = (name: string) => SECRET_NAME.test(name) && /^ROBLOX_[A-Z0-9_]+$/.test(name) && !NOT_KEYS.includes(name);
/** The platform's own secret names (NON_FETCH_SECRETS) that start with ROBLOX_ but hold no Open Cloud key. */
const NOT_KEYS: readonly string[] = ["ROBLOX_GAME_SECRET"];

/**
 * A server the bot's owner or an editor didn't add the bot to (ctx.othersServer): one reached through its public link,
 * or a stranger's server on its own app. False with no server.
 */
export function othersServer(ctx: Ctx): boolean {
  return ctx.othersServer === true;
}

/** Whether ranking may use the owner's key in `guild` as this event sees it: one of the owner's servers, or one RANKING_SERVERS allows. */
export const rankingAllowed = (ctx: Ctx, guild: string) => !othersServer(ctx) || RANKING_SERVERS.includes(guild);

/**
 * The event's own server (core.eventGuild): a Discord event's there, a page call's, and with a database per server that
 * server's own work (its timers, queue and sweep). Null with no server, and on a lib/core older than eventGuild
 * (undefined there), so ranking fails closed.
 */
export function eventServer(core: RobloxCore): string | null {
  const guild: unknown = core.eventGuild;
  return typeof guild === "string" && guild ? guild : null;
}

/**
 * Why a rank can't change in `guild` from this event, or null when it can. Only from that server's own event, as
 * ctx.othersServer is that event's fact: a timer, the queue, the hourly trickle, a schedule or another server's event
 * never ranks (a pending application rank waits for one). And only in the owner's servers, or one RANKING_SERVERS lists.
 */
export function rankingBlocked(ctx: Ctx, core: RobloxCore, guild: string): "notHere" | "othersServer" | null {
  if (eventServer(core) !== guild) return "notHere";
  return rankingAllowed(ctx, guild) ? null : "othersServer";
}
export const blockedText = (why: "notHere" | "othersServer") => why === "othersServer" ? TEXT.othersServerRank : TEXT.rankNotHere;

/** Keep when a key was seen or refused, never its value. Page reads have no secrets. */
export async function markCounter(ctx: Ctx, guild: string, name: string): Promise<void> {
  await ctx.sql.exec("insert into roblox_counters (guild_id, name, n) values (?, ?, ?) on conflict (guild_id, name) do update set n = excluded.n", guild, name, Date.now());
}

/**
 * Whether the ranking key is saved under the Key name, recorded when that changes (one read, and a write only then):
 * `key_seen:<NAME>` or `key_missing:<NAME>` holds when the bot found it so. The value is never read or kept.
 */
export async function noteKey(ctx: Ctx, guild: string, settings: Values): Promise<void> {
  const name = settings.keyName.trim();
  // A server ranking isn't allowed in never learns which of the owner's secrets exist.
  if (!RANKING || !validKeyName(name) || !rankingAllowed(ctx, guild)) return;
  const now = ctx.secrets[name] !== undefined ? "key_seen" : "key_missing";
  const rows = await ctx.sql.query<{ name: string; n: number }>(
    "select name, n from roblox_counters where guild_id = ? and name in (?, ?)", guild, `key_seen:${name}`, `key_missing:${name}`);
  const seen = rows.find(row => row.name === `key_seen:${name}`)?.n ?? 0, missing = rows.find(row => row.name === `key_missing:${name}`)?.n ?? 0;
  const was = seen > missing ? "key_seen" : missing > seen ? "key_missing" : null;
  if (was !== now) await markCounter(ctx, guild, `${now}:${name}`);
}

export interface KeyState {
  state: "off" | "othersServer" | "noGroup" | "badName" | "missing" | "unknown" | "paused" | "refused" | "ready";
  name?: string; seenAt?: number; refusedAt?: number; pausedAt?: number; workedAt?: number;
}

/** The last observations from ordinary events: SQL only, safe in a page's data handler. */
export async function keyState(ctx: Ctx, guild: string, settings: Values, now: number): Promise<KeyState> {
  if (!RANKING) return { state: "off" };
  // Not the owner's server and not allowed: nothing about the key, its name or its rows.
  if (!rankingAllowed(ctx, guild)) return { state: "othersServer" };
  if (settings.group <= 0) return { state: "noGroup" };
  const name = settings.keyName.trim();
  if (!validKeyName(name)) return { state: "badName" };
  // A refusal is the key's (`key_refused:<NAME>`, cleared by any rank change that goes through); a pause is camel's.
  const rows = await ctx.sql.query<{ name: string; n: number }>(
    "select name, n from roblox_counters where guild_id = ? and name in (?, ?, ?, 'key_paused')", guild, `key_seen:${name}`, `key_missing:${name}`, `key_refused:${name}`);
  const at = (key: string) => rows.find(row => row.name === key)?.n;
  const seenAt = at(`key_seen:${name}`), missingAt = at(`key_missing:${name}`), refusedAt = at(`key_refused:${name}`), pausedAt = at("key_paused");
  const [worked] = await ctx.sql.query<{ at: number | null }>("select max(at) as at from roblox_ranks where guild_id = ? and by <> ''", guild);
  const workedAt = worked?.at ?? undefined;
  const state: KeyState["state"] = (missingAt ?? 0) > (seenAt ?? 0) ? "missing"
    : pausedAt !== undefined && now - pausedAt < 30 * 60_000 ? "paused"
    : (refusedAt ?? 0) > (workedAt ?? 0) ? "refused" : seenAt !== undefined ? "ready" : "unknown";
  return { state, name, ...(seenAt !== undefined ? { seenAt } : {}), ...(refusedAt !== undefined ? { refusedAt } : {}),
    ...(pausedAt !== undefined ? { pausedAt } : {}), ...(workedAt !== undefined ? { workedAt } : {}) };
}

/** The bot secret holding this server's ranking key, when ranking is on and the owner saved it; else null. */
export function rankingKey(ctx: Ctx, settings: Values): string | null {
  const name = settings.keyName.trim();
  return RANKING && validKeyName(name) && ctx.secrets[name] !== undefined ? name : null;
}

/** The server's group as Roblox has it now (cached by camel 10 minutes): its name kept for texts; gone, a problem. */
export async function readGroup(ctx: Ctx, core: RobloxCore, guild: string, id: number): Promise<RobloxGroup | null> {
  if (id <= 0) return null;
  const group = await ctx.roblox.group(id);
  if (!group) {
    await core.problem(guild, "roblox-group", TEXT.problemGroup(id, core.command("setup")));
    return null;
  }
  const server = await getServer(ctx, guild);
  if (server.group_name !== group.name) await updateServer(ctx, guild, { group_name: group.name });
  return group;
}

/** The server's group's name for texts, without a Roblox read: as setup or the last read saw it. */
export async function groupName(ctx: Ctx, guild: string, id: number): Promise<string> {
  return (await getServer(ctx, guild)).group_name || `group ${id}`;
}

/** One line in the log or rank log: an embed, so its mentions name people without pinging them. */
export async function logLine(core: RobloxCore, guild: string, channel: string | null, text: string, purpose: "log" | "ranks" = "log"): Promise<void> {
  if (channel) await core.post({ guild, channel, purpose }, { embeds: [{ description: text, color: purpose === "ranks" ? COLORS.brand : COLORS.muted }] });
}

/** A member's Roblox account: this server's row, else camel's link (one Discord call for someone not in the event). */
export async function linkOf(ctx: Ctx, guild: string, user: string): Promise<{ roblox: number; name: string } | null> {
  const row = await getPerson(ctx, guild, user);
  if (row?.status === "linked" && row.roblox_id && row.flag !== "unlinked") return { roblox: row.roblox_id, name: row.roblox_name };
  const link = await ctx.roblox.linked(user);
  return link ? { roblox: link.id, name: link.name } : null;
}

/**
 * A member's account as camel has it now: for a write, never this server's row, which can be a check (12 hours) behind
 * and still name the account they had before they relinked.
 */
export async function liveLinkOf(ctx: Ctx, user: string): Promise<{ roblox: number; name: string } | null> {
  const link = await ctx.roblox.linked(user);
  return link ? { roblox: link.id, name: link.name } : null;
}

/** A group's id from what someone typed: a roblox.com group or community link, or the number. */
export function groupIdFrom(text: string): number | null {
  const found = /(?:groups|communities)\/(\d+)/i.exec(text) ?? /^\s*(\d+)\s*$/.exec(text);
  return found ? Number(found[1]) : null;
}

/** Servers whose key state one sweep looks at, when one database holds every server: the rest wait for later hours. */
const KEY_SWEEP = 50;

/**
 * The hourly look at whether each server's ranking key is saved. With a database per server, each server's own sweep
 * looks at its own. With one database for every server, a slice an hour, from where the last hour stopped
 * (`key_sweep_at`, the shared row with no server), and never past the calls the member checks after it need.
 */
export async function noteKeys(ctx: Ctx, core: RobloxCore, guilds: readonly string[]): Promise<void> {
  const enough = () => core.callsLeft() > 300 && core.timeLeft() > 5_000;
  if (guilds.length <= 1) {
    for (const guild of guilds) if (enough()) await noteKey(ctx, guild, await core.settings(guild));
    return;
  }
  const sorted = [...guilds].sort();
  const [from] = await ctx.sql.query<{ n: number }>("select n from roblox_counters where guild_id = '' and name = 'key_sweep_at'");
  let at = (from?.n ?? 0) % sorted.length;
  for (let done = 0; done < Math.min(KEY_SWEEP, sorted.length) && enough(); done++) {
    await noteKey(ctx, sorted[at]!, await core.settings(sorted[at]!));
    at = (at + 1) % sorted.length;
  }
  await ctx.sql.exec("insert into roblox_counters (guild_id, name, n) values ('', 'key_sweep_at', ?) on conflict (guild_id, name) do update set n = excluded.n", at);
}
