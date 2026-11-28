// The check: every way a member is kept up to date (talking, joining, a press, being verified, the hourly trickle,
// Update everyone, a rank change) runs checkMember, which is safe to run twice. Its steps (roblox.md 8.1):
//  1. Not in the server: marked left. 2. Not linked on camel's page: the unlink steps if they were linked, else nothing
//  (a member who never linked is never touched). 3. A new or changed account: its date and ban, the requirements, the
//  log line, roblox:linked. 4. Their ranks in every bound group (one read). 5. An accepted application's rank waiting
//  for them (a held member's waits). 6. The read-back hold. 7. The gate: with verification, only members with its
//  Verified role get Roblox roles; alone, a held member gets none. 8-9. Wanted and managed roles, given and taken (a
//  held or gated member's ranks go). 10. The nickname. 11. A rank changed on Roblox: the rank log. 12. The row.
// No step reads a Discord role to decide a rank, and only step 5 sets one: that is what keeps it free of loops.
import type { Ctx, GuildMember, RobloxLink, RobloxMembership } from "camel-bots";
import { errorText, escapeMarkdown, hasAnyRole, isBusy, roleMention, userMention } from "../core/index.ts";
import { emitRoblox, rosterApi } from "./api.ts";
import { BUSY_RETRY_MS, NICKNAMES, READBACK_HOLD, REQUIREMENTS_ONGOING, TEXT } from "./config.ts";
import { nicknameTemplate, type RobloxCore, type Values } from "./settings.ts";
import { addRankRow, blankPerson, deletePending, getPending, getPerson, listBinds, markLeft, parseRanks, savePerson, setChecked, type Bind, type Flag, type Person, type Ranks } from "./store.ts";
import { boundGroups, wantedFromBinds } from "./binds.ts";
import { heldLogLine, holdFor } from "./requirements.ts";
import { nicknameFor } from "./nickname.ts";
import { applicationRank } from "./ranks.ts";
import { groupName, isRobloxBusy, logLine, markCounter, rankingBlocked, rankingKey } from "./reads.ts";

/**
 * Why a check runs: "staff" (an Update by staff) also takes the roles of someone kept by "Leave them until staff update";
 * "queued" and "trickle" run as queued jobs, which Discord's "slow down" makes the queue try again.
 */
export type Why = "queued" | "trickle" | "join" | "press" | "staff" | "verified" | "ranked" | "bus" | "setup";

/** What a check found and did, which the member, staff and the logs read. */
export interface Checked {
  kind: "ok" | "held" | "gated" | "unlinked" | "none" | "left" | "busy";
  person: Person | null;
  /** A new link here, or a changed account. */
  first: boolean;
  given: string[];
  taken: string[];
  /** Roles Discord refused (the bot's role is below them): staff see the problem in /settings. */
  refused: string[];
  nick: string | null;
  nickFailed: "owner" | "above" | null;
  /** Discord said slow down: what's left waits for a check a minute later. */
  slowed: boolean;
  /** With rank binds, they aren't in the server's group. */
  notInGroup: boolean;
  /** They were in the server's group at their last check, and aren't now. */
  leftGroup: boolean;
}

const result = (kind: Checked["kind"], person: Person | null, rest: Partial<Checked> = {}): Checked => ({
  kind, person, first: false, given: [], taken: [], refused: [], nick: null, nickFailed: null, slowed: false, notInGroup: false, leftGroup: false, ...rest,
});

/** The roles this module gives and takes in a server: every bind's, and the Role for linked members (alone). */
function managedRoles(binds: readonly Bind[], linkedRole: string | null): Set<string> {
  return new Set([...binds.map(bind => bind.role_id), ...(linkedRole ? [linkedRole] : [])]);
}

