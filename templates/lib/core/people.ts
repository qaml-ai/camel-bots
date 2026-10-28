// Who may do what, and how often. Slash commands check permissions with `requires`; buttons and selects have no
// `requires`, so a staff button checks the person itself (isStaff: fetchMember needs no manifest flag). Cooldowns keep
// one row per person and name.
import type { Scope } from "./scope.ts";
import { moduleById } from "./scope.ts";
import { readSettings } from "./settings.ts";

/** A General page setting (core's): undefined when no module uses it (then it isn't on the page). */
async function general(scope: Scope, guild: string, key: "staffRoles" | "timezone"): Promise<unknown> {
  const core = moduleById(scope, "core");
  return core ? (await readSettings(scope, core, guild))[key] : undefined;
}

export async function staffRoles(scope: Scope, guild: string): Promise<string[]> {
  const roles = await general(scope, guild, "staffRoles");
  return Array.isArray(roles) ? (roles as string[]) : [];
}

export async function serverZone(scope: Scope, guild: string): Promise<string> {
  const zone = await general(scope, guild, "timezone");
  return typeof zone === "string" && zone ? zone : "UTC";
}

/** Whether `user` has one of the server's staff roles (General) or owns the server; `roles`: theirs, when known. */
export async function isStaff(scope: Scope, guild: string, user: string, roles?: readonly string[]): Promise<boolean> {
  const staff = await staffRoles(scope, guild);
  if (staff.length) {
    const held = roles ?? (await scope.ctx.discord.fetchMember(guild, user))?.roles ?? [];
    if (held.some(role => staff.includes(role))) return true;
  }
  const server = await scope.ctx.discord.getServer(guild);
  return server.owner === user;
}

/** Whether a member has any of `roles` (their roles as fetchMember gives them). */
export function hasAnyRole(memberRoles: readonly string[], roles: readonly string[]): boolean {
  return roles.some(role => memberRoles.includes(role));
}

/** 0 when `user` may go now (the cooldown starts again), else the ms they still have to wait. */
export async function cooldown(scope: Scope, module: string, guild: string, user: string, name: string, ms: number): Promise<number> {
  const now = Date.now();
  const started = await scope.ctx.sql.query<{ until: number }>(
    `insert into core_cooldowns (guild, module, name, user_id, until) values (?, ?, ?, ?, ?)
     on conflict (guild, module, name, user_id) do update set until = excluded.until where core_cooldowns.until <= ? returning until`,
    guild, module, name, user, now + ms, now,
  );
  if (started.length) return 0;
  const [row] = await scope.ctx.sql.query<{ until: number }>("select until from core_cooldowns where guild = ? and module = ? and name = ? and user_id = ?", guild, module, name, user);
  return Math.max(0, (row?.until ?? now) - now);
}
