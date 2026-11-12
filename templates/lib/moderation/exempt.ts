// Who the rules leave alone, and who may press staff buttons. The owner, bots, trusted roles and staff are never
// punished by a rule (a rule's own skipped roles too); staff by role or by Discord permission (an admin or moderator
// whose role was never added in /setup) may press the cards' buttons.
import type { Ctx } from "camel-bots";
import { hasAnyRole, type Raid } from "../core/index.ts";
import { STAFF_PERMISSIONS } from "./config.ts";
import { rowOf, saveRow, type Server } from "./server.ts";
import { orNull } from "./act.ts";
import { serverFacts } from "./cases.ts";
import type { Hit } from "./respond.ts";
import type { ModCore, ModSettings } from "./settings.ts";

/** A member's Discord permissions by name, whatever their roles (the bot reads them); none when Discord won't say. */
const permissionsOf = async (ctx: Ctx, guild: string, user: string): Promise<readonly string[]> => (await orNull(ctx.discord.memberPermissions(guild, user))) ?? [];

/** Is this person let be by every rule: the owner, a bot, a trusted or skipped role, staff by role or by Discord permission? */
export async function exempt(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, user: string, skipRoles: readonly string[] = []): Promise<boolean> {
  const guild = server.guild;
  if ((await serverFacts(ctx, server)).owner === user) return true;
  const member = await orNull(core.member(guild, user));
  if (member?.bot) return true;
  const roles = member?.roles ?? [];
  if (hasAnyRole(roles, settings.trustedRoles) || hasAnyRole(roles, skipRoles)) return true;
  return (await core.isStaff(guild, user, roles)) || (await permissionsOf(ctx, guild, user)).some(permission => STAFF_PERMISSIONS.includes(permission));
}

/**
 * May this person press the cards' buttons: staff by role, the owner, or a moderator by Discord permission. Not staff
 * while they're timed out ("timedOut"): Discord then leaves a member only reading, whatever their roles. A staff role
 * is read from the member (core.member, once an event), which says that too; Discord's own permissions already leave
 * it out (a timed-out moderator by permission is no staff here, and told so).
 */
export async function mayPress(ctx: Ctx, core: ModCore, guild: string, user: string): Promise<boolean | "timedOut"> {
  const member = (await core.staffRoles(guild)).length ? await core.member(guild, user) : null;
  const staff = (await core.isStaff(guild, user, member?.roles)) || (await permissionsOf(ctx, guild, user)).some(permission => STAFF_PERMISSIONS.includes(permission));
  return staff && (member?.timedOutUntil ?? 0) > Date.now() ? "timedOut" : staff;
}

/**
 * Whether someone has a Discord permission (Administrator is every one): for the buttons that act on members. Discord's
 * answer alone: it gives the server's owner every permission, read fresh, so the owner kept in serverFacts (a day old,
 * maybe someone else's now) is no pass. When Discord won't say, no.
 */
export async function mayDo(ctx: Ctx, server: Server, user: string, permission: string): Promise<boolean> {
  return (await permissionsOf(ctx, server.guild, user)).some(found => found === permission || found === "administrator");
}

/** Is the author of a hit let be: `exempt`, or the rule skips age-restricted channels and this is one. */
export async function letBe(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, hit: Hit, raid: Raid | null): Promise<boolean> {
  // In a raid, a new account that sent the raid's message isn't staff: no Discord call for it.
  if (raid && hit.message.young && hit.message.first) return false;
  if (await exempt(ctx, core, server, settings, hit.message.user.id, hit.rule.skipRoles)) return true;
  return hit.rule.skipNsfw && (await ageRestricted(ctx, server, hit.message.channel));
}

/** Whether a channel is age-restricted (getChannel's nsfw), kept per channel for a day. */
async function ageRestricted(ctx: Ctx, server: Server, channel: string): Promise<boolean> {
  const kept = rowOf<Record<string, [boolean, number]>>(server.rows, "nsfw", {});
  const known = kept[channel];
  if (known && known[1] > Date.now() - 86_400_000) return known[0];
  const nsfw = (await orNull(ctx.discord.getChannel(channel)))?.nsfw === true;
  const entries = Object.entries({ ...kept, [channel]: [nsfw, Date.now()] as [boolean, number] }).slice(-200);
  await saveRow(ctx, server.guild, "nsfw", Object.fromEntries(entries));
  return nsfw;
}
