// Joins and leaves (the `member` handler; it needs Discord's members intent: README.md): a new member's roles, their
// welcome card in the welcome channel, a DM (with WELCOME_DM on: config.ts); a goodbye when someone leaves. Roles and DMs go through the
// queue once others wait there (many joined at once) or Discord says slow down: 25 roles and 8 DMs a minute.
import type { CommandEvent, Ctx, MemberEvent } from "camel-bots";
import { channelMention, errorText, fillTemplate, joinList, privately, roleMention, type Job } from "../core/index.ts";
import { WELCOME_DM } from "./config.ts";
import type { WelcomeCore } from "./settings.ts";
import { changeRole, roleRefusal } from "./roles.ts";
import { placeholders, welcomeCard } from "./views.ts";

/** Queued work, as a job's data: a role to give, or a DM to send. */
type RoleJob = { user: string; role: string };
type DmJob = { user: string; text: string };

export async function memberJoined(event: MemberEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  // Apps joining get no welcome and no roles.
  if (event.member.bot) return;
  const guild = event.guild;
  const settings = await core.settings(guild);
  const server = await ctx.discord.getServer(guild);
  const values = placeholders(event.user, server);
  // Roles first: they may open the channels the card points to.
  await giveRoles(ctx, core, guild, event.user.id, settings.autoRoles);
  const channel = settings.channel ?? server.systemChannel;
  if (channel) await core.post({ guild, channel, purpose: "welcome" }, welcomeCard(event.user, settings, values));
  else await core.problem(guild, "welcome", "No welcome channel, and the server has no system channel: pick one in Welcome channel.");
  if (WELCOME_DM && settings.dm) await sendDm(ctx, core, guild, { user: event.user.id, text: fillTemplate(settings.dmMessage, values) });
}

export async function memberLeft(event: MemberEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  if (event.member.bot) return;
  const settings = await core.settings(event.guild);
  if (!settings.goodbye) return;
  const server = await ctx.discord.getServer(event.guild);
  const channel = settings.channel ?? server.systemChannel;
  if (channel) await core.post({ guild: event.guild, channel, purpose: "goodbye" }, fillTemplate(settings.goodbyeMessage, placeholders(event.user, server)));
}

/** `welcome test`: the card as a new member gets it, shown privately to whoever asked, with where it would go. */
export async function testCommand(event: CommandEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  const guild = event.guild;
  if (!guild) {
    await ctx.reply(privately("Welcomes are per server: use this in one."));
    return;
  }
  const settings = await core.settings(guild);
  const server = await ctx.discord.getServer(guild);
  const channel = settings.channel ?? server.systemChannel;
  const footer = [
    channel ? `Preview: new members get this in ${channelMention(channel)}.` : "Preview: no welcome channel yet, so nobody gets it. Pick one in /settings.",
    settings.autoRoles.length ? `They also get ${joinList(settings.autoRoles.map(roleMention))}.` : "",
    WELCOME_DM && settings.dm ? "And a DM." : "",
  ].filter(Boolean).join(" ");
  await ctx.reply({ ...welcomeCard(event.user, settings, placeholders(event.user, server), footer), ephemeral: true });
}

/** Give a new member their roles: now, or in the queue when others wait there or Discord says slow down. */
async function giveRoles(ctx: Ctx, core: WelcomeCore, guild: string, user: string, roles: readonly string[]): Promise<void> {
  const jobs: RoleJob[] = roles.map(role => ({ user, role }));
  if (!jobs.length) return;
  if ((await core.queue.pending(guild, "role")) > 0) {
    await core.queue.add(guild, "role", jobs, "moderation");
    return;
  }
  for (const [index, job] of jobs.entries()) {
    const result = await changeRole(ctx, guild, user, job.role, true, "Welcome: a role for joining");
    if (result.outcome === "busy") {
      await core.queue.add(guild, "role", jobs.slice(index), "moderation");
      return;
    }
    if (result.outcome === "refused") await core.problem(guild, "auto-roles", roleRefusal(job.role, result.said));
  }
}

async function sendDm(ctx: Ctx, core: WelcomeCore, guild: string, job: DmJob): Promise<void> {
  if ((await core.queue.pending(guild, "dm")) > 0 || (await dm(ctx, core, job)) === "busy") await core.queue.add(guild, "dm", [job], "dm");
}

/** A DM: someone with DMs from servers off just doesn't get it (logged). */
async function dm(ctx: Ctx, core: WelcomeCore, job: DmJob): Promise<"done" | "busy"> {
  try {
    await ctx.discord.dm(job.user, job.text);
  } catch (error) {
    if (/slow down|rate.?limit|limiting how fast/i.test(errorText(error))) return "busy";
    core.log(`welcome DM to ${job.user} not sent: ${errorText(error)}`);
  }
  return "done";
}

/** A queued role or DM. A cap reached throws, so the queue waits a minute and tries again. */
export async function welcomeJob(job: Job, ctx: Ctx, core: WelcomeCore): Promise<void> {
  if (job.kind === "dm") {
    if ((await dm(ctx, core, job.data as DmJob)) === "busy") throw new Error("slow down: the DM cap");
    return;
  }
  if (job.kind !== "role") return;
  const { user, role } = job.data as RoleJob;
  const result = await changeRole(ctx, job.guild, user, role, true, "Welcome: a role for joining");
  if (result.outcome === "busy") throw new Error("slow down: the moderation cap");
  if (result.outcome === "refused") await core.problem(job.guild, "auto-roles", roleRefusal(role, result.said));
}
