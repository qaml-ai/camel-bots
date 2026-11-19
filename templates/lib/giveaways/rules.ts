// Who may enter, and who may win: the same rules at Join (checkJoin) and again for each person drawn (eligible), plus
// the entries each person gets (ticketsFor). Account age is free (read from the user id); the other rules read the
// member once (fetchMember needs no manifest flag), and only when a rule or extra entries need it.
import type { Ctx, GuildMember } from "camel-bots";
import { errorText, hasAnyRole, isBusy, roleMention } from "../core/index.ts";
import { TEXT } from "./config.ts";
import type { GiveawaySettings, GiveawaysCore } from "./settings.ts";
import type { Giveaway } from "./store.ts";
import { lengthWords } from "./views.ts";

/** When a Discord account was made: the time in its id. */
export const accountMadeAt = (user: string) => Number(BigInt(user) >> 22n) + 1_420_070_400_000;

/** A rule someone's member doesn't meet: a role that can't enter, the giveaway's role missing, too new here, too low a level. */
type Failed = "blocked" | "role" | "new" | "level";

/**
 * Their entries: 1, plus the Extra entries setting with any of the extra-entry roles. For amounts per role, change this,
 * `needsMember` below (so a Join reads the member when only your roles give extras) and the post's Extra entries line
 * (`runningPost` in views.ts).
 */
export function ticketsFor(roles: readonly string[], s: GiveawaySettings): number {
  return 1 + (hasAnyRole(roles, s.bonusRoles) ? s.bonusEntries : 0);
}

/** Whether a rule of this giveaway needs the member (their roles, their join date or their level). */
export const needsRules = (g: Giveaway, s: GiveawaySettings) => Boolean(g.role_id || g.level > 0 || s.memberAge > 0 || s.blockedRoles.length);

/** Whether a Join must read the member (a rule or extra entries need their roles or join date). */
const needsMember = (g: Giveaway, s: GiveawaySettings) => needsRules(g, s) || s.bonusRoles.length > 0;

/** Their level through leveling's registry (no XP yet is level 0). */
async function levelOf(core: GiveawaysCore, guild: string, user: string): Promise<number> {
  return (await core.module("leveling")?.levelOf(guild, user))?.level ?? 0;
}

function failedRule(g: Giveaway, s: GiveawaySettings, member: GuildMember, level: number, at: number): Failed | null {
  if (hasAnyRole(member.roles, s.blockedRoles)) return "blocked";
  if (g.role_id && !member.roles.includes(g.role_id)) return "role";
  if (s.memberAge > 0 && member.joinedAt + s.memberAge > at) return "new";
  if (g.level > 0 && level < g.level) return "level";
  return null;
}

/**
 * Why a Join is refused, beside the card's sentence (`refused`), for words of its own (the dashboard's): `from` is when
 * they could enter (account and new; past the end for "this one"), `level` theirs.
 */
export type JoinRefusal = { refused: string; why: "account" | "unread" | Failed; from?: number; level?: number };

/** The account-age rule alone: free (read from the user id), so a check that costs a read can come after it. */
export function accountRefusal(g: Giveaway, s: GiveawaySettings, user: string, now: number): JoinRefusal | null {
  if (s.accountAge <= 0) return null;
  const from = accountMadeAt(user) + s.accountAge;
  if (from <= now) return null;
  return { refused: from > g.ends_at ? TEXT.accountNewThis(lengthWords(s.accountAge)) : TEXT.accountNew(from), why: "account", from };
}

/**
 * The rules that need the member, for someone whose member was read: why they can't enter, or null when they can. A
 * Join's check (checkJoin) and the page's cards (dashboard.ts) both ask this, so a card offers Join only when a press
 * would pass these rules.
 */
export async function ruleRefusal(core: GiveawaysCore, g: Giveaway, s: GiveawaySettings, user: string, member: GuildMember, now: number): Promise<JoinRefusal | null> {
  const level = g.level > 0 ? await levelOf(core, g.guild_id, user) : 0;
  switch (failedRule(g, s, member, level, now)) {
    case "blocked": return { refused: TEXT.blocked, why: "blocked" };
    case "role": return { refused: TEXT.needRole(roleMention(g.role_id!)), why: "role" };
    case "level": return { refused: TEXT.needLevel(g.level, level), why: "level", level };
    case "new": {
      const from = member.joinedAt + s.memberAge;
      return { refused: from > g.ends_at ? TEXT.memberNewThis(lengthWords(s.memberAge)) : TEXT.memberNew(from), why: "new", from };
    }
    default: return null;
  }
}

/** A Join's check: their entries, or the sentence that says why not (nothing is written then). */
export async function checkJoin(core: GiveawaysCore, g: Giveaway, s: GiveawaySettings, user: string, now: number): Promise<{ tickets: number } | JoinRefusal> {
  const account = accountRefusal(g, s, user, now);
  if (account) return account;
  if (!needsMember(g, s)) return { tickets: 1 };
  const member = await core.member(g.guild_id, user).catch(() => null);
  if (!member) return { refused: TEXT.unread, why: "unread" };
  return (await ruleRefusal(core, g, s, user, member, now)) ?? { tickets: ticketsFor(member.roles, s) };
}

/** What a draw saves for someone drawn: they won, or were skipped and why (`reason`). */
export interface Outcome { status: "won" | "skipped"; reason: string; joined_at: number | null }

/**
 * A person drawn, checked again: left the server, now blocked, the giveaway's role gone, too new or too low a level
 * means skipped. "busy" when Discord or camel said wait (a rate cap): nothing is decided, and the draw goes on later.
 * Any other error reading them keeps them ("unchecked"): nobody is skipped over the bot's own failure. Account age was
 * checked when they joined and doesn't change. Change who may win here (no staff: `core.isStaff`; no repeat winners:
 * a query of `giveaways_winners` with `ctx`), with a reason of your own (log.ts's skipLine words it).
 */
export async function eligible(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings, user: string): Promise<Outcome | "busy"> {
  let member: GuildMember | null;
  try {
    member = await core.member(g.guild_id, user);
  } catch (error) {
    if (isBusy(error)) return "busy";
    core.log(`couldn't read ${user} at giveaway #${g.number}'s draw, kept: ${errorText(error)}`);
    return { status: "won", reason: "unchecked", joined_at: null };
  }
  if (!member) return { status: "skipped", reason: "left", joined_at: null };
  const level = g.level > 0 ? await levelOf(core, g.guild_id, user) : 0;
  const failed = failedRule(g, s, member, level, g.ends_at);
  return { status: failed ? "skipped" : "won", reason: failed ?? "", joined_at: member.joinedAt };
}
