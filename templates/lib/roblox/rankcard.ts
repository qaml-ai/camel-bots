// /… rank [member] [username] [reason] and whois's Change rank: a private card that lives CARD_MS
// (`roblox:rk:<card>:<u|d|s>`), with Promote and Demote (one rank each way) and a select of the ranks the presser may
// give, nearest first. Every press runs canRank again and acts at once; the card then shows the new rank.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage, Row, RobloxGroup, RobloxRole } from "camel-bots";
import { card, channelMention, escapeMarkdown, idParts, privately, userMention } from "../core/index.ts";
import { CARD_MS, TEXT } from "./config.ts";
import type { RobloxCore, Values } from "./settings.ts";
import { getCard, getPerson, linkedTo, saveCard, type Card } from "./store.ts";
import { givableRanks } from "./binds.ts";
import { canRank, type RankTarget } from "./authority.ts";
import { changeRank } from "./ranks.ts";
import { blockedText, isRobloxBusy, liveLinkOf, rankingBlocked } from "./reads.ts";
import { checkMember } from "./sync.ts";
import { headshot, show } from "./views.ts";

export const RK = "roblox:rk";

/** Whose rank: a member (this server's row, else camel's link), or a Roblox username; their rank now in `group`. */
async function findTarget(ctx: Ctx, guild: string, group: number, member: string | null, username: string): Promise<RankTarget | { text: string }> {
  let roblox = 0, name = "", user: string | null = member;
  if (member) {
    // The account camel has now: a rank card writes, so this server's row (a check behind a relink) isn't enough.
    const link = await liveLinkOf(ctx, member);
    if (!link) return { text: TEXT.hasntLinked(userMention(member)) };
    ({ roblox, name } = link);
  } else if (username) {
    const account = await ctx.roblox.user(username);
    if (!account) return { text: TEXT.noSuchUser(escapeMarkdown(username)) };
    ({ id: roblox, name } = account);
    user = (await linkedTo(ctx, guild, roblox))[0]?.user_id ?? null;
  } else return { text: TEXT.whichMember };
  const rank = (await ctx.roblox.groups(roblox)).find(entry => entry.group.id === group)?.role.rank ?? 0;
  return { roblox, name, user, rank };
}

export async function rankCommand(event: CommandEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const member = typeof event.options.member === "string" ? event.options.member : null;
  const username = typeof event.options.username === "string" ? event.options.username.trim() : "";
  const reason = typeof event.options.reason === "string" ? event.options.reason.trim().slice(0, 300) : "";
  await openCard(ctx, core, event.guild!, event.user.id, member, username, reason);
}

/** Draw a new rank card for `actor`, after canRank, as a private reply. */
export async function openCard(ctx: Ctx, core: RobloxCore, guild: string, actor: string, member: string | null, username: string, reason: string): Promise<void> {
  // Before Roblox is asked anything: a server ranking can't act in from here is told so at once.
  const blocked = rankingBlocked(ctx, core, guild);
  if (blocked) return void await ctx.reply(privately(blockedText(blocked)));
  const settings = await core.settings(guild);
  try {
    const found = await findTarget(ctx, guild, settings.group, member, username);
    if ("text" in found) return void await ctx.reply(privately(found.text));
    const check = await canRank(ctx, core, guild, settings, actor, found);
    if (!check.ok) return void await ctx.reply(privately(check.text));
    const id = await saveCard(ctx, guild, { actor, target_roblox: found.roblox, target_user: found.user ?? "", reason, made_at: Date.now() });
    await ctx.reply(await rankCard(ctx, guild, id, found, check.group, check.actorRank, settings.rankLog));
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    await ctx.reply(privately(TEXT.busy));
  }
}

/** The card: their rank, Promote and Demote, and the ranks below the presser's, nearest to theirs first. */
async function rankCard(ctx: Ctx, guild: string, id: number, target: RankTarget, group: RobloxGroup, mine: RobloxRole, rankLog: string | null, headline = ""): Promise<LayoutMessage> {
  const ranks = givableRanks(group.roles).filter(rank => rank.rank < mine.rank);
  const current = group.roles.find(role => role.rank === target.rank);
  const up = ranks.find(rank => rank.rank > target.rank);
  const down = [...ranks].reverse().find(rank => rank.rank < target.rank);
  const others = ranks.filter(rank => rank.rank !== target.rank).sort((a, b) => Math.abs(a.rank - target.rank) - Math.abs(b.rank - target.rank)).slice(0, 25);
  const rows: Row[] = [];
  const moves = [
    ...(up ? [{ type: "button" as const, customId: `${RK}:${id}:u`, label: TEXT.promote(up.name).slice(0, 80), emoji: "⬆️", style: "success" as const }] : []),
    ...(down ? [{ type: "button" as const, customId: `${RK}:${id}:d`, label: TEXT.demote(down.name).slice(0, 80), emoji: "⬇️", style: "danger" as const }] : []),
  ];
  if (moves.length) rows.push({ type: "row", components: moves });
  if (others.length) rows.push({ type: "row", components: [{ type: "select", customId: `${RK}:${id}:s`, placeholder: TEXT.setAnother, options: others.map(rank => ({ label: `${rank.name} (${rank.rank})`.slice(0, 100), value: String(rank.rank) })) }] });
  const linked = target.user ? (await linkedTo(ctx, guild, target.roblox)).find(row => row.user_id === target.user) : undefined;
  const thumbnail = await headshot(ctx, target.roblox);
  return card({
    title: `${escapeMarkdown(target.name)} · ${escapeMarkdown(current?.name ?? "Guest")} (${target.rank})`, ephemeral: true,
    text: [headline, TEXT.rankCardLine(escapeMarkdown(group.name), linked ? userMention(linked.user_id) : "")].filter(Boolean),
    rows, footer: TEXT.rankFooter(mine.name, mine.rank, rankLog ? channelMention(rankLog) : ""), ...(thumbnail ? { thumbnail } : {}),
  });
}

