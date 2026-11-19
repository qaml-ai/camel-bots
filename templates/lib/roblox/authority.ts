// Who may change whose rank (canRank), run when the rank card is drawn and again at every press. The first rule that
// fails answers. Group ranks are the group's: owning the Discord server gives no pass. A ranking cooldown or a daily
// cap per staff member would be one more rule here.
import type { Ctx, RobloxGroup, RobloxRole } from "camel-bots";
import { escapeMarkdown, hasAnyRole } from "../core/index.ts";
import { MODULE_RANK_CAP, RANKING, TEXT } from "./config.ts";
import type { RobloxCore, Values } from "./settings.ts";
import { isRobloxBusy, rankingBlocked, rankingKey, readGroup } from "./reads.ts";

/** Whose rank: their Roblox id and name, their Discord id when they're a member here, and their rank now (0: not in the group). */
export interface RankTarget { roblox: number; name: string; user: string | null; rank: number }
export type RankCode = "othersServer" | "notHere" | "staff" | "off" | "noKey" | "noGroup" | "groupGone" | "own" | "linkFirst" | "youNotIn" | "below" | "owner" | "remove" | "theyNotIn" | "busy";
export type RankCheck = { ok: true; group: RobloxGroup; actorRank: RobloxRole } | { ok: false; text: string; code: RankCode; rank?: { name: string; rank: number } };

/** Whether `actor` may change `target`'s rank (to `to`, when known), by the rules in roblox.md 5.6. */
export async function canRank(ctx: Ctx, core: RobloxCore, guild: string, settings: Values, actor: string, target: RankTarget, to?: number): Promise<RankCheck> {
  const no = (code: RankCode, text: string, rank?: { name: string; rank: number }): RankCheck => ({ ok: false, code, text, ...(rank ? { rank } : {}) });
  // 0. Only from this server's own event, and only in a server the bot's owner added it to, or one they allow.
  const blocked = rankingBlocked(ctx, core, guild);
  if (blocked) return no(blocked, blocked === "othersServer" ? TEXT.othersServerRank : TEXT.rankNotHere);
  // 1. Staff, or a Can change ranks role.
  const roles = (await core.member(guild, actor))?.roles ?? [];
  if (!(hasAnyRole(roles, settings.rankRoles) || (await core.isStaff(guild, actor, roles)))) return no("staff", TEXT.onlyStaffRank);
  // 2. The key, and a group.
  if (!RANKING) return no("off", TEXT.rankingOff);
  if (!rankingKey(ctx, settings)) return no("noKey", TEXT.noKey);
  if (settings.group <= 0) return no("noGroup", TEXT.noGroupSet(core.command("setup")));
  try {
    const group = await readGroup(ctx, core, guild, settings.group);
    if (!group) return no("groupGone", TEXT.problemGroup(settings.group, core.command("setup")));
    const name = escapeMarkdown(group.name);
    // 3. Not yourself, as the same member or the same Roblox account.
    if (target.user === actor) return no("own", TEXT.ownRank);
    const link = await ctx.roblox.linked(actor);
    if (link?.id === target.roblox) return no("own", TEXT.ownRank);
    // 4. Only below their own rank, read now (camel keeps a user's groups a minute at most).
    if (!link) return no("linkFirst", TEXT.linkFirst(core.command("verify")));
    const mine = (await ctx.roblox.groups(link.id)).find(entry => entry.group.id === group.id)?.role;
    if (!mine) return no("youNotIn", TEXT.notInGroupRanker(name));
    if (mine.rank <= target.rank || (to !== undefined && mine.rank <= to)) return no("below", TEXT.belowYours(escapeMarkdown(mine.name), mine.rank), { name: mine.name, rank: mine.rank });
    // 5. Never to or from the owner's rank, never to the guest's.
    if (target.rank >= 255 || (to !== undefined && to >= 255)) return no("owner", TEXT.ownerRank);
    if (to === 0) return no("remove", TEXT.removeOnRoblox);
    // 6. They're in the group.
    if (target.rank <= 0) return no("theyNotIn", TEXT.targetNotInGroup(escapeMarkdown(target.name), name));
    return { ok: true, group, actorRank: mine };
  } catch (error) {
    if (isRobloxBusy(error)) return no("busy", TEXT.busy);
    throw error;
  }
}

/**
 * Rules 5 and 6 alone, plus the cap a module may set, for a rank asked on the bus (the asker answers for who may ask).
 * Officer ranks wait for a staff member's rank card.
 */
export function busRankRule(target: RankTarget, to: number, group: string): string | null {
  if (target.rank >= 255 || to >= 255) return TEXT.ownerRank;
  if (to <= 0) return TEXT.removeOnRoblox;
  if (target.rank <= 0) return TEXT.targetNotInGroup(escapeMarkdown(target.name), escapeMarkdown(group));
  if (to > MODULE_RANK_CAP) return TEXT.moduleRankCap(to, MODULE_RANK_CAP, escapeMarkdown(group));
  return null;
}
