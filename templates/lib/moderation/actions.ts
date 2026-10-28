// Acting on members: who may (mayActOn), doing it with the reason in the server's audit log (punish), saying Discord's
// refusals in plain words (refusalText), and telling the member by DM (tell). Commands and the strike ladder use these.
import type { Ctx } from "camel-bots";
import { errorText, fitText } from "../core/index.ts";

export type Person = { id: string; name: string };
export type Punishment =
  | { action: "timeout"; ms: number }
  | { action: "untimeout" }
  | { action: "kick" }
  | { action: "ban"; deleteDays?: number }
  | { action: "unban" };

/** Each action as a moderator says it ("time out Bo"), and the permission Discord wants the bot to have for it. */
const ACTIONS: Readonly<Record<Punishment["action"] | "delete", { verb: string; permission: string; roles: boolean }>> = {
  timeout: { verb: "time out", permission: "Timeout Members", roles: true },
  untimeout: { verb: "lift the timeout of", permission: "Timeout Members", roles: true },
  kick: { verb: "kick", permission: "Kick Members", roles: true },
  ban: { verb: "ban", permission: "Ban Members", roles: true },
  unban: { verb: "unban", permission: "Ban Members", roles: false },
  delete: { verb: "delete messages in", permission: "Manage Messages", roles: false },
};

/**
 * Whether `actor` may act on `target`: null when they may, else why not. Never on themselves or the server's owner;
 * the owner may act on anyone; anyone else only on members whose highest role is below their own (as Discord's own
 * moderation works). Someone not in the server (a ban by id) has no role to compare.
 */
export async function mayActOn(ctx: Ctx, guild: string, actor: string, target: string, verb: string): Promise<string | null> {
  if (actor === target) return `You can't ${verb} yourself.`;
  const server = await ctx.discord.getServer(guild);
  if (target === server.owner) return `Nobody can ${verb} the server's owner.`;
  if (actor === server.owner) return null;
  const roles = await ctx.discord.listRoles(guild);
  const top = (held: readonly string[]) => Math.max(0, ...held.map(id => roles.find(role => role.id === id)?.position ?? 0));
  const theirs = await ctx.discord.fetchMember(guild, target);
  if (!theirs) return null;
  const mine = await ctx.discord.fetchMember(guild, actor);
  return top(mine?.roles ?? []) > top(theirs.roles) ? null : `You can only ${verb} members whose highest role is below yours.`;
}

/** Do it, with `reason` in the server's audit log: null when done, else why Discord refused (refusalText). */
export async function punish(ctx: Ctx, guild: string, member: Person, what: Punishment, reason: string): Promise<string | null> {
  const options = { reason: fitText(reason, 300) };
  try {
    if (what.action === "timeout") await ctx.discord.timeout(guild, member.id, Math.max(1, Math.round(what.ms / 1000)), options);
    else if (what.action === "untimeout") await ctx.discord.timeout(guild, member.id, null, options);
    else if (what.action === "kick") await ctx.discord.kick(guild, member.id, options);
    else if (what.action === "ban") await ctx.discord.ban(guild, member.id, { ...options, deleteMessageSeconds: (what.deleteDays ?? 0) * 86_400 });
    else await ctx.discord.unban(guild, member.id, options);
    return null;
  } catch (error) {
    return refusalText(error, what.action, member.name);
  }
}

/** Why Discord refused an action, for the moderator (or the mod log): the bot's role, a permission, the member gone… */
export function refusalText(error: unknown, action: Punishment["action"] | "delete", who: string): string {
  const said = errorText(error);
  const { verb, permission, roles } = ACTIONS[action];
  if (/won't let the bot|lacks the .{1,60} permission|Missing Permissions|\(50013\)/.test(said)) {
    return roles
      ? `Discord won't let the bot ${verb} ${who}: the bot needs ${permission}, and its role must be above theirs (Server Settings > Roles). Nobody can ${verb} the server's owner.`
      : `Discord won't let the bot ${verb} ${who}: it needs ${permission} there.`;
  }
  if (/isn't a member/.test(said)) return `${who} isn't in this server.`;
  if (/isn't banned/.test(said)) return `${who} isn't banned here.`;
  if (/slow down|rate.?limit/i.test(said)) return "Too many moderation actions this minute: try again in a moment.";
  if (/stopped this bot's/.test(said)) return fitText(said, 300);
  return `Discord refused to ${verb} ${who}: ${fitText(said, 300)}`;
}

/** The audit log's reason: why, and which moderator asked (the bot is who Discord shows did it). */
export function auditReason(reason: string, by: Person | null): string {
  return by ? `${reason} (by ${by.name})` : reason;
}

/** The server's name, for DMs. */
export async function serverName(ctx: Ctx, guild: string): Promise<string> {
  try { return (await ctx.discord.getServer(guild)).name; } catch { return "the server"; }
}

/** DM a member: never throws (their DMs may be closed, or the bot's 10 DMs a minute used). Whether it was sent. */
export async function tell(ctx: Ctx, user: string, text: string): Promise<boolean> {
  try {
    await ctx.discord.dm(user, text);
    return true;
  } catch (error) {
    console.log(`[moderation] couldn't DM ${user}: ${errorText(error)}`);
    return false;
  }
}