export type RankToResult =
  | { ok: false; code: string; text: string; group?: RobloxGroup; rank?: { name: string; rank: number } }
  | { ok: true; changed: boolean; from: RobloxRole; to: RobloxRole; group: RobloxGroup; actorRank: RobloxRole; target: RankTarget; rolesLater?: true };

/** The card and page both read the live ranks, check authority, change the rank, then update Discord roles. */
export async function rankTo(ctx: Ctx, core: RobloxCore, guild: string, settings: Values, actor: { id: string; name: string },
  who: { roblox: number; name: string; user: string | null }, pick: (ranks: RobloxRole[], current: number) => number | undefined, reason: string,
  readName?: () => Promise<string>): Promise<RankToResult> {
  const blocked = rankingBlocked(ctx, core, guild);
  if (blocked) return { ok: false, code: blocked, text: blockedText(blocked) };
  const memberships = await ctx.roblox.groups(who.roblox);
  const now = memberships.find(entry => entry.group.id === settings.group)?.role;
  // A card resolves its saved target's name after memberships, as it did before sharing this function.
  const target: RankTarget = { ...who, name: readName ? await readName() : who.name, rank: now?.rank ?? 0 };
  const group = await ctx.roblox.group(settings.group);
  if (!group) return { ok: false, code: "groupGone", text: TEXT.problemGroup(settings.group, core.command("setup")) };
  const to = pick(givableRanks(group.roles), target.rank);
  if (to === undefined || !Number.isInteger(to)) return { ok: false, code: "pick", text: TEXT.rankRefused(escapeMarkdown(group.name)), group };
  const check = await canRank(ctx, core, guild, settings, actor.id, target, to);
  if (!check.ok) return { ...check, group };
  const done = await changeRank(ctx, core, guild, settings, {
    roblox: target.roblox, name: target.name, user: target.user, group: group.id, groupName: escapeMarkdown(group.name),
    from: { rank: target.rank, name: now?.name ?? "Guest" }, to, by: actor.id, byName: userMention(actor.id), byLabel: actor.name, reason, kind: "staff",
  });
  if (!done.ok) return { ...done, group };
  // The rank is changed and recorded: Roblox busy for the roles check after it keeps all that, and the roles follow at
  // their next check.
  let rolesLater = false;
  try {
    const checked = target.user ? await checkMember(ctx, core, guild, target.user, "ranked") : null;
    if (checked && (checked.kind === "busy" || checked.slowed)) rolesLater = true;
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    rolesLater = true;
  }
  return { ...done, group, actorRank: check.actorRank, target, ...(rolesLater ? { rolesLater: true as const } : {}) };
}

/** A press on a rank card: canRank again, the change, then the card with the new rank. */
export async function rankPress(event: InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  const [, idText = "", action = ""] = idParts(event.customId);
  const saved = await getCard(ctx, guild, Number(idText));
  if (!saved || Date.now() - saved.made_at > CARD_MS) return void await ctx.reply(privately(TEXT.cardExpired(core.command("rank"))));
  if (saved.actor !== event.user.id) return void await ctx.reply(privately(TEXT.notYours));
  const settings = await core.settings(guild);
  try {
    const done = await rankTo(ctx, core, guild, settings, event.user,
      { roblox: saved.target_roblox, name: "", user: saved.target_user || null },
      (ranks, current) => action === "u" ? ranks.find(rank => rank.rank > current)?.rank
        : action === "d" ? [...ranks].reverse().find(rank => rank.rank < current)?.rank : Number(event.values?.[0]), saved.reason, () => nameOf(ctx, guild, saved));
    if (!done.ok) return void await ctx.reply(privately(done.text));
    const { target, group, actorRank } = done;
    const headline = done.changed ? TEXT.rankDone(escapeMarkdown(target.name), escapeMarkdown(done.to.name), target.user !== null && !done.rolesLater) : TEXT.rankUnchanged(escapeMarkdown(target.name), escapeMarkdown(done.to.name));
    const after = await rankCard(ctx, guild, saved.id, { ...target, rank: done.to.rank }, group, actorRank, settings.rankLog, headline);
    await show(event, ctx, after);
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    await ctx.reply(privately(TEXT.busy));
  }
}

/** The target's Roblox name, from this server's row (else their id). */
async function nameOf(ctx: Ctx, guild: string, saved: Card): Promise<string> {
  const person = saved.target_user ? await getPerson(ctx, guild, saved.target_user) : null;
  if (person?.roblox_id === saved.target_roblox && person.roblox_name) return person.roblox_name;
  return (await ctx.roblox.user(saved.target_roblox))?.name ?? String(saved.target_roblox);
}
