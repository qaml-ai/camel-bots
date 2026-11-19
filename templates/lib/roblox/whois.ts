// /… whois [member] [username]: who someone is on Roblox, for anyone, privately. Staff also get Update roles, Let in
// anyway (on a held member) and Change rank (with a ranking key). A member's Discord is shown only for members of this
// server (the module's own rows), never for the rest of camel.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage, RobloxUser } from "camel-bots";
import { card, escapeMarkdown, hasAnyRole, privately, timestamp, userMention } from "../core/index.ts";
import { COOLDOWN_MS, TEXT } from "./config.ts";
import type { RobloxCore } from "./settings.ts";
import { getPerson, lastRankChange, linkedTo, savePerson } from "./store.ts";
import { FLAG_WORDS } from "./requirements.ts";
import { groupName, isRobloxBusy, linkOf, logLine, rankingAllowed, rankingKey } from "./reads.ts";
import { headshot, profileUrl } from "./views.ts";
import { checkMember, type Checked } from "./sync.ts";
import { button } from "./pages.ts";

/** whois's staff buttons: `roblox:who:<u|l|r>:<user>` (update, let in, rank). */
export const WHO = "roblox:who";

/** "20 years", "3 months", "12 days": how long ago. */
function age(since: number, now: number): string {
  const days = Math.floor((now - since) / 86_400_000), years = Math.floor(days / 365.25), months = Math.floor(days / 30.44);
  const [n, unit] = years ? [years, "year"] : months ? [months, "month"] : [days, "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

export async function whoisCommand(event: CommandEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  if (await core.cooldown(guild, event.user.id, "whois", COOLDOWN_MS)) return void await ctx.reply(privately(TEXT.cooldown));
  const member = typeof event.options.member === "string" ? event.options.member : null;
  const username = typeof event.options.username === "string" ? event.options.username.trim() : "";
  try {
    // A username's account; else a member's (this server's row, else camel's link), or the presser's own.
    let account: RobloxUser | null;
    let asked: string | null = null;
    if (username && !member) {
      account = await ctx.roblox.user(username);
      if (!account) return void await ctx.reply(privately(TEXT.noSuchUser(escapeMarkdown(username))));
    } else {
      const user = member ?? event.user.id;
      asked = user;
      const link = await linkOf(ctx, guild, user);
      account = link ? await ctx.roblox.user(link.roblox) : null;
      if (!account) return void await ctx.reply(privately(TEXT.hasntLinked(userMention(user))));
    }
    await ctx.reply(await whoisCard(ctx, core, guild, account, event.user.id, asked));
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    await ctx.reply(privately(TEXT.busy));
  }
}

/** The whois card: the account, its groups, who here linked it, the last rank change, and staff's buttons. */
async function whoisCard(ctx: Ctx, core: RobloxCore, guild: string, account: RobloxUser, viewer: string, asked: string | null): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const lines: string[] = [];
  const created = Date.parse(account.created ?? "");
  if (created) lines.push(TEXT.onRobloxSince(new Date(created).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }), age(created, Date.now())));
  if (account.banned) lines.push(TEXT.bannedShort);
  const groups = await ctx.roblox.groups(account.id);
  const main = groups.find(entry => entry.group.id === settings.group);
  if (settings.group > 0) lines.push(main ? TEXT.groupRank(escapeMarkdown(main.group.name), escapeMarkdown(main.role.name), main.role.rank) : TEXT.notInGroupShort(escapeMarkdown(await groupName(ctx, guild, settings.group))));
  const others = groups.filter(entry => entry !== main);
  if (others.length) lines.push(TEXT.alsoIn(others.slice(0, 2).map(({ group, role }) => `${escapeMarkdown(group.name)} (${escapeMarkdown(role.name)})`).join(", "), Math.max(0, others.length - 2)));
  const [first, ...rest] = await linkedTo(ctx, guild, account.id);
  // The member asked about (else the account's first holder): staff's buttons act on them, never on whichever row is first.
  const subject = (asked && first?.user_id !== asked ? rest.find(holder => holder.user_id === asked) : first) ?? first;
  lines.push(first ? TEXT.linkedTo(userMention(first.user_id), timestamp(first.linked_at), first.via === "oauth") : TEXT.nobodyLinked);
  for (const other of rest) lines.push(TEXT.alsoLinked(userMention(other.user_id)));
  if (subject?.allowed_by && subject.flag) lines.push(TEXT.letInBy(FLAG_WORDS[subject.flag], userMention(subject.allowed_by)));
  const last = await lastRankChange(ctx, guild, account.id);
  if (last) lines.push(TEXT.lastRank(last.to_rank > last.from_rank ? "Promoted" : "Demoted", escapeMarkdown(last.to_name), /^\d+$/.test(last.by) ? userMention(last.by) : "", timestamp(last.at)));
  // Staff's buttons, for a member of this server: Update roles, Let in anyway (when held), Change rank (with a key).
  const buttons = [];
  const roles = (await core.member(guild, viewer))?.roles ?? [];
  const staff = await core.isStaff(guild, viewer, roles);
  if (subject && staff) buttons.push(button(TEXT.updateRoles, `${WHO}:u:${subject.user_id}`));
  if (subject && staff && subject.flag && subject.flag !== "unlinked" && !subject.allowed_by) buttons.push(button(TEXT.letIn, `${WHO}:l:${subject.user_id}`));
  if (subject && (staff || hasAnyRole(roles, settings.rankRoles)) && rankingKey(ctx, settings) && settings.group > 0 && rankingAllowed(ctx, guild)) buttons.push(button(TEXT.changeRank, `${WHO}:r:${subject.user_id}`));
  const thumbnail = await headshot(ctx, account.id);
  return card({
    title: `${escapeMarkdown(account.displayName)} (@${escapeMarkdown(account.name)})`, text: lines, ephemeral: true, ...(thumbnail ? { thumbnail } : {}),
    rows: [{ type: "row", components: [...buttons, { type: "button", label: `${TEXT.profile} ↗`, style: "link", url: profileUrl(account.id) }] }],
  });
}

/** Let in anyway (staff): past the requirement that holds them, for this link, then their roles. */
export async function letIn(ctx: Ctx, core: RobloxCore, guild: string, actor: string, user: string): Promise<Checked | null> {
  const person = await getPerson(ctx, guild, user);
  if (!person?.flag || person.status !== "linked") return null;
  await savePerson(ctx, guild, { ...person, allowed_by: actor });
  await logLine(core, guild, (await core.settings(guild)).logChannel, TEXT.logLetIn(userMention(actor), userMention(user)));
  return await checkMember(ctx, core, guild, user, "staff");
}

export async function letInPress(event: InteractionEvent, ctx: Ctx, core: RobloxCore, user: string): Promise<void> {
  const checked = await letIn(ctx, core, event.guild!, event.user.id, user);
  await ctx.reply(privately(checked ? TEXT.letInDone(userMention(user)) : TEXT.hasntLinked(userMention(user))));
}