export async function checkMember(ctx: Ctx, core: RobloxCore, guild: string, user: string, why: Why): Promise<Checked> {
  const now = Date.now();
  const settings = await core.settings(guild);
  const row = await getPerson(ctx, guild, user);
  // Just verified: read again, as verification may have read them before it gave its role in this event.
  const member = await core.member(guild, user, { fresh: why === "verified" });
  if (!member) {
    if (row) await markLeft(ctx, guild, user, now);
    return result("left", row);
  }
  if (member.bot) return result("none", row);
  const verification = core.module("verification");
  const linkedRole = verification ? null : settings.linkedRole;
  const link = await ctx.roblox.linked(user);
  if (!link) return unlink(ctx, core, guild, settings, row, member, linkedRole, why, now);

  // 3-4. The account (a new one read in full) and their ranks in every bound group.
  const before = row ?? blankPerson(user);
  const binds = await listBinds(ctx, guild);
  let read: Awaited<ReturnType<typeof readAccount>>;
  try {
    read = await readAccount(ctx, before, link, boundGroups(binds, settings.group), now);
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    // Nothing is counted as a failure: they're looked at again in about an hour.
    if (row) await setChecked(ctx, guild, user, now - settings.checkEvery + BUSY_RETRY_MS);
    return result("busy", row);
  }
  const { person, ranks, banned, changed } = read;
  if (member.name !== person.nick) person.dname = member.name;

  // 5-6. The read-back hold, then the requirements, then an application's rank waiting for them. A held member's rank
  // waits: staff let them in first.
  if (person.ranked_at > now - READBACK_HOLD && ranks[String(person.ranked_group)]) ranks[String(person.ranked_group)] = [person.ranked_to, person.ranked_name];

  // The requirements: at linking, and again while they hold someone (an account grows old enough, they join the group).
  const wasFlag = person.flag;
  if (changed || (person.flag && !person.allowed_by) || REQUIREMENTS_ONGOING) person.flag = await holdFor(ctx, guild, settings, person, ranks, banned, now);
  const held = person.flag !== null && !person.allowed_by;
  const heldLine = held && person.flag !== wasFlag ? await heldLogLine(ctx, guild, person.flag!, person, settings, escapeMarkdown(await groupName(ctx, guild, settings.group)), now) : "";

  // It waits, too, for an event in that server where the owner's key may rank: never a timer's, the queue's or the
  // hourly trickle's with one database for every server, nor another server's (rankingBlocked).
  let pending = await getPending(ctx, guild, user);
  let applied = false;
  if (pending && !held && settings.rankFromApplications && rankingKey(ctx, settings) && !rankingBlocked(ctx, core, guild)) {
    const current = ranks[String(pending.group_id)]?.[0] ?? 0;
    if (current >= pending.rank) {
      await deletePending(ctx, guild, user);
      pending = null;
    } else if (current >= 1) {
      const name = escapeMarkdown(await groupName(ctx, guild, pending.group_id));
      const from = { rank: current, name: ranks[String(pending.group_id)]![1] };
      const done = await applicationRank(ctx, core, guild, settings, { roblox: link.id, name: link.name, user }, pending.group_id, name, from, pending.rank, pending.application);
      if (done.ok) {
        await deletePending(ctx, guild, user);
        Object.assign(person, { ranked_group: pending.group_id, ranked_to: done.to.rank, ranked_name: done.to.name, ranked_at: Date.now() });
        pending = null;
        applied = true;
      }
    }
  }

  // 7. The gate. With verification in the bot, its Verified role opens the server: nothing here gives a role before it.
  const verifiedRole = verification ? await verification.verifiedRole(guild) : null;
  const gated = verification !== null && !(verifiedRole && member.roles.includes(verifiedRole));

  // 8-9. What they should have, and what changes.
  const managed = managedRoles(binds, linkedRole);
  const wanted = new Set(held || gated ? [] : [...(linkedRole ? [linkedRole] : []), ...wantedFromBinds(binds, ranks), ...(pending ? [pending.role_id] : [])]);
  let give: string[] = [], take: string[] = [];
  if (!gated) give = [...wanted].filter(role => !member.roles.includes(role));
  // A held or gated member gets nothing. One who passed at their last check on this same account (staff's Let in counts),
  // or who switched to an account that fails, loses what this module manages: losing verification's Verified role takes
  // their Roblox roles too.
  const passedBefore = before.roblox_id > 0 && before.roblox_id === link.id && (before.flag === null || before.allowed_by !== "");
  const mayTake = held || gated ? (changed && before.roblox_id > 0) || passedBefore : settings.takeRoles;
  if (mayTake) take = [...managed].filter(role => member.roles.includes(role) && !wanted.has(role));
  const roles = await changeRoles(ctx, core, guild, user, give, take, why);
  if (roles.given.length || roles.taken.length) person.nick_blocked = 0;

  // 10. The nickname.
  let nick: string | null = null, nickFailed: Checked["nickFailed"] = null;
  if (NICKNAMES && !gated && !held && !roles.slowed) ({ nick, nickFailed } = await nickname(ctx, core, guild, settings, person, member, ranks));

  // 11. A rank changed on Roblox (not by the bot): the rank log.
  const main = settings.group > 0 ? ranks[String(settings.group)]?.[0] ?? 0 : -1;
  if (!changed && !applied && why !== "ranked" && before.main_rank >= 0 && main >= 0 && main !== before.main_rank) {
    await seenOnRoblox(ctx, core, guild, settings, person, before, ranks, main);
  }

  // 12. The row, then what others hear.
  Object.assign(person, { ranks: JSON.stringify(ranks), main_rank: main, checked_at: now, ...(nick ? { nick } : {}) });
  await savePerson(ctx, guild, person);
  if (!held && !gated && roles.refused.length === 0 && !roles.slowed) await markCounter(ctx, guild, "last_sync_at");
  if (changed) {
    const line = before.roblox_id > 0 && before.roblox_name
      ? TEXT.logChanged(userMention(user), escapeMarkdown(before.roblox_name), escapeMarkdown(link.name))
      : TEXT.logLinked(userMention(user), escapeMarkdown(link.name), link.via === "oauth");
    await logLine(core, guild, settings.logChannel, line);
    await emitRoblox(core, "roblox:linked", {
      guild, user: { id: user, name: member.name, avatar: member.avatar }, account: { id: link.id, name: link.name, displayName: link.displayName }, first: before.linked_at === 0,
    });
  }
  if (heldLine) await logLine(core, guild, settings.logChannel, heldLine);
  const rankBinds = binds.some(bind => bind.kind === "rank" && bind.group_id === settings.group);
  return result(gated ? "gated" : held ? "held" : "ok", person, {
    first: changed, ...roles, nick, nickFailed, notInGroup: rankBinds && main === 0 && !held && !gated, leftGroup: !changed && before.main_rank >= 1 && main === 0,
  });
}

