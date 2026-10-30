// Who may do what, and how often. Slash commands check permissions with `requires`; buttons and selects have no
// `requires`, so check event.permissions for Discord permissions, or isStaff for the configured staff roles
// (fetchMember needs no manifest flag). Acting on a member checks role order (mayActOn). Members and the server are
// read once per event (member, server).
// Cooldowns keep one row per person and name.
import type { GuildMember, ServerInfo } from "camel-bots";
import type { Scope } from "./scope.ts";
import { moduleById } from "./scope.ts";
import { readSettings } from "./settings.ts";

/** A member as fetchMember gives them, read once per event (null when they aren't in the server). */
export function member(s: Scope, guild: string, user: string, fresh = false): Promise<GuildMember | null> {
  const key = `${guild}:${user}`;
  const known = s.members.get(key);
  if (known && !fresh) return known;
  const read = s.ctx.discord.fetchMember(guild, user);
  s.members.set(key, read);
  // A failed read isn't kept: the next asks Discord again.
  read.catch(() => { if (s.members.get(key) === read) s.members.delete(key); });
  return read;
}

/** The server as getServer gives it, read once per event. */
export function server(s: Scope, guild: string): Promise<ServerInfo> {
  const known = s.servers.get(guild);
  if (known) return known;
  const read = s.ctx.discord.getServer(guild);
  s.servers.set(guild, read);
  read.catch(() => { if (s.servers.get(guild) === read) s.servers.delete(guild); });
  return read;
}

/** A General page setting (core's): undefined when no module uses it (then it isn't on the page). */
async function general(s: Scope, guild: string, key: "staffRoles" | "timezone"): Promise<unknown> {
  const core = moduleById(s, "core");
  return core ? (await readSettings(s, core, guild))[key] : undefined;
}

export async function staffRoles(s: Scope, guild: string): Promise<string[]> {
  const roles = await general(s, guild, "staffRoles");
  return Array.isArray(roles) ? (roles as string[]) : [];
}

export async function serverZone(s: Scope, guild: string): Promise<string> {
  const zone = await general(s, guild, "timezone");
  return typeof zone === "string" && zone ? zone : "UTC";
}

/** Whether `user` has one of the server's staff roles (General) or owns the server; `roles`: theirs, when known. */
export async function isStaff(s: Scope, guild: string, user: string, roles?: readonly string[]): Promise<boolean> {
  const staff = await staffRoles(s, guild);
  if (staff.length) {
    const held = roles ?? (await member(s, guild, user))?.roles ?? [];
    if (held.some(role => staff.includes(role))) return true;
  }
  return (await server(s, guild)).owner === user;
}

/**
 * Whether `actor` may `verb` `target` (a ban, a timeout, a role): null when they may, else why not, in words for them.
 * Not themselves; nobody the server's owner; otherwise only members whose highest role is below the actor's (the owner
 * may act on anyone). Discord's own rule for the bot is separate: its role must be above the member's. Reads roles
 * (listRoles: `roles` or `moderation` in the manifest).
 */
export async function mayActOn(s: Scope, guild: string, actor: string, target: string, verb: string): Promise<string | null> {
  if (actor === target) return `You can't ${verb} yourself.`;
  const owner = (await server(s, guild)).owner;
  if (target === owner) return `Nobody can ${verb} the server's owner.`;
  if (actor === owner) return null;
  const theirs = await member(s, guild, target);
  if (!theirs) return null;
  const roles = await s.ctx.discord.listRoles(guild);
  const top = (held: readonly string[]) => Math.max(0, ...held.map(id => roles.find(role => role.id === id)?.position ?? 0));
  const mine = await member(s, guild, actor);
  return top(mine?.roles ?? []) > top(theirs.roles) ? null : `You can only ${verb} members whose highest role is below yours.`;
}

/** Whether the bot's role is above the member's. A failed read leaves Discord to decide. */
export async function botMayActOn(s: Scope, guild: string, target: string, verb: string): Promise<string | null> {
  try {
    if ((await server(s, guild)).owner === target) return `I can't ${verb} <@${target}>: they own this server.`;
    const mine = await s.ctx.discord.botRole(guild);
    const theirs = await member(s, guild, target);
    if (!theirs) return null;
    const roles = await s.ctx.discord.listRoles(guild);
    const top = Math.max(0, ...roles.filter(r => theirs.roles.includes(r.id)).map(r => r.position));
    return mine && mine.position > top ? null : `I can't ${verb} <@${target}>: their highest role is at or above mine. Move my role above theirs in Server Settings > Roles.`;
  } catch { return null; }
}

/** Whether a member has any of `roles` (their roles as fetchMember gives them). */
export function hasAnyRole(memberRoles: readonly string[], roles: readonly string[]): boolean {
  return roles.some(role => memberRoles.includes(role));
}

/** 0 when `user` may go now (the cooldown starts again), else the ms they still have to wait. */
export async function cooldown(s: Scope, module: string, guild: string, user: string, name: string, ms: number): Promise<number> {
  const now = Date.now();
  const started = await s.ctx.sql.query<{ until: number }>(
    `insert into core_cooldowns (guild, module, name, user_id, until) values (?, ?, ?, ?, ?)
     on conflict (guild, module, name, user_id) do update set until = excluded.until where core_cooldowns.until <= ? returning until`,
    guild, module, name, user, now + ms, now,
  );
  if (started.length) return 0;
  const [row] = await s.ctx.sql.query<{ until: number }>("select until from core_cooldowns where guild = ? and module = ? and name = ? and user_id = ?", guild, module, name, user);
  return Math.max(0, (row?.until ?? now) - now);
}
