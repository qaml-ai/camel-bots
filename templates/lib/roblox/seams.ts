// What other modules hear from roblox and ask of it (roblox.md 8.5, seams.md): the bus listeners and the api.
// - verification:verified: a check of that member (the gate just opened).
// - applications:decided (accepted): with Rank from accepted applications and a key, the group rank of a single-rank
//   bound role it gave, at once or pending until they link and join; off, a bound role among those it gave is logged once.
// - applications:reopened (was accepted): that application's pending rank is dropped; a rank already set stays.
// - roster:changed: a nickname check, when the Nickname uses {callsign}.
// - roblox:set-rank and roblox:sync: the bot's `custom` sets a rank, or checks someone now.
import type { Ctx } from "camel-bots";
import { escapeMarkdown, roleMention, userMention, type Events, type Listener } from "../core/index.ts";
import type { Apis, RobloxAccount } from "../core/events.ts";
import { NICKNAMES, RANKING, TEXT } from "./config.ts";
import { nicknameTemplate, type RobloxCore, type RobloxSettings } from "./settings.ts";
import { blankPerson, deletePending, firstTime, getPerson, linkedTo, listBinds, parseRanks, rankFromApplication, savePending, type Person } from "./store.ts";
import { singleRank } from "./binds.ts";
import { busRankRule } from "./authority.ts";
import { changeRank } from "./ranks.ts";
import { groupName, isRobloxBusy, logLine, rankingKey, readGroup } from "./reads.ts";
import { heldText, holdFor, staffReason } from "./requirements.ts";
import { checkMember, finishLater, queueCheck, ranksIn } from "./sync.ts";
import { staffAnswer } from "./everyone.ts";

type On = { [K in keyof Events]?: Listener<K, RobloxSettings> };

/** Their Roblox account: this server's row, else camel's link (one Discord call for someone not in the event). */
async function linkOf(ctx: Ctx, guild: string, user: string): Promise<{ id: number; name: string } | null> {
  const row = await getPerson(ctx, guild, user);
  if (row?.status === "linked" && row.roblox_id && row.flag !== "unlinked") return { id: row.roblox_id, name: row.roblox_name };
  return ctx.roblox.linked(user);
}