/**
 * A linked account as this server keeps it: one new here (or another than before) is read in full once (its date and
 * a ban on Roblox); then their ranks in `groups`, in one read. Throws ctx.roblox's "busy".
 */
export async function readAccount(ctx: Ctx, before: Person, link: RobloxLink, groups: readonly number[], now: number) {
  const changed = before.roblox_id !== link.id;
  const person: Person = changed
    ? { ...before, roblox_id: link.id, roblox_name: link.name, display_name: link.displayName, ranks: "{}", main_rank: -1, ranked_group: 0, ranked_to: 0, ranked_at: 0, flag: null, allowed_by: "", named_at: now, linked_at: before.linked_at || now, account_linked_at: now }
    : { ...before, flag: before.flag === "unlinked" ? null : before.flag, account_linked_at: before.account_linked_at || before.linked_at || now };
  Object.assign(person, { status: "linked", via: link.via, left_at: 0 });
  let banned = person.flag === "banned";
  if (changed) {
    const account = await ctx.roblox.user(link.id);
    person.account_at = Date.parse(account?.created ?? "") || 0;
    banned = account?.banned === true;
  }
  return { person, ranks: ranksIn(await ctx.roblox.groups(link.id), groups), banned, changed };
}

/** Their rank and its name in each of `groups` (0 and "" when they aren't in it), by group id. */
export function ranksIn(memberships: readonly RobloxMembership[], groups: readonly number[]): Ranks {
  const ranks: Ranks = {};
  for (const id of groups) {
    const found = memberships.find(entry => entry.group.id === id);
    ranks[String(id)] = found ? [found.role.rank, found.role.name] : [0, ""];
  }
  return ranks;
}

