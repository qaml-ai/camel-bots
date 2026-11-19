// Changing a group rank: the one place the bot calls ctx.roblox.setRank (staff's rank card, an accepted application,
// and `custom`'s roblox:set-rank all come here). Each change is a roblox_ranks row, a rank log line and
// roblox:rank-changed on the bus. The bot then trusts what setRank answered, not a new read: Roblox's public read lags
// behind a change, so for READBACK_HOLD a check that still reads the old rank keeps the new one (sync.ts).
import type { Ctx, RobloxRole } from "camel-bots";
import { errorText, escapeMarkdown, userMention } from "../core/index.ts";
import { emitRoblox } from "./api.ts";
import { TEXT } from "./config.ts";
import type { RobloxCore, Values } from "./settings.ts";
import { addRankRow, getPerson, savePerson } from "./store.ts";
import { isRobloxBusy, logLine, markCounter, noteKey, rankingBlocked, rankingKey } from "./reads.ts";

export interface RankChangeAsk {
  /** Whose rank: their Roblox id and name, and their Discord id when they're a member here. */
  roblox: number; name: string; user: string | null;
  group: number; groupName: string;
  /** Their rank now, as the asker read it (a preview's setRank doesn't say). */
  from: { rank: number; name: string };
  to: number;
  /** A staff member's id, `applications:<n>`, or a module's id; `byName` as the log shows it (a mention), `byLabel` as Roblox keeps it. */
  by: string; byName: string; byLabel: string; reason: string;
  /** How the rank log tells it. */
  kind: "staff" | "application";
  application?: number;
}
export type RankChangeResult = { ok: true; from: RobloxRole; to: RobloxRole; changed: boolean }
  | { ok: false; text: string; code: "noKey" | "keyRefused" | "paused" | "theyNotIn" | "noRank" | "busy" | "refused" | "othersServer" | "notHere" };

/** Set a rank, record it and say so. Refusals come back as the sentence to show (5.6); a bug in the bot throws. */
export async function changeRank(ctx: Ctx, core: RobloxCore, guild: string, settings: Values, ask: RankChangeAsk): Promise<RankChangeResult> {
  // Only from this server's own event, and only where the owner's key may rank (rankingBlocked): before the key is read.
  const blocked = rankingBlocked(ctx, core, guild);
  if (blocked) return { ok: false, code: blocked, text: blocked === "othersServer" ? TEXT.othersServerRank : TEXT.rankNotHere };
  const secret = rankingKey(ctx, settings);
  if (!secret) {
    await noteKey(ctx, guild, settings);
    return { ok: false, code: "noKey", text: TEXT.noKey };
  }
  let from: RobloxRole, to: RobloxRole, changed: boolean;
  try {
    const reason = `${ask.byLabel}: ${ask.reason || "no reason given"}`.slice(0, 400);
    ({ from, to, changed } = await ctx.roblox.setRank(ask.group, ask.roblox, ask.to, { reason, guild, secret }));
  } catch (error) {
    const said = errorText(error);
    if (/refused the API key/i.test(said)) {
      await core.problem(guild, "roblox-key", TEXT.problemKey);
      await markCounter(ctx, guild, `key_refused:${secret}`);
    }
    if (/stopped this bot's/i.test(said)) await markCounter(ctx, guild, "key_paused");
    return refusalText(said, ask);
  }
  // The key worked (whether the rank moved or not): a refusal recorded before is over.
  await ctx.sql.exec("delete from roblox_counters where guild_id = ? and name = ?", guild, `key_refused:${secret}`);
  if (from.rank < 0) from = { id: 0, name: ask.from.name, rank: ask.from.rank };
  if (!changed) return { ok: true, from, to, changed };
  await core.problem(guild, "roblox-key", null);
  await addRankRow(ctx, guild, { roblox_id: ask.roblox, user_id: ask.user ?? "", group_id: ask.group, from_rank: from.rank, from_name: from.name, to_rank: to.rank, to_name: to.name, by: ask.by, reason: ask.reason });
  if (ask.user) await holdRank(ctx, guild, ask.user, ask.group, to);
  await emitRoblox(core, "roblox:rank-changed", {
    guild, user: ask.user, account: { id: ask.roblox, name: ask.name }, group: { id: ask.group, name: ask.groupName },
    from: { rank: from.rank, name: from.name }, to: { rank: to.rank, name: to.name }, by: ask.by, reason: ask.reason,
  });
  const name = escapeMarkdown(ask.name), member = ask.user ? userMention(ask.user) : "";
  const line = ask.kind === "application"
    ? TEXT.logAppRanked(member || name, ask.application ?? 0, to.name, ask.groupName)
    : TEXT.logRanked(to.rank > from.rank, name, member, from.name, to.name, ask.groupName, ask.byName, ask.reason);
  await logLine(core, guild, settings.rankLog, line, "ranks");
  return { ok: true, from, to, changed };
}

/** The rank an accepted application's role stands for, set now (never lowered: the caller checks). */
export function applicationRank(ctx: Ctx, core: RobloxCore, guild: string, settings: Values, who: Pick<RankChangeAsk, "roblox" | "name" | "user">, group: number, groupName: string, from: RankChangeAsk["from"], to: number, application: number): Promise<RankChangeResult> {
  return changeRank(ctx, core, guild, settings, {
    ...who, group, groupName, from, to, by: `applications:${application}`, byName: `application #${application}`, byLabel: `Application #${application}`, reason: "", kind: "application", application,
  });
}

/** What the bot set, kept for the read-back hold: the next checks keep it while Roblox's read catches up. */
async function holdRank(ctx: Ctx, guild: string, user: string, group: number, to: RobloxRole): Promise<void> {
  const person = await getPerson(ctx, guild, user);
  if (person) await savePerson(ctx, guild, { ...person, ranked_group: group, ranked_to: to.rank, ranked_name: to.name, ranked_at: Date.now() });
}

/** What Roblox or camel said about a rank change, in plain words. */
function refusalText(said: string, ask: RankChangeAsk): Extract<RankChangeResult, { ok: false }> {
  if (/refused the API key/i.test(said)) return { ok: false, code: "keyRefused", text: TEXT.keyRefused };
  if (/stopped this bot's/i.test(said)) return { ok: false, code: "paused", text: TEXT.rankPaused };
  if (/isn't in group/i.test(said)) return { ok: false, code: "theyNotIn", text: TEXT.targetNotInGroup(escapeMarkdown(ask.name), ask.groupName) };
  if (/needs the group's Open Cloud API key|needs the bot's secrets/i.test(said)) return { ok: false, code: "noKey", text: TEXT.noKey };
  if (/has no role/i.test(said)) return { ok: false, code: "noRank", text: TEXT.noSuchRank(String(ask.to), ask.groupName) };
  if (isRobloxBusy(said)) return { ok: false, code: "busy", text: TEXT.busy };
  // A 403 or 400 from Open Cloud, the guest or owner rank: Roblox refused it.
  return { ok: false, code: "refused", text: TEXT.rankRefused(ask.groupName) };
}
