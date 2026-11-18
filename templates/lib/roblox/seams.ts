// What other modules hear from roblox and ask of it (roblox.md 8.5, seams.md): the bus listeners and the api.
// - verification:verified: a check of that member (the gate just opened).
// - applications:decided (accepted): with Rank from accepted applications and a key, the group rank of a single-rank
//   bound role it gave, at once or pending until they link and join; off, a bound role among those it gave is logged once.
// - applications:reopened (was accepted): that application's pending rank is dropped; a rank already set stays.
// - roster:changed: a nickname check, when the Nickname uses {callsign}.
// - roblox:set-rank and roblox:sync: the bot's `custom` sets a rank, or checks someone now.
import type { Ctx } from "camel-bots";
import { escapeMarkdown, roleMention, userMention, type Events, type Listener } from "../core/index.ts";
import type { RobloxAccount, RobloxApi, RobloxCheck, RobloxOn } from "./api.ts";
import { NICKNAMES, RANKING, TEXT } from "./config.ts";
import { nicknameTemplate, type RobloxCore, type RobloxSettings } from "./settings.ts";
import { blankPerson, deletePending, firstTime, getPerson, linkedTo, listBinds, parseRanks, rankFromApplication, savePending, type Person } from "./store.ts";
import { singleRank } from "./binds.ts";
import { busRankRule } from "./authority.ts";
import { applicationRank, changeRank } from "./ranks.ts";
import { blockedText, eventIn, groupName, isRobloxBusy, liveLinkOf, logLine, rankingAllowed, rankingBlocked, rankingKey, readGroup } from "./reads.ts";
import { heldText, holdFor, staffReason } from "./requirements.ts";
import { checkMember, queueCheck, ranksIn, readAccount } from "./sync.ts";
import { staffAnswer } from "./everyone.ts";

type On = { [K in keyof Events]?: Listener<K, RobloxSettings> };

