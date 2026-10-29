// /… whois [member] [username]: who someone is on Roblox, for anyone, privately. Staff also get Update roles, Let in
// anyway (on a held member) and Change rank (with a ranking key). A member's Discord is shown only for members of this
// server (the module's own rows), never for the rest of camel.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage, RobloxLink, RobloxUser } from "camel-bots";
import { card, escapeMarkdown, privately, timestamp, userMention } from "../core/index.ts";
import { COOLDOWN_MS, TEXT } from "./config.ts";
import type { RobloxCore } from "./settings.ts";
import { getPerson, lastRankChange, linkedTo, parseRanks, savePerson } from "./store.ts";
import { FLAG_WORDS } from "./requirements.ts";
import { groupName, isRobloxBusy, logLine, rankingKey } from "./reads.ts";
import { headshot, profileUrl } from "./views.ts";
import { checkMember, finishLater } from "./sync.ts";

/** whois's staff buttons: `roblox:who:<u|l|r>:<user>` (update, let in, rank). */
export const WHO = "roblox:who";

const YEAR = 365.25 * 86_400_000;

/** "20 years", "3 months", "12 days": how long ago. */
function age(since: number, now: number): string {
  const ms = Math.max(0, now - since);
  if (ms >= YEAR) return `${Math.floor(ms / YEAR)} ${Math.floor(ms / YEAR) === 1 ? "year" : "years"}`;
  const months = Math.floor(ms / (YEAR / 12));
  if (months >= 1) return `${months} ${months === 1 ? "month" : "months"}`;
  const days = Math.floor(ms / 86_400_000);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/** The account a whois asks about: a member's (from this server's row, else camel's link), a username's, or yours. */
async function lookUp(event: CommandEvent, ctx: Ctx, guild: string): Promise<{ account: RobloxUser | null; member: string | null; text?: string }> {
  const member = typeof event.options.member === "string" ? event.options.member : null;
  const username = typeof event.options.username === "string" ? event.options.username.trim() : "";
  if (username && !member) {
    const account = await ctx.roblox.user(username);
    return account ? { account, member: null } : { account: null, member: null, text: TEXT.noSuchUser(escapeMarkdown(username)) };
  }
  const user = member ?? event.user.id;
  const row = await getPerson(ctx, guild, user);
  let link: Pick<RobloxLink, "id"> | null = row?.status === "linked" && row.roblox_id ? { id: row.roblox_id } : null;
  link ??= await ctx.roblox.linked(user);
  if (!link) return { account: null, member: user, text: TEXT.hasntLinked(userMention(user)) };
  return { account: await ctx.roblox.user(link.id), member: user };
}

export async function whoisCommand(event: CommandEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  if (await core.cooldown(guild, event.user.id, "whois", COOLDOWN_MS)) return void await ctx.reply(privately(TEXT.cooldown));
  try {
    const found = await lookUp(event, ctx, guild);
    if (!found.account) return void await ctx.reply(privately(found.text ?? TEXT.noSuchUser("")));
    await ctx.reply(await whoisCard(ctx, core, guild, found.account, event.user.id));
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    await ctx.reply(privately(TEXT.busy));
  }
}

/** The whois card: the account, its groups, who here linked it, the last rank change, and staff's buttons. */
export async function whoisCard(ctx: Ctx, core: RobloxCore, guild: string, account: RobloxUser, viewer: string): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const now = Date.now();
  const lines: string[] = [];
  const created = Date.parse(account.created ?? "");
  if (created) lines.push(TEXT.onRobloxSince(new Date(created).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }), age(created, now)));
  if (account.banned) lines.push(TEXT.bannedShort);
  const groups = await ctx.roblox.groups(account.id);
  if (settings.group > 0) {
    const main = groups.find(entry => entry.group.id === settings.group);
    lines.push(main ? TEXT.groupRank(escapeMarkdown(main.group.name), escapeMarkdown(main.role.name), main.role.rank) : TEXT.notInGroupShort(escapeMarkdown(await groupName(ctx, guild, settings.group))));
  }
  const others = groups.filter(entry => entry.group.id !== settings.group);
  if (others.length) lines.push(TEXT.alsoIn(others.slice(0, 2).map(entry => `${escapeMarkdown(entry.group.name)} (${escapeMarkdown(entry.role.name)})`).join(", "), Math.max(0, others.length - 2)));
  const holders = await linkedTo(ctx, guild, account.id);
  if (!holders.length) lines.push(TEXT.nobodyLinked);
  const [first, ...rest] = holders;
  if (first) lines.push(TEXT.linkedTo(userMention(first.user_id), timestamp(first.linked_at), first.via === "oauth"));
  for (const other of rest) lines.push(TEXT.alsoLinked(userMention(other.user_id)));
  for (const holder of holders) {
    if (holder.allowed_by && holder.flag) lines.push(`${TEXT.letInBy(FLAG_WORDS[holder.flag], userMention(holder.allowed_by))}`);
  }
  const last = await lastRankChange(ctx, guild, account.id);
  if (last) lines.push(TEXT.lastRank(last.to_rank > last.from_rank ? "Promoted" : "Demoted", escapeMarkdown(last.to_name), /^\d+$/.test(last.by) ? userMention(last.by) : "", timestamp(last.at)));

  const buttons: Array<{ type: "button"; customId?: string; url?: string; label: string; style: "secondary" | "link" }> = [];
  const target = first?.user_id;
  const staff = await core.isStaff(guild, viewer);
  if (target && staff) {
    buttons.push({ type: "button", customId: `${WHO}:u:${target}`, label: TEXT.updateRoles, style: "secondary" });
    if (first.flag && first.flag !== "unlinked" && !first.allowed_by) buttons.push({ type: "button", customId: `${WHO}:l:${target}`, label: TEXT.letIn, style: "secondary" });
  }
  const ranker = staff || (await core.member(guild, viewer))?.roles.some(role => settings.rankRoles.includes(role));
  if (target && ranker && rankingKey(ctx, settings) && settings.group > 0) buttons.push({ type: "button", customId: `${WHO}:r:${target}`, label: TEXT.changeRank, style: "secondary" });
  buttons.push({ type: "button", label: `${TEXT.profile} ↗`, style: "link", url: profileUrl(account.id) });
  const thumbnail = await headshot(ctx, account.id);
  return card({
    title: `${escapeMarkdown(account.displayName)} (@${escapeMarkdown(account.name)})`, text: lines, ephemeral: true,
    rows: [{ type: "row", components: buttons }], ...(thumbnail ? { thumbnail } : {}),
  });
}

/** Let in anyway (staff): past the requirement that holds them, for this link, then their roles. */
export async function letIn(event: InteractionEvent, ctx: Ctx, core: RobloxCore, user: string): Promise<void> {
  const guild = event.guild!;
  const person = await getPerson(ctx, guild, user);
  if (!person || !person.flag || person.status !== "linked") return void await ctx.reply(privately(TEXT.hasntLinked(userMention(user))));
  await savePerson(ctx, guild, { ...person, allowed_by: event.user.id });
  const settings = await core.settings(guild);
  await logLine(core, guild, settings.logChannel, TEXT.logLetIn(userMention(event.user.id), userMention(user)));
  const checked = await checkMember(ctx, core, guild, user, "staff");
  await finishLater(core, guild, checked, user);
  await ctx.reply(privately(TEXT.letInDone(userMention(user))));
}

export { parseRanks };
