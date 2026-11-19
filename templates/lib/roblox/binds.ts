// Binds: which Discord roles follow which Roblox ranks. A bind is one rank or a range (`rank`), any rank in a group
// (`group`), not being in it (`guest`), or being linked (`linked`). The group decides and Discord follows: a check gives
// a member the roles whose binds fit and (with Take roles that no longer fit) takes the bound ones that don't. A role
// another module keeps in sync (verification's Verified role, level rewards, roster ranks) is never a bind.
import type { CommandPermission, Ctx, GuildRole, RobloxRole } from "camel-bots";
import { errorText, isBusy, isDayBudget, roleMention } from "../core/index.ts";
import { rosterApi } from "./api.ts";
import { MAX_BINDS, MAX_GROUPS, TEXT, matchKey } from "./config.ts";
import type { RobloxCore } from "./settings.ts";
import type { Bind, Ranks } from "./store.ts";
import { listBinds } from "./store.ts";

/** The roles a member should have from binds: their ranks by group (0: not in it), the passes they own. */
export function wantedFromBinds(binds: readonly Bind[], ranks: Ranks): string[] {
  const wanted = new Set<string>();
  for (const bind of binds) {
    const rank = ranks[String(bind.group_id)]?.[0] ?? 0;
    const fits = bind.kind === "linked" ? true
      : bind.kind === "guest" ? rank === 0
      : bind.kind === "group" ? rank >= 1
      : rank >= 1 && rank >= bind.min_rank && rank <= bind.max_rank;
    if (fits) wanted.add(bind.role_id);
  }
  return [...wanted];
}

/** The group ids binds read, the server's own group first. */
export function boundGroups(binds: readonly Bind[], main: number): number[] {
  return [...new Set([main, ...binds.map(bind => bind.group_id)].filter(id => id > 0))];
}

/** A rank bind tied to exactly one rank (an accepted application's role sets that rank). */
export function singleRank(binds: readonly Bind[], role: string): Bind | null {
  return binds.find(bind => bind.kind === "rank" && bind.role_id === role && bind.min_rank === bind.max_rank) ?? null;
}

/** What gives a role, in words: "Ranks 100-254", "Any rank in Ace Police". `main` names no group for the server's own. */
export function bindText(bind: Bind, main: number): string {
  const group = bind.group_id === main ? "" : bind.group_name || `group ${bind.group_id}`;
  if (bind.kind === "rank") return TEXT.bindRange(bind.min_rank, bind.max_rank, group);
  if (bind.kind === "group") return TEXT.bindGroup(group);
  if (bind.kind === "guest") return TEXT.bindGuest(group);
  return TEXT.bindLinked;
}

/** Permissions a rank must not hand out by a name match: staff may still bind them by hand on the Roles page. */
const DANGEROUS: readonly CommandPermission[] = ["administrator", "manageServer", "manageRoles", "ban", "kick"];
const POWER_WORDS: Partial<Record<CommandPermission, string>> = {
  administrator: "Administrator", manageServer: "Manage Server", manageRoles: "Manage Roles", ban: "Ban Members", kick: "Kick Members",
};

export function dangerousPowers(role: GuildRole | undefined): string[] {
  return role ? DANGEROUS.filter(permission => role.permissions.includes(permission)).map(permission => POWER_WORDS[permission]!) : [];
}

/**
 * Why name matching leaves a role alone, or null: it carries one of `DANGEROUS`, which a rank shouldn't grant because
 * the role's name looks like the rank's. Staff add such a role on the Roles page when they mean to.
 */
export function dangerousMatch(role: GuildRole | undefined): string | null {
  if (!role) return null;
  const powers = dangerousPowers(role);
  return powers.length ? TEXT.refuseDangerous(roleMention(role.id), powers.join(", ")) : null;
}

/**
 * Why a role can't be bound, or null: @everyone, a bot's role, another module's (verification's Verified role, level
 * rewards, roster ranks), the Role for linked members, or the limits. Read with the server's roles (`roles`).
 */
