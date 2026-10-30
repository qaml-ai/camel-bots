// Rank cards, leaderboard pages and the staff panel. Names never ping, even beside modules that allow pings.
import type { Ctx, LayoutMessage } from "camel-bots";
import { card, escapeMarkdown, formatNumber, pager, plural, progressBar, roleMention } from "../core/index.ts";
import { PAGE_SIZE, TEXT, say } from "./config.ts";
import type { LevelingCore } from "./settings.ts";
import { leaderboard, listRewards, rankOf, type Member } from "./store.ts";
import { levelFor, progress } from "./xp.ts";

export const TOP = "leveling:top";
// Kept local: tickets uses the same rule, but modules never import one another.
export const noPings = (text: string) => text.replace(/<@/g, "<\u200b@").replace(/@(everyone|here)/g, "@\u200b$1");
const nameText = (name: string) => noPings(escapeMarkdown(name));

export async function rankCard(ctx: Ctx, guild: string, who: { id: string; name: string; avatar?: string }, member: Member | null): Promise<LayoutMessage> {
  const active = member && !member.left_at && member.xp > 0;
  const { level, into, needed } = progress(active ? member.xp : 0);
  const next = (await listRewards(ctx, guild)).find(reward => reward.level > level);
  const reward = next ? say(TEXT.nextReward, { name: nameText(next.role_name), level: next.level }) : "";
  const text = active ? [
    say(TEXT.rank, { level, rank: formatNumber(await rankOf(ctx, guild, member.xp)) }),
    say(TEXT.progress, { bar: progressBar(into / needed), into: formatNumber(into), needed: formatNumber(needed) }),
    say(TEXT.totalXp, { xp: formatNumber(member.xp) }),
  ] : [`${TEXT.noRank}. ${TEXT.noXpYet}`];
  if (reward) text.push(reward);
  return card({ title: nameText(who.name), text, ...(who.avatar ? { thumbnail: who.avatar } : {}) });
}

export async function leaderboardCard(ctx: Ctx, guild: string, page: number): Promise<LayoutMessage> {
  const { rows, page: at, total } = await leaderboard(ctx, guild, page, PAGE_SIZE);
  if (!total) return card({ title: TEXT.boardTitle, text: `${TEXT.noBoard}. ${TEXT.noXpYet}` });
  const lines = rows.map((member, index) => say(TEXT.boardLine, {
    place: at * PAGE_SIZE + index + 1,
    name: member.name ? nameText(member.name) : say(TEXT.memberName, { id: member.user_id.slice(-4) }),
    level: levelFor(member.xp), xp: formatNumber(member.xp),
  }));
  return card({ title: TEXT.boardTitle, text: lines.join("\n"), rows: [pager(TOP, at, Math.ceil(total / PAGE_SIZE))], footer: say(TEXT.boardFooter, { members: plural(total, TEXT.member) }) });
}

/** Core leaves 600 characters. Keep the instructions and channel warning, then fit complete reward lines. */
export async function panelText(guild: string, ctx: Ctx, core: LevelingCore): Promise<string> {
  const rewards = await listRewards(ctx, guild);
  const heading = `${TEXT.panelTitle}\n${say(TEXT.panelHowTo, { command: core.command("level-reward") })}\n${TEXT.panelChannels}\n`;
  const lines: string[] = [];
  for (const reward of rewards) {
    const line = say(TEXT.panelReward, { level: reward.level, role: roleMention(reward.role_id) });
    const more = say(TEXT.panelMore, { count: rewards.length - lines.length - 1 });
    if ((heading + [...lines, line, more].join("\n")).length > 600) break;
    lines.push(line);
  }
  if (lines.length < rewards.length) lines.push(say(TEXT.panelMore, { count: rewards.length - lines.length }));
  return heading + (rewards.length ? lines.join("\n") : TEXT.panelNone);
}