export const LISTENERS: On = {
  "verification:verified": async (data, ctx, core) => {
    await finishLater(core, data.guild, await checkMember(ctx, core, data.guild, data.user.id, "verified"), data.user.id);
  },

  "applications:decided": async (data, ctx, core) => {
    if (data.outcome !== "accepted") return;
    const settings = await core.settings(data.guild);
    const binds = await listBinds(ctx, data.guild);
    const bound = data.gaveRoles.map(role => singleRank(binds, role)).filter(bind => bind !== null).sort((a, b) => b.min_rank - a.min_rank);
    if (!bound.length) return;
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
    const link = await linkOf(ctx, data.guild, data.user);
    const current = link ? (await ctx.roblox.groups(link.id)).find(entry => entry.group.id === bind.group_id)?.role : undefined;
    if (link && current) {
      if (current.rank >= bind.min_rank) return;
      const done = await changeRank(ctx, core, data.guild, settings, {
        roblox: link.id, name: link.name, user: data.user, group: bind.group_id, groupName: group, from: { rank: current.rank, name: current.name }, to: bind.min_rank,
        by: `applications:${data.number}`, byName: `application #${data.number}`, byLabel: `Application #${data.number}`, reason: "", kind: "application", application: data.number,
      });
      if (done.ok) return void await finishLater(core, data.guild, await checkMember(ctx, core, data.guild, data.user, "ranked"), data.user);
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
    const settings = await core.settings(data.guild);
    if (!RANKING) return { ok: false, text: TEXT.rankingOff };
    if (!rankingKey(ctx, settings)) return { ok: false, text: TEXT.noKey };
    try {
      const group = await readGroup(ctx, core, data.guild, settings.group);
      if (!group) return { ok: false, text: TEXT.noGroupSet(core.command("setup")) };
      const link = await linkOf(ctx, data.guild, data.user);
      if (!link) return { ok: false, text: TEXT.hasntLinked(userMention(data.user)) };
      const asked = String(data.rank).trim().toLowerCase();
      const to = group.roles.find(role => role.name.toLowerCase() === asked || String(role.rank) === asked);
      if (!to) return { ok: false, text: TEXT.noSuchRank(escapeMarkdown(String(data.rank)), escapeMarkdown(group.name)) };
      const current = (await ctx.roblox.groups(link.id)).find(entry => entry.group.id === group.id)?.role ?? { id: 0, name: "Guest", rank: 0 };
      const refused = busRankRule({ roblox: link.id, name: link.name, user: data.user, rank: current.rank }, to.rank, group.name);
      if (refused) return { ok: false, text: refused };
      const by = /^\d{17,20}$/.test(data.by) ? userMention(data.by) : escapeMarkdown(data.by || data.from);
      const done = await changeRank(ctx, core, data.guild, settings, {
        roblox: link.id, name: link.name, user: data.user, group: group.id, groupName: escapeMarkdown(group.name), from: { rank: current.rank, name: current.name },
        to: to.rank, by: data.by || data.from, byName: by, byLabel: data.by || data.from, reason: data.reason, kind: "staff",
      });
      if (!done.ok) return done;
      await finishLater(core, data.guild, await checkMember(ctx, core, data.guild, data.user, "ranked"), data.user);
      return { ok: true, from: { rank: done.from.rank, name: done.from.name }, to: { rank: done.to.rank, name: done.to.name } };
    } catch (error) {
      if (isRobloxBusy(error)) return { ok: false, text: TEXT.busy };
      throw error;
    }
  },

  "roblox:sync": async (data, ctx, core) => {
    const checked = await checkMember(ctx, core, data.guild, data.user, "bus");
    await finishLater(core, data.guild, checked, data.user);
    return { text: await staffAnswer(ctx, core, data.guild, data.user, checked) };
  },
};

/** A row as others read it. */
function accountOf(person: Person, group: number): RobloxAccount {
  const main = parseRanks(person)[String(group)];
  return {
    id: person.roblox_id, name: person.roblox_name, displayName: person.display_name, via: person.via,
    inGroup: (main?.[0] ?? 0) >= 1, rank: main?.[0] ?? 0, rankName: main?.[1] ?? "", checkedAt: person.checked_at,
  };
}

/** What other modules read (core.module("roblox")): reads only. */
export function robloxApi(ctx: Ctx, core: RobloxCore): Apis["roblox"] {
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
    async check(guild, user) {
      const settings = await core.settings(guild);
      const now = Date.now();
      const link = await ctx.roblox.linked(user);
      if (!link) return { ok: false, why: "unlinked", text: TEXT.unlinked, staffText: TEXT.staffUnlinked };
      const before = (await getPerson(ctx, guild, user)) ?? blankPerson(user);
      const changed = before.roblox_id !== link.id;
      const person: Person = {
        ...before, status: "linked", roblox_id: link.id, roblox_name: link.name, display_name: link.displayName, via: link.via,
        flag: changed || before.flag === "unlinked" ? null : before.flag, allowed_by: changed ? "" : before.allowed_by,
      };
      let banned = person.flag === "banned";
      try {
        if (changed) {
          const account = await ctx.roblox.user(link.id);
          person.account_at = Date.parse(account?.created ?? "") || 0;
          banned = account?.banned === true;
        }
        person.ranks = JSON.stringify(ranksIn(await ctx.roblox.groups(link.id), settings.group > 0 ? [settings.group] : []));
      } catch (error) {
        if (!isRobloxBusy(error)) throw error;
        return { ok: false, why: "busy", text: TEXT.busy, staffText: TEXT.busy };
      }
      const flag = person.allowed_by ? null : await holdFor(ctx, guild, settings, person, parseRanks(person), banned, now);
      if (!flag || flag === "unlinked") return { ok: true, account: accountOf(person, settings.group) };
      const name = await groupName(ctx, guild, settings.group);
      return {
        ok: false, why: flag, text: heldText(flag, person, settings, name, await core.timezone(guild), now),
        staffText: await staffReason(ctx, guild, flag, person, settings, name, now),
      };
    },

    async discordOf(guild, robloxId) {
      return (await linkedTo(ctx, guild, robloxId))[0]?.user_id ?? null;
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
      const settings = await core.settings(guild);
      return settings.rankFromApplications && rankingKey(ctx, settings) !== null;
    },
  };
}
