// Who an alert pings, and 🔔 Notify me. A channel's own ping role, else the server's (members' channels ping nobody),
// once per Ping again only after. A role bots can't ping is said on /settings and the setup card (`ping-role`), and the
// alert still posts. Notify me gives or takes a ping role of this server's only; Discord's "slow down" goes to the
// queue's moderation lane (100 role changes a minute, under camel's 120).
import type { Ctx, GuildRole, InteractionEvent } from "camel-bots";
import { errorText, isBusy, privately, roleMention, type Job } from "../core/index.ts";
import { COOLDOWN, NOTIFY_ME, PING_EVERYONE } from "./config.ts";
import type { StreamsCore, StreamsSettings } from "./settings.ts";
import { channelPingRoles, type Channel } from "./store.ts";
import { notMentionable, roleText } from "./views.ts";

/** The server's roles (for names in words and the mentionable check): none without Manage Roles, or when Discord won't say. */
export async function readRoles(ctx: Ctx, guild: string): Promise<GuildRole[]> {
  if (!NOTIFY_ME) return [];
  try { return await ctx.discord.listRoles(guild); } catch { return []; }
}

export const namesOf = (roles: readonly GuildRole[]) => new Map(roles.map(role => [role.id, role.name]));

/** The alert's ping: the role it gives with Notify me, and the mention its first line starts with ("" when quiet). */
export function pingFor(row: Channel, settings: StreamsSettings, now: number): { role: string | null; mention: string } {
  const role = row.source === "member" ? null : row.ping_role ?? settings.pingRole;
  const due = row.last_ping_at === null || now - row.last_ping_at >= settings.quietFor;
  const mention = !due || row.source === "member" ? "" : role ? roleMention(role) : PING_EVERYONE ? "@everyone" : "";
  return { role, mention };
}

/**
 * Whether bots can ping `role` here: the warning (also kept on /settings as `ping-role`), or null. Skipped without
 * Manage Roles (nothing to read) and with PING_EVERYONE (the bot pings any role then).
 */
export async function checkPingRole(ctx: Ctx, core: StreamsCore, guild: string, role: string, roles?: readonly GuildRole[]): Promise<string | null> {
  if (!NOTIFY_ME || PING_EVERYONE) return null;
  const all = roles ?? await readRoles(ctx, guild);
  if (!all.length) return null;
  const found = all.find(entry => entry.id === role);
  const text = !found ? "The ping role was deleted. Pick another one." : found.mentionable ? null : notMentionable(role, namesOf(all));
  await core.problem(guild, "ping-role", text);
  return text;
}

/** 🔔 Notify me (`streams:ping:<role>`): gives the role, or takes it back. */
export async function notifyClick(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string, role: string): Promise<void> {
  const user = event.user.id;
  // Silent: a double press does nothing.
  if (await core.cooldown(guild, user, "notify", COOLDOWN.notify)) return;
  const settings = await core.settings(guild);
  if (!role || (role !== settings.pingRole && !(await channelPingRoles(ctx, guild)).includes(role))) {
    await ctx.reply(privately("These pings aren't set up here any more."));
    return;
  }
  const add = !(await core.member(guild, user))?.roles.includes(role);
  try {
    await changeRole(ctx, guild, { user, role, add });
  } catch (error) {
    if (isBusy(error)) {
      // Role changes wait their turn in core's moderation lane rather than go past Discord's role rate.
      await core.queue.add(guild, "role", [{ user, role, add }], "moderation");
      await ctx.reply(privately("🔔 Done in a moment."));
      return;
    }
    const text = `I can't give ${roleText(role, namesOf(await readRoles(ctx, guild)).get(role))}. Staff need to move my role above it in Server Settings → Roles.`;
    core.log(`couldn't change role ${role}: ${errorText(error)}`);
    await core.problem(guild, "ping-role", text);
    await ctx.reply(privately(text));
    return;
  }
  await ctx.reply(privately(add ? "🔔 You'll be pinged when they go live or post a video. Press again to stop." : "🔕 You won't be pinged for these any more."));
}

type RoleChange = { user: string; role: string; add: boolean };

async function changeRole(ctx: Ctx, guild: string, change: RoleChange): Promise<void> {
  if (change.add) await ctx.discord.addRole(guild, change.user, change.role, { reason: "Stream alerts: Notify me" });
  else await ctx.discord.removeRole(guild, change.user, change.role, { reason: "Stream alerts: Notify me, pressed again" });
}

/** A Notify me that Discord asked to wait with: the queue tries it again (a throw waits a minute). */
export async function roleJob(job: Job, ctx: Ctx): Promise<void> {
  try {
    await changeRole(ctx, job.guild, job.data as RoleChange);
  } catch (error) {
    // Someone who left needs nothing; the rest (a slow down) is tried again.
    if (!/isn't a member/.test(errorText(error))) throw error;
  }
}