export const LISTENERS: On & RobloxOn = {
  "verification:verified": async (data, ctx, core) => {
    await checkMember(ctx, core, data.guild, data.user.id, "verified");
  },

  "applications:decided": async (data, ctx, core) => {
    // applications decides only on a reviewer's press in that server (applications/decide.ts): this event is its own.
    eventIn(data.guild);
    if (data.outcome !== "accepted") return;
    const settings = await core.settings(data.guild);
    const binds = await listBinds(ctx, data.guild);
    const bound = data.gaveRoles.map(role => singleRank(binds, role)).filter(bind => bind !== null).sort((a, b) => b.min_rank - a.min_rank);
    if (!bound.length) return;
    if (settings.rankFromApplications && !rankingAllowed(ctx, data.guild)) {
      if (await firstTime(ctx, data.guild, "app-others-server")) {
        await logLine(core, data.guild, settings.rankLog, TEXT.logAppOthersServer(data.number, roleMention(bound[0]!.role_id), escapeMarkdown(bound[0]!.group_name)), "ranks");
      }
      return;
    }
    if (!settings.rankFromApplications || !rankingKey(ctx, settings)) {
      if (await firstTime(ctx, data.guild, `app-warned:${data.number}`)) {
        await logLine(core, data.guild, settings.rankLog, TEXT.logAppOff(data.number, roleMention(bound[0]!.role_id), escapeMarkdown(bound[0]!.group_name)), "ranks");
      }
      return;
    }
    // The highest rank its roles stand for: set now when they're linked and in the group (never lowered), else kept.
    const bind = bound[0]!;
    const group = escapeMarkdown(bind.group_name || (await groupName(ctx, data.guild, bind.group_id)));
    const rankName = (await ctx.roblox.group(bind.group_id).catch(() => null))?.roles.find(role => role.rank === bind.min_rank)?.name ?? String(bind.min_rank);
    // The account camel has now, not this server's row: it can be 12 hours behind a relink.
    const link = await liveLinkOf(ctx, data.user);
    const person = await getPerson(ctx, data.guild, data.user);
    // A held member's accepted rank waits for staff's Let in anyway, as their other roles do.
    const held = person !== null && person.flag !== null && !person.allowed_by;
    const current = link && !held ? (await ctx.roblox.groups(link.roblox)).find(entry => entry.group.id === bind.group_id)?.role : undefined;
    if (link && current) {
      if (current.rank >= bind.min_rank) return;
      const done = await applicationRank(ctx, core, data.guild, settings, { ...link, user: data.user }, bind.group_id, group, current, bind.min_rank, data.number);
      if (done.ok) return void await checkMember(ctx, core, data.guild, data.user, "ranked");
    }
    await savePending(ctx, data.guild, { user_id: data.user, group_id: bind.group_id, rank: bind.min_rank, rank_name: rankName, role_id: bind.role_id, application: data.number, by: data.by, at: Date.now() });
    await logLine(core, data.guild, settings.rankLog, TEXT.logAppPending(userMention(data.user), data.number, escapeMarkdown(rankName), group), "ranks");
  },

  "applications:reopened": async (data, ctx, core) => {
    if (data.was !== "accepted") return;
    await deletePending(ctx, data.guild, data.user, data.number);
    const set = await rankFromApplication(ctx, data.guild, data.number);
    if (!set) return;
    const settings = await core.settings(data.guild);
    await logLine(core, data.guild, settings.rankLog, TEXT.logAppReopened(data.number, userMention(data.user), escapeMarkdown(set.to_name), escapeMarkdown(await groupName(ctx, data.guild, set.group_id))), "ranks");
  },

  "roster:changed": async (data, ctx, core) => {
    if (NICKNAMES && nicknameTemplate(await core.settings(data.guild)).includes("{callsign}")) await queueCheck(core, data.guild, [data.user]);
  },

  "roblox:set-rank": async (data, ctx, core) => {
    if (!RANKING) return { ok: false, text: TEXT.rankingOff };
    // Only from an event in that server (never a schedule's, or another server's), and only where the owner's key may rank.
    const blocked = rankingBlocked(ctx, core, data.guild);
    if (blocked) return { ok: false, text: blockedText(blocked) };
    const settings = await core.settings(data.guild);
    if (!rankingKey(ctx, settings)) return { ok: false, text: TEXT.noKey };
    try {
      const group = await readGroup(ctx, core, data.guild, settings.group);
      if (!group) return { ok: false, text: TEXT.noGroupSet(core.command("setup")) };
      const link = await liveLinkOf(ctx, data.user);
      if (!link) return { ok: false, text: TEXT.hasntLinked(userMention(data.user)) };
      const person = await getPerson(ctx, data.guild, data.user);
      if (person?.flag && !person.allowed_by) return { ok: false, text: TEXT.rankHeld(core.command("whois")) };
      const asked = String(data.rank).trim().toLowerCase();
      const to = group.roles.find(role => role.name.toLowerCase() === asked || String(role.rank) === asked);
      if (!to) return { ok: false, text: TEXT.noSuchRank(escapeMarkdown(String(data.rank)), escapeMarkdown(group.name)) };
      const current = (await ctx.roblox.groups(link.roblox)).find(entry => entry.group.id === group.id)?.role ?? { id: 0, name: "Guest", rank: 0 };
      const refused = busRankRule({ ...link, user: data.user, rank: current.rank }, to.rank, group.name);
      if (refused) return { ok: false, text: refused };
      const by = /^\d{17,20}$/.test(data.by) ? userMention(data.by) : escapeMarkdown(data.by || data.from);
      const done = await changeRank(ctx, core, data.guild, settings, {
        ...link, user: data.user, group: group.id, groupName: escapeMarkdown(group.name), from: current,
        to: to.rank, by: data.by || data.from, byName: by, byLabel: data.by || data.from, reason: data.reason, kind: "staff",
      });
      if (!done.ok) return done;
      await checkMember(ctx, core, data.guild, data.user, "ranked");
      return { ok: true, from: { rank: done.from.rank, name: done.from.name }, to: { rank: done.to.rank, name: done.to.name } };
    } catch (error) {
      if (isRobloxBusy(error)) return { ok: false, text: TEXT.busy };
      throw error;
    }
  },

  "roblox:sync": async (data, ctx, core) => {
    const checked = await checkMember(ctx, core, data.guild, data.user, "bus");
    return { text: await staffAnswer(ctx, core, data.guild, data.user, checked) };
  },
};

