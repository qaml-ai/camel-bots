// Doing things to members and their messages. This is the only file that deletes others' messages, kicks or bans, so
// the counts kept against camel's breaker (500 deletes or 20 kicks and bans in 10 minutes per bot) live here: past
// BREAKER's margins the bot holds back before camel would stop it. Code of this bot's own that deletes others'
// messages (a custom purge) should go through deleteMessages here, or these counts miss it. Discord's and camel's
// refusals come back as plain words for staff (refusalOf), never as a throw: on Camel's app, camel's limit on kicks
// and bans (an hour's and a day's, core's kickBanLimit) is one of them.
import type { Ctx } from "camel-bots";
import { errorText, fitText, isBusy, kickBanLimit } from "../core/index.ts";
import { BREAKER, CAMEL } from "./config.ts";
import { LIMITS_TEXT, REPLY } from "./copy.ts";
import { addToWindow, windowCount, type Server } from "./server.ts";
import { markRemoved } from "./store.ts";

/**
 * A Discord read whose failure means "no" (null), unless Discord or camel said wait: then it throws, and the event stops
 * and is tried again later. A member who can't be read for a moment is never taken for "not staff".
 */
export const orNull = <T>(read: Promise<T>): Promise<T | null> => read.catch(error => { if (isBusy(error)) throw error; return null; });

/**
 * Why something wasn't done: Discord's permission or role order, camel's rate or breaker, Camel's app's kicks and bans
 * used for now (`camelApp`, in core's words), or the bot held back.
 */
export type Refusal = { why: "permission" | "role" | "rate" | "breaker" | "camelApp" | "held" | "busy" | "gone" | "other"; text: string; until?: number };

export const deletesNow = (server: Server) => windowCount(server, "deletes", CAMEL.windowMs);
export const removalsNow = (server: Server) => windowCount(server, "removals", CAMEL.windowMs);

/** The audit log's reason: why, which moderator asked, and the case ("spam bot (by Ann) [case 113]"). */
export function auditReason(reason: string, by: string | null, caseId?: number): string {
  return fitText(`${reason}${by ? ` (by ${by})` : ""}${caseId ? ` [case ${caseId}]` : ""}`, 400);
}

const ACTIONS: Readonly<Record<string, { verb: string; permission: string }>> = {
  timeout: { verb: "time out", permission: "Timeout Members" }, kick: { verb: "kick", permission: "Kick Members" },
  ban: { verb: "ban", permission: "Ban Members" }, unban: { verb: "unban", permission: "Ban Members" }, delete: { verb: "delete messages of", permission: "Manage Messages" },
};