/**
 * Not linked on camel's page. Never linked here: nothing changes, ever. Linked before: they unlinked, so (by "When
 * someone unlinks") their Roblox roles go, the nickname the bot set is reset and the row forgets the account; or
 * everything stays until staff press Update.
 */
async function unlink(ctx: Ctx, core: RobloxCore, guild: string, settings: Values, row: Person | null, member: GuildMember, linkedRole: string | null, why: Why, now: number): Promise<Checked> {
  const person = row ?? blankPerson(member.id);
  if (person.roblox_id === 0 || person.status !== "linked") {
    await savePerson(ctx, guild, { ...blankPerson(member.id), linked_at: person.linked_at, checked_at: now });
    return result("none", person);
  }
  const name = escapeMarkdown(person.roblox_name);
  if (settings.onUnlink === "keep" && why !== "staff") {
    if (person.flag !== "unlinked") await logLine(core, guild, settings.logChannel, TEXT.logUnlinked(userMention(member.id), name, true));
    await savePerson(ctx, guild, { ...person, flag: "unlinked", checked_at: now });
    return result("unlinked", person);
  }
  const binds = await listBinds(ctx, guild);
  const take = [...managedRoles(binds, linkedRole)].filter(role => member.roles.includes(role));
  const roles = await changeRoles(ctx, core, guild, member.id, [], take, why);
  if (NICKNAMES && person.nick && member.name === person.nick) {
    await ctx.discord.setNickname(guild, member.id, null, { reason: "Roblox: unlinked" }).catch(error => core.log(`couldn't reset a nickname: ${errorText(error)}`));
  }
  await savePerson(ctx, guild, { ...blankPerson(member.id), linked_at: person.linked_at, checked_at: now });
  await logLine(core, guild, settings.logChannel, TEXT.logUnlinked(userMention(member.id), name, false));
  return result("unlinked", null, roles);
}

/**
 * Give and take roles, one Discord call each. A refusal (the bot's role below it) is shown in /settings and the rest go
 * on; a deleted role is its own problem; "slow down" stops here, and the rest waits for a check through the queue (a
 * queued check's job tries again itself).
 */
