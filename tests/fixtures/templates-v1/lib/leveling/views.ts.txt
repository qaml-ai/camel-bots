// What leveling shows: a member's rank card and the leaderboard, as Components V2 cards. Change the look here.
import type { Ctx, LayoutMessage } from "camel-bots";
import { card, escapeMarkdown, formatNumber, pager, plural, progressBar } from "../core/index.ts";
import { leaderboard, rankOf, type Member } from "./store.ts";
import { progress } from "./xp.ts";

/** Members on one page of the leaderboard. */
export const PAGE_SIZE = 10;
/** The leaderboard's page buttons: `leveling:top:<page>`. */
export const TOP = "leveling:top";

export async function rankCard(ctx: Ctx, guild: string, who: { id: string; name: string; avatar?: string }, member: Member | null): Promise<LayoutMessage> {
  if (!member || member.xp <= 0) return card({ title: escapeMarkdown(who.name), text: "No XP yet: chatting here earns it.", ...(who.avatar ? { thumbnail: who.avatar } : {}) });
  const { level, into, needed } = progress(member.xp);
  const rank = await rankOf(ctx, guild, member.xp);
  return card({
    title: escapeMarkdown(who.name),
    text: [
      `**Level ${level}** · Rank #${formatNumber(rank)}`,
      `${progressBar(into / needed)} ${formatNumber(into)} / ${formatNumber(needed)} XP`,
      `-# ${formatNumber(member.xp)} XP in all`,
    ],
    ...(who.avatar ? { thumbnail: who.avatar } : {}),
  });
}

/** One page of the leaderboard (from 0), with buttons to the others. */
export async function leaderboardCard(ctx: Ctx, guild: string, page: number): Promise<LayoutMessage> {
  const { rows, page: at, total } = await leaderboard(ctx, guild, page, PAGE_SIZE);
  if (!total) return card({ title: "Leaderboard", text: "Nobody has XP yet: chatting here earns it." });
  const pages = Math.ceil(total / PAGE_SIZE);
  const lines = rows.map((member, index) => {
    const place = at * PAGE_SIZE + index + 1;
    const name = member.name ? escapeMarkdown(member.name) : `Member …${member.user_id.slice(-4)}`;
    return `**${place}.** ${name} · Level ${member.level} · ${formatNumber(member.xp)} XP`;
  });
  return card({ title: "Leaderboard", text: lines.join("\n"), rows: [pager(TOP, at, pages)], footer: plural(total, "member") + " with XP" });
}