export async function refuseBind(ctx: Ctx, core: RobloxCore, guild: string, role: string, roles: readonly GuildRole[], linkedRole: string | null, groupId: number): Promise<string | null> {
  const found = roles.find(entry => entry.id === role);
  const name = found ? `@${found.name}` : roleMention(role);
  if (role === guild) return TEXT.refuseEveryone;
  if (found?.managed) return TEXT.refuseManaged(name);
  if (role === linkedRole) return TEXT.refuseLinkedRole(name);
  if (role === (await core.module("verification")?.verifiedRole(guild))) return TEXT.refuseVerified(name);
  if ((await core.module("leveling")?.rewardRoles(guild))?.includes(role)) return TEXT.refuseLevel(name);
  const rank = (await rosterApi(core)?.rankRoles(guild))?.find(entry => entry.role === role);
  if (rank) return TEXT.refuseRoster(name, rank.dept);
  // Discord gives only roles below the bot's own: refused here, when staff add it, not at the give.
  const bot = await ctx.discord.botRole(guild).catch(() => null);
  if (found && bot && found.position >= bot.position) return TEXT.refuseAbove(name);
  const binds = await listBinds(ctx, guild);
  if (binds.length >= MAX_BINDS) return TEXT.tooManyBinds;
  if (groupId > 0 && !binds.some(bind => bind.group_id === groupId) && new Set(binds.map(bind => bind.group_id)).size >= MAX_GROUPS) return TEXT.tooManyGroups;
  return null;
}

/** Ranks anyone can be given from Discord: not the guest (0) or the owner (255), lowest first. */
export function givableRanks(roles: readonly RobloxRole[]): RobloxRole[] {
  return roles.filter(role => role.rank > 0 && role.rank < 255).sort((a, b) => a.rank - b.rank);
}

/**
 * Each rank matched to a Discord role of the same name (matchKey: case, emoji, punctuation, a leading tag or number
 * don't count), and the ranks left over, highest first. Roles already bound to that rank count as matched.
 */
export function matchByName(ranks: readonly RobloxRole[], roles: readonly GuildRole[], binds: readonly Bind[], group: number): { matched: Array<{ rank: RobloxRole; role: string }>; left: RobloxRole[] } {
  const usable = roles.filter(role => !role.managed && role.name !== "@everyone");
  const matched: Array<{ rank: RobloxRole; role: string }> = [];
  const left: RobloxRole[] = [];
  for (const rank of [...givableRanks(ranks)].reverse()) {
    const already = binds.find(bind => bind.kind === "rank" && bind.group_id === group && bind.min_rank === rank.rank && bind.max_rank === rank.rank);
    const same = usable.find(role => matchKey(role.name) === matchKey(rank.name));
    if (already) continue;
    if (same) matched.push({ rank, role: same.id });
    else left.push(rank);
  }
  return { matched, left };
}

/** The ranks of `group` that no rank bind covers, highest first. */
export function unboundRanks(ranks: readonly RobloxRole[], binds: readonly Bind[], group: number): RobloxRole[] {
  const covered = (rank: number) => binds.some(bind => bind.kind === "rank" && bind.group_id === group && rank >= bind.min_rank && rank <= bind.max_rank);
  return [...givableRanks(ranks)].reverse().filter(rank => !covered(rank.rank));
}

/**
 * ctx.decide's guesses for ranks with no same-name role (one call, an item a rank): a role's index in `roles` and how
 * sure, kept at SUGGEST_AT or more. The AI budget used up: none, and exact matches still work.
 */
export async function suggestRoles(ctx: Ctx, ranks: readonly RobloxRole[], roles: readonly GuildRole[], sureAt: number): Promise<Array<{ rank: RobloxRole; role: string }>> {
  if (!ranks.length || !roles.length) return [];
  const options = roles.slice(0, 200);
  const criteria: Record<string, string> = { none: "None of these roles is this rank." };
  options.forEach((role, index) => { criteria[`r${index}`] = role.name; });
  const questions = { role: { type: "choice", instructions: "Which of the server's Discord roles stands for this Roblox group rank (the same rank, abbreviated or written another way)?", criteria } } as const;
  try {
    const { results } = await ctx.decide({ items: ranks.slice(0, 40).map(rank => ({ state: { rank: rank.name }, questions })) });
    const found: Array<{ rank: RobloxRole; role: string }> = [];
    results.forEach((result, index) => {
      const answer = result.answers?.role;
      const role = answer && answer.choice !== "none" && answer.confidence >= sureAt ? options[Number(answer.choice.slice(1))] : undefined;
      if (role && !found.some(entry => entry.role === role.id)) found.push({ rank: ranks[index]!, role: role.id });
    });
    return found;
  } catch (error) {
    // Only the day's AI budget falls back to no suggestions (one line in the log): camel saying wait stops the press,
    // which undoes it and asks again, and a refusal is no guess either way.
    if (isDayBudget(error)) {
      console.warn("[roblox] no rank suggestions (the day's AI budget):", errorText(error));
      return [];
    }
    if (isBusy(error)) throw error;
    console.warn("[roblox] no rank suggestions:", errorText(error));
    return [];
  }
}
