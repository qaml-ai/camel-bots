// Who may do what, and how often. Slash commands check permissions with `requires`; buttons and selects have no
// `requires`, so a staff button checks the person itself (isStaff). Cooldowns keep one row per person and name.
import type { Scope } from "./scope.ts";
import { moduleById } from "./scope.ts";
import { readSettings } from "./settings.ts";

/** Whether `user` has one of the server's staff roles (/settings, General) or owns the server. */
export async function isStaff(scope: Scope, guild: string, user: string): Promise<boolean> {
  const core = moduleById(scope, "core");
  const staffRoles = core ? ((await readSettings(scope, core, guild)).staffRoles as string[]) : [];
  if (staffRoles.length) {
    const member = await scope.ctx.discord.fetchMember(guild, user);
    if (member?.roles.some(role => staffRoles.includes(role))) return true;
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
