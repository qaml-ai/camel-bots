// Giving and taking roles (join roles now or through the queue, under camel's 30 role changes a minute), what
// Discord's refusals mean in plain words, and the checks on what staff may put in a menu or give on joining: never a
// role above their own, a bot's, a staff role, a level reward, verification's role, the agreeing role, or one with
// staff powers. Role menus (picker.ts) and I agree (rules.ts) use changeRole too.
import type { Ctx, GuildRole } from "camel-bots";
import { classifyRefusal, errorText, escapeMarkdown, isBusy, roleMention, userMention, type Job } from "../core/index.ts";
import { POWERS, STAFF_WORDS } from "./config.ts";
import type { WelcomeCore, WelcomeSettings } from "./settings.ts";
import { setState } from "./store.ts";
import { logLine } from "./log.ts";

/** done (a member who left needs nothing), busy (a cap: try later), gone (the role was deleted), or refused. */
export type Outcome = "done" | "busy" | "gone" | "refused";
/** A role to give someone, as a queued job's data. */
type RoleJob = { user: string; role: string };
const HOUR = 3_600_000;

export async function changeRole(ctx: Ctx, guild: string, user: string, role: string, add: boolean, reason: string): Promise<Outcome> {
  try {
    if (add) await ctx.discord.addRole(guild, user, role, { reason });
    else await ctx.discord.removeRole(guild, user, role, { reason });
    return "done";
  } catch (error) {
    const said = errorText(error);
    // Discord or camel saying wait: a rate limit, a cap, a backlog, a 5xx, or the event's own cap on Discord actions.
    if (isBusy(error) || classifyRefusal(said) === "busy") return "busy";
    if (/isn't a member/i.test(said)) return "done";
    if (/role isn't in this server/i.test(said)) return "gone";
    console.warn(`[welcome] couldn't ${add ? "give" : "take"} role ${role}: ${said}`);
    return "refused";
  }
}

/** Join roles (or bots' roles): now, or into the queue when others wait there, a batch is waiting, or Discord says slow down. */
export async function giveRoles(ctx: Ctx, core: WelcomeCore, guild: string, settings: WelcomeSettings, user: string, roles: readonly string[], queueFirst: boolean): Promise<void> {
  if (!roles.length) return;
  if (queueFirst || (await core.queue.pending(guild, "role")) > 0) {
    await core.queue.add(guild, "role", roles.map(role => ({ user, role })), "moderation");
    return;
  }
  for (const [index, role] of roles.entries()) {
    const outcome = await changeRole(ctx, guild, user, role, true, "Welcome: a role for joining");
    if (outcome === "busy") {
      await core.queue.add(guild, "role", roles.slice(index).map(left => ({ user, role: left })), "moderation");
      return;
    }
    if (outcome !== "done") await joinRoleRefused(ctx, core, guild, settings, user, role, outcome);
  }
}

/** A queued join role. A cap reached throws, so the queue waits a minute and tries again. */
export async function roleJob(job: Job, ctx: Ctx, core: WelcomeCore): Promise<void> {
  const { user, role } = job.data as RoleJob;
  const outcome = await changeRole(ctx, job.guild, user, role, true, "Welcome: a role for joining");
  if (outcome === "busy") throw new Error("slow down: the moderation cap");
  if (outcome !== "done") await joinRoleRefused(ctx, core, job.guild, await core.settings(job.guild), user, role, outcome);
}

/** Shown in /settings and the setup checklist; in the join log once an hour at most. */
async function joinRoleRefused(ctx: Ctx, core: WelcomeCore, guild: string, settings: WelcomeSettings, user: string, role: string, outcome: Outcome): Promise<void> {
  if (outcome === "gone") {
    await core.problem(guild, "join-roles", `${roleMention(role)} was deleted, so new members don't get it. Pick the join roles again.`);
    return;
  }
  await core.problem(guild, "join-roles", `I couldn't give ${roleMention(role)}. Make sure I have Manage Roles, and move my role above ${roleMention(role)} in Server Settings > Roles.`);
  await setState(ctx, guild, { roleProblem: role });
  if (!settings.logChannel || (await core.cooldown(guild, role, "log-role", HOUR)) > 0) return;
  // A post's role mention could ping it: the log names the role instead.
  const name = await ctx.discord.listRoles(guild).then(found => found.find(one => one.id === role)?.name ?? "a role", error => {
    if (isBusy(error)) return "a role";
    throw error;
  });
  await logLine(ctx, core, guild, settings, "role", user, `⚠️ I couldn't give @${escapeMarkdown(name)} to ${userMention(user)}. Move my role above it in Server Settings > Roles.`);
}

/** Who may get a role from a menu, on joining, or for agreeing. */
export type Use = "menu" | "join" | "agree";

/**
 * Why a role may not be given from a menu, on joining or for agreeing (null: no reason): a staff role, a level reward,
 * verification's role, the agreeing role. Settings and the registry only, with no Discord call, so a menu checks it at
 * every press as well as when a role is put in.
 */
export async function gates(core: WelcomeCore, guild: string, use: Use): Promise<(id: string) => string | null> {
  const staffRoles = await core.staffRoles(guild);
  const rewards = (await core.module("leveling")?.rewardRoles(guild)) ?? [];
  const verification = core.module("verification");
  const verified = verification ? await verification.verifiedRole(guild) : null;
  const agreeRole = use !== "agree" && !verification ? (await core.settings(guild)).agreeRole : null;
  return id => {
    const name = roleMention(id);
    return staffRoles.includes(id) ? `${name} is one of this server's staff roles, so I left it out.`
      : rewards.includes(id) ? `${name} is a level reward. Members earn it by chatting, so I left it out.`
      : verified === id ? `${name} is the role verification gives. Giving it here would let people skip verifying, so I left it out.`
      : agreeRole === id ? `${name} is the role for agreeing to the rules. Giving it here would let people skip them, so I left it out.`
      : null;
  };
}

const hasPowers = (role: GuildRole) => role.permissions.some(permission => POWERS.includes(permission));
const powerLine = (id: string) => `${roleMention(id)} can moderate or change the server, so I left it out.`;

/**
 * Why a role already in a menu may not be given any more because it has gained staff powers since (Kick, Ban, Admin…),
 * else null. One listRoles call, made at a press that gives the role. Throws when Discord says wait.
 */
export async function gainedPowers(ctx: Ctx, guild: string, id: string): Promise<string | null> {
  const role = (await ctx.discord.listRoles(guild)).find(found => found.id === id);
  return role && hasPowers(role) ? powerLine(id) : null;
}

/**
 * What staff picked, checked: the roles kept, and a line for each left out. Roles the bot just made (a preset's) skip
 * the order check, since they have no permissions. One listRoles and the registry's reads.
 */
export async function checkPicks(ctx: Ctx, core: WelcomeCore, guild: string, staff: string, picked: readonly string[], use: Use, made: ReadonlySet<string> = new Set<string>()): Promise<{ kept: string[]; said: string[]; roles: GuildRole[] }> {
  const roles = await ctx.discord.listRoles(guild);
  const owner = (await ctx.discord.getServer(guild)).owner === staff;
  const held = owner ? [] : (await core.member(guild, staff))?.roles ?? [];
  const top = Math.max(0, ...roles.filter(role => held.includes(role.id)).map(role => role.position));
  const barred = await gates(core, guild, use);
  const kept: string[] = [], said: string[] = [];
  for (const id of picked) {
    const role = roles.find(found => found.id === id);
    if (!role || id === guild) continue;
    const why = role.managed ? `${roleMention(id)} belongs to Discord or a bot. Nobody can give it, so I left it out.`
      : !owner && !made.has(id) && role.position >= top ? "You can only pick roles below your own highest role."
      : barred(id) ?? (hasPowers(role) ? powerLine(id) : null);
    if (why === null) kept.push(id);
    else if (!said.includes(why)) said.push(why);
  }
  return { kept, said, roles };
}

/** Roles whose names sound like staff (a warning only: the name may be a joke, or a game's "Mod Squad"). */
export function staffSounding(roles: readonly GuildRole[], ids: readonly string[]): string[] {
  return ids.filter(id => STAFF_WORDS.test(roles.find(role => role.id === id)?.name ?? ""));
}

/**
 * A name shows the color of its highest colored role: a colored role (not in the menu) above all of a color menu's
 * roles hides the pick of anyone who has it. That role, or null.
 */
export function colorAbove(roles: readonly GuildRole[], menuRoles: readonly string[]): GuildRole | null {
  const colored = roles.filter(role => menuRoles.includes(role.id) && role.color);
  if (!colored.length) return null;
  const top = Math.max(...colored.map(role => role.position));
  return roles.find(role => !menuRoles.includes(role.id) && role.color && !role.managed && role.position > top) ?? null;
}