/** What a refusal means, in words for staff: the bot's role, a permission, camel's caps (and where to raise them). */
export function refusalOf(error: unknown, action: string, who: string): Refusal {
  const said = errorText(error);
  const { verb, permission } = ACTIONS[action] ?? ACTIONS.delete!;
  const used = kickBanLimit(error);
  if (used) return { why: "camelApp", text: used };
  if (/camel bots stopped this bot/i.test(said)) {
    const until = Date.parse(/until ([0-9T:.\-]+Z)/.exec(said)?.[1] ?? "");
    const what = /more than (\d+ [a-z ]+?) in 10 minutes/.exec(said)?.[1] ?? "its limit";
    return { why: "breaker", until: Number.isFinite(until) ? until : undefined, text: `${LIMITS_TEXT.breaker(Number.isFinite(until) ? until : null, what)} ${LIMITS_TEXT.where}` };
  }
  if (/slow down/i.test(said)) return { why: "rate", text: `${LIMITS_TEXT.rate} ${LIMITS_TEXT.where}` };
  if (/try it again later|rate.?limit/i.test(said)) return { why: "busy", text: LIMITS_TEXT.rate };
  if (/hierarchy|role (is )?(not )?(high|above|below)|higher/i.test(said)) return { why: "role", text: REPLY.botRefused(verb, who, permission) };
  if (/won't let the bot|lacks the .{1,60} permission|Missing Permissions|\(50013\)/i.test(said)) {
    return action === "delete" ? { why: "permission", text: said } : { why: "role", text: REPLY.botRefused(verb, who, permission) };
  }
  if (action === "delete" && /Unknown Message|\(10008\)/i.test(said)) return { why: "gone", text: "" };
  if (/isn't a member|Unknown Member|\(10007\)/i.test(said)) return { why: "gone", text: REPLY.notIn(who) };
  if (/isn't banned|Unknown Ban|\(10026\)/i.test(said)) return { why: "gone", text: REPLY.notBanned(who) };
  return { why: "other", text: `Discord refused to ${verb} ${who}. ${fitText(said, 200)}` };
}

const BULK_AGE_MS = 14 * 86_400_000 - 60_000;
const messageAge = (id: string) => { try { return Date.now() - (Number(BigInt(id) >> 22n) + 1_420_070_400_000); } catch { return Infinity; } };

/** What deleteMessages did: how many went, which (`done`), and the refusal per channel for those that didn't (`refusals`; `refusal` is the last of them). */
export interface Deleted { deleted: number; done: ReadonlySet<string>; refusals: ReadonlyMap<string, Refusal>; refusal: Refusal | null }

/**
 * Delete messages, bundled per channel (one deleteMessages for two or more under 14 days old), counted against the
 * breaker first. `kind`: a scam's are deleted up to the last margin; a raid's stop at the raid margin (left to Ban).
 * Only the messages that went are marked removed. One already deleted (Discord's Unknown Message) counts as gone.
 */
export async function deleteMessages(ctx: Ctx, server: Server, byChannel: ReadonlyMap<string, readonly string[]>, reason: string, kind: "normal" | "scam" | "raid" = "normal"): Promise<Deleted> {
  const done = new Set<string>();
  const refusals = new Map<string, Refusal>();
  for (const [channel, ids] of byChannel) {
    const count = deletesNow(server);
    const room = kind === "raid" ? BREAKER.raidDeletes - count : kind === "scam" ? BREAKER.stopDeletes - count : BREAKER.holdDeletes - count;
    const take = ids.slice(0, Math.max(0, room));
    if (take.length < ids.length) refusals.set(channel, { why: "held", text: "" });
    if (!take.length) continue;
    const fresh = take.filter(id => messageAge(id) < BULK_AGE_MS);
    const batches = fresh.length >= 2 ? chunks(fresh, 100) : [];
    const singles = take.filter(id => !batches.flat().includes(id));
    await addToWindow(ctx, server, "deletes", take.length, CAMEL.windowMs);
    const gone: string[] = [];
    try {
      for (const batch of batches) {
        await ctx.discord.deleteMessages(batch, channel, { reason: fitText(reason, 400) });
        gone.push(...batch);
      }
      for (const id of singles) {
        try { await ctx.discord.deleteMessage(id, channel, { reason: fitText(reason, 400) }); } catch (error) { if (refusalOf(error, "delete", "").why !== "gone") throw error; }
        gone.push(id);
      }
    } catch (error) {
      const refusal = refusalOf(error, "delete", "");
      if (refusal.why === "permission") refusal.text = channel;
      refusals.set(channel, refusal);
    }
    for (const id of gone) done.add(id);
    if (gone.length) await markRemoved(ctx, server.guild, gone);
  }
  return { deleted: done.size, done, refusals, refusal: [...refusals.values()].at(-1) ?? null };
}

const chunks = <T>(items: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/** Messages by channel, for deleteMessages. */
export function byChannel(messages: ReadonlyArray<{ channel_id: string; message_id: string }>): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const message of messages) map.set(message.channel_id, [...(map.get(message.channel_id) ?? []), message.message_id]);
  return map;
}

/** Time someone out (`ms` 0 lifts it): null when done, else why not. */
export async function timeoutMember(ctx: Ctx, guild: string, user: { id: string; name: string }, ms: number, reason: string): Promise<Refusal | null> {
  try {
    await ctx.discord.timeout(guild, user.id, ms > 0 ? Math.max(1, Math.round(ms / 1000)) : null, { reason: fitText(reason, 400) });
    return null;
  } catch (error) {
    return refusalOf(error, "timeout", user.name);
  }
}

/**
 * Kick or ban (or unban), counted against the breaker first: refused past `limit` kicks and bans in 10 minutes (the
 * queue's pace, or a button's margin). One camel refused for Camel's app's limit isn't counted: camel never asked
 * Discord, and its breaker doesn't count it. Unbans have no limit.
 */
export async function removeMember(ctx: Ctx, server: Server, action: "kick" | "ban" | "unban", user: { id: string; name: string }, reason: string, options: { deleteSeconds?: number; limit?: number } = {}): Promise<Refusal | null> {
  const at = Date.now();
  if (action !== "unban") {
    if (removalsNow(server) >= (options.limit ?? BREAKER.buttonRemovals)) return { why: "held", text: REPLY.removalLimit };
    await addToWindow(ctx, server, "removals", 1, CAMEL.windowMs, at);
  }
  const options2 = { reason: fitText(reason, 400) };
  try {
    if (action === "kick") await ctx.discord.kick(server.guild, user.id, options2);
    else if (action === "ban") await ctx.discord.ban(server.guild, user.id, { ...options2, deleteMessageSeconds: options.deleteSeconds ?? 0 });
    else await ctx.discord.unban(server.guild, user.id, options2);
    return null;
  } catch (error) {
    const refusal = refusalOf(error, action, user.name);
    if (refusal.why === "camelApp" && action !== "unban") await addToWindow(ctx, server, "removals", -1, CAMEL.windowMs, at);
    return refusal;
  }
}

/** DM someone, never throwing: whether it went (their DMs may be closed, or the bot's 10 a minute used). */
export async function tell(ctx: Ctx, user: string, message: Parameters<Ctx["discord"]["dm"]>[1], waits = false): Promise<boolean> {
  try {
    await ctx.discord.dm(user, message);
    return true;
  } catch (error) {
    // `waits`: a queued job lets a "slow down" through, so the queue tries it again (a busy DM is not a closed one).
    if (waits && isBusy(error)) throw error;
    console.log(`[moderation] couldn't DM ${user}: ${errorText(error)}`);
    return false;
  }
}