export async function changeRoles(ctx: Ctx, core: RobloxCore, guild: string, user: string, give: readonly string[], take: readonly string[], why: Why): Promise<Pick<Checked, "given" | "taken" | "refused" | "slowed">> {
  const done = { given: [] as string[], taken: [] as string[], refused: [] as string[], slowed: false };
  const changes = [...give.map(role => ({ role, add: true })), ...take.map(role => ({ role, add: false }))];
  for (const { role, add } of changes) {
    try {
      if (add) await ctx.discord.addRole(guild, user, role, { reason: "Roblox: their rank and link" });
      else await ctx.discord.removeRole(guild, user, role, { reason: "Roblox: no longer fits their rank or link" });
      (add ? done.given : done.taken).push(role);
    } catch (error) {
      const said = errorText(error);
      if (isBusy(error)) {
        done.slowed = true;
        if (why !== "queued" && why !== "trickle") await queueCheck(core, guild, [user]);
        break;
      }
      if (/isn't a member|unknown member/i.test(said)) break;
      if (/unknown role|10011/i.test(said)) await core.problem(guild, `roblox-bind:${role}`, TEXT.problemBind(roleMention(role)));
      else {
        done.refused.push(role);
        const isPermOnly = /hasn't allowed|missing permissions|manage roles|50013/i.test(said) && !/above|higher|below|hierarchy/i.test(said);
        await core.problem(guild, isPermOnly ? "roblox-perms" : "roblox-roles", isPermOnly ? TEXT.problemPerms : TEXT.problemRoles(roleMention(role)));
      }
    }
  }
  return done;
}

/** The nickname from the Nickname setting, when it differs and they may be renamed. A refusal isn't tried again until their roles change. */
async function nickname(ctx: Ctx, core: RobloxCore, guild: string, settings: Values, person: Person, member: GuildMember, ranks: Ranks): Promise<Pick<Checked, "nick" | "nickFailed">> {
  const none = { nick: null, nickFailed: null };
  const template = nicknameTemplate(settings);
  if (!template || person.nick_blocked || hasAnyRole(member.roles, settings.keepNicknames)) return none;
  const main = ranks[String(settings.group)];
  const callsign = template.includes("{callsign}") ? (await rosterApi(core)?.callsignOf(guild, person.user_id)) ?? "" : "";
  const nick = nicknameFor(template, {
    roblox: person.roblox_name, display: person.display_name, rank: main && main[0] >= 1 ? main[1] : "", callsign, discord: person.dname || member.name,
  });
  if (!nick || nick === member.name) return none;
  if ((await ctx.discord.getServer(guild)).owner === person.user_id) {
    person.nick_blocked = 1;
    return { nick: null, nickFailed: "owner" };
  }
  try {
    await ctx.discord.setNickname(guild, person.user_id, nick, { reason: "Roblox: their nickname from Roblox" });
    return { nick, nickFailed: null };
  } catch (error) {
    const said = errorText(error);
    if (isBusy(error)) return none;
    if (/manage ?nicknames/i.test(said)) await core.problem(guild, "roblox-nick", TEXT.problemNick);
    person.nick_blocked = 1;
    return { nick: null, nickFailed: "above" };
  }
}

/** A rank a check saw change on Roblox: the rank log (with Show rank changes made on Roblox), the log when they left, the bus. */
async function seenOnRoblox(ctx: Ctx, core: RobloxCore, guild: string, settings: Values, person: Person, before: Person, ranks: Ranks, main: number): Promise<void> {
  const name = escapeMarkdown(await groupName(ctx, guild, settings.group));
  const from = { rank: before.main_rank, name: parseRanks(before)[String(settings.group)]?.[1] ?? "" };
  const to = { rank: main, name: ranks[String(settings.group)]?.[1] || "Guest" };
  if (main === 0) await logLine(core, guild, settings.logChannel, TEXT.logLeftGroup(userMention(person.user_id), name));
  else if (from.rank > 0) {
    // Kept as a rank change made on Roblox (`by` ""): whois's last rank change.
    await addRankRow(ctx, guild, { roblox_id: person.roblox_id, user_id: person.user_id, group_id: settings.group, from_rank: from.rank, from_name: from.name, to_rank: to.rank, to_name: to.name, by: "", reason: "" });
    if (settings.showRobloxChanges) await logLine(core, guild, settings.rankLog, TEXT.logSeen(userMention(person.user_id), escapeMarkdown(to.name), name, escapeMarkdown(from.name)), "ranks");
  }
  await emitRoblox(core, "roblox:rank-changed", {
    guild, user: person.user_id, account: { id: person.roblox_id, name: person.roblox_name }, group: { id: settings.group, name },
    from: { rank: from.rank, name: from.name || "Guest" }, to, by: "", reason: "",
  });
}

/** A check for a member who isn't the event's, through the queue (lane `other`, 60 a minute). */
export async function queueCheck(core: RobloxCore, guild: string, users: readonly string[]): Promise<number> {
  return core.queue.add(guild, "check", users.map(user => ({ user })), "other");
}

export type { Flag };