/** A row as others read it. */
function accountOf(person: Person, group: number): RobloxAccount {
  const main = parseRanks(person)[String(group)];
  return {
    id: person.roblox_id, name: person.roblox_name, displayName: person.display_name, via: person.via,
    inGroup: (main?.[0] ?? 0) >= 1, rank: main ? main[0] : null, rankName: main ? main[1] : null, checkedAt: person.checked_at,
  };
}

/** What other modules read (core.module("roblox")): reads only. */
export function robloxApi(ctx: Ctx, core: RobloxCore): RobloxApi {
  return {
    async account(guild, user, options) {
      const settings = await core.settings(guild);
      const row = await getPerson(ctx, guild, user);
      if (!options?.live) return row?.status === "linked" && row.roblox_id && row.flag !== "unlinked" ? accountOf(row, settings.group) : null;
      const link = await ctx.roblox.linked(user);
      if (!link) return null;
      const ranks = ranksIn(await ctx.roblox.groups(link.id), settings.group > 0 ? [settings.group] : []);
      return accountOf({ ...(row ?? blankPerson(user)), roblox_id: link.id, roblox_name: link.name, display_name: link.displayName, via: link.via, ranks: JSON.stringify(ranks) }, settings.group);
    },

    async namesOf(guild, users) {
      if (!users.length) return {};
      const rows = await ctx.sql.query<{ user_id: string; roblox_name: string }>(
        "select user_id, roblox_name from roblox_people where guild_id = ? and status = 'linked' and roblox_id > 0 and user_id in (select value from json_each(?))", guild, JSON.stringify(users));
      return Object.fromEntries(rows.map(row => [row.user_id, row.roblox_name]));
    },

    // Read only: the check that follows `verification:verified` keeps the row, logs the link and gives the roles.
    async check(guild, user): Promise<RobloxCheck> {
      const settings = await core.settings(guild);
      const now = Date.now();
      const link = await ctx.roblox.linked(user);
      if (!link) return { ok: false, why: "unlinked", text: TEXT.unlinked, staffText: TEXT.staffUnlinked };
      let read: Awaited<ReturnType<typeof readAccount>>;
      try {
        read = await readAccount(ctx, (await getPerson(ctx, guild, user)) ?? blankPerson(user), link, settings.group > 0 ? [settings.group] : [], now);
      } catch (error) {
        if (!isRobloxBusy(error)) throw error;
        return { ok: false, why: "busy", text: TEXT.busy, staffText: TEXT.busy };
      }
      const { person, ranks, banned } = read;
      person.ranks = JSON.stringify(ranks);
      // Keep what staff let them past as it was (its whois line); a member let in is never held by it again.
      const flag = person.allowed_by ? person.flag : await holdFor(ctx, guild, settings, person, ranks, banned, now);
      // Read only: the check that follows verification:verified keeps the row, so it still sees a new link (its log line,
      // roblox:linked) and a held one, and takes the old account's roles when a new account fails.
      if (!flag || flag === "unlinked" || person.allowed_by) return { ok: true, account: accountOf(person, settings.group) };
      const name = escapeMarkdown(await groupName(ctx, guild, settings.group));
      return {
        ok: false, why: flag, text: heldText(flag, person, settings, name, await core.timezone(guild), now),
        staffText: await staffReason(ctx, guild, flag, person, settings, name, now),
      };
    },

    async discordOf(guild, robloxId) {
      // A member a requirement holds isn't the account's person here (a shared account's second holder, say).
      return (await linkedTo(ctx, guild, robloxId)).find(holder => holder.flag === null)?.user_id ?? null;
    },

    async boundRoles(guild) {
      const settings = await core.settings(guild);
      const roles = (await listBinds(ctx, guild)).map(bind => bind.role_id);
      if (settings.linkedRole && !core.module("verification")) roles.push(settings.linkedRole);
      return [...new Set(roles)];
    },

    async group(guild) {
      const settings = await core.settings(guild);
      if (settings.group <= 0) return null;
      return { id: settings.group, name: await groupName(ctx, guild, settings.group), url: `https://www.roblox.com/communities/${settings.group}` };
    },

    async ranksFromDiscord(guild) {
      // A server ranking isn't allowed in offers no role that follows ranks as an application's role.
      if (!rankingAllowed(ctx, guild)) return false;
      const settings = await core.settings(guild);
      return settings.rankFromApplications && rankingKey(ctx, settings) !== null;
    },
  };
}
