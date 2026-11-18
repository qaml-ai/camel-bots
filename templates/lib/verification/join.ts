// Joins and leaves, heard only while the app has Discord's Server Members intent (the shared camel app has it only while
// Discord allows). Verification works without them, because people press Verify: joins add the Unverified role (when
// set), raid mode from joins, the safety check's count, and removal for people who never verify (KICKS). The
// Unverified role fails open: a join the bot misses (or the bot being down) leaves that person without it.
import type { Ctx, MemberEvent } from "camel-bots";
import { userMention, type Job, type Timer } from "../core/index.ts";
import { KICK_WINDOW_MS, KICKS, KICKS_PER_WINDOW, RAID_NEW_ACCOUNT_MS, TEXT } from "./config.ts";
import { isVerified } from "./check.ts";
import { changeRoles, log } from "./gate.ts";
import type { VerificationCore } from "./settings.ts";
import { addEvent, countEvents, getMember, saveMember } from "./store.ts";
import { madeAt, span } from "./views.ts";
import { countJoin } from "./raid.ts";
import { leftWhileWaiting } from "./review.ts";
import { kickLimitWords, queueKick } from "./kicks.ts";

/** One insert, one count for raid mode, the Unverified role (now or queued), and a removal timer with KICKS. */
export async function memberEvent(event: MemberEvent, ctx: Ctx, core: VerificationCore): Promise<void> {
  if (event.member.bot) return;
  const { guild, user } = event;
  const settings = await core.settings(guild);
  if (!settings.verifiedRole) return;
  const now = Date.now();
  const row = await getMember(ctx, guild, user.id);
  if (event.action === "leave") {
    if (!row) return;
    await saveMember(ctx, guild, user.id, { left_at: now });
    await leftWhileWaiting(ctx, core, guild, { ...row, left_at: now });
    if (KICKS) await core.timers.cancel({ guild, kind: "remove", key: user.id });
    return;
  }
  const accountAt = madeAt(user.id);
  await addEvent(ctx, guild, "join", user.id, accountAt, now - accountAt < RAID_NEW_ACCOUNT_MS);
  await countJoin(ctx, core, guild, settings);
  if (row) await saveMember(ctx, guild, user.id, { left_at: null, joined_at: event.member.joinedAt ?? now });
  if (settings.unverifiedRole) await changeRoles(ctx, core, guild, user.id, [settings.unverifiedRole], []);
  if (KICKS && settings.removeAfter > 0) await core.timers.set({ guild, kind: "remove", key: user.id, when: settings.removeAfter });
}

/** "Remove people who haven't verified after" came due: someone still in, not verified, not waiting for staff, not staff. */
export async function removeTimer(timer: Timer, ctx: Ctx, core: VerificationCore): Promise<void> {
  const settings = await core.settings(timer.guild);
  if (!KICKS || settings.removeAfter <= 0) return;
  const row = await getMember(ctx, timer.guild, timer.key);
  if (row && (row.status === "verified" || row.status === "approved" || row.status === "pending")) return;
  const member = await core.member(timer.guild, timer.key);
  if (!member || isVerified(member, settings) || (await core.isStaff(timer.guild, timer.key, member.roles))) return;
  await queueKick(ctx, core, timer.guild, timer.key, TEXT.kickNoVerify(span(settings.removeAfter)));
}

/**
 * A queued removal (KICKS), checked again first: someone who verified meanwhile stays, and camel's kick line holds.
 * One that Camel's app's limit stopped stays in the server: the log says so in core's words, and it isn't tried again.
 */
export async function kickJob(job: Job, ctx: Ctx, core: VerificationCore): Promise<void> {
  const { user, reason } = job.data as { user: string; reason: string };
  const settings = await core.settings(job.guild);
  const member = await core.member(job.guild, user);
  if (!KICKS || !member || isVerified(member, settings) || (await core.isStaff(job.guild, user, member.roles))) return;
  // Past camel's line (20 kicks in 10 minutes) it stops the bot's kicks and bans for 30 minutes: this one waits.
  if ((await countEvents(ctx, job.guild, "kick", Date.now() - KICK_WINDOW_MS)).people >= KICKS_PER_WINDOW) return queueKick(ctx, core, job.guild, user, reason);
  try {
    await ctx.discord.kick(job.guild, user, { reason });
  } catch (error) {
    const used = kickLimitWords(error);
    if (!used) throw error;
    return log(core, job.guild, settings, TEXT.log.notRemoved(userMention(user), used), false);
  }
  await addEvent(ctx, job.guild, "kick", user);
  await log(core, job.guild, settings, TEXT.log.removed(userMention(user), `${reason}.`), false);
}
