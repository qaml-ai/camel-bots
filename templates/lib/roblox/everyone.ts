// /… update [member] (staff), Update everyone, and the hourly trickle. Every check of someone who isn't the event's
// person goes through the queue (lane `other`, 60 a minute), since camel's link read costs a Discord call for them.
// Update everyone checks every member linked here and, with the Server Members intent, looks at every other member
// for anyone linked for another camel bot (listMembers, 1,000 a page from the `everyone` timer). Raid mode holds the
// bulk checks until it ends, so moderation's actions get the role budget first.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { card, escapeMarkdown, idParts, isBusy, privately, userMention, type Job, type Sweep, type Timer } from "../core/index.ts";
import { NAME_REFRESH, SWEEP_PER_HOUR, TEXT } from "./config.ts";
import type { RobloxCore } from "./settings.ts";
import { countLinked, getServer, knownUsers, linkedUsers, updateServer } from "./store.ts";
import { isRobloxBusy, logLine, markCounter, staffPress } from "./reads.ts";
import { staffReason } from "./requirements.ts";
import { checkMember, type Checked } from "./sync.ts";
import { changesText, show } from "./views.ts";
import { groupName } from "./reads.ts";

export const ALL = "roblox:all";
/** Update everyone's progress, kept on the server's row while it runs. `scan`: the member id the next page starts after; null when done. */
interface Progress { by: string; at: number; total: number; done: number; changed: number; left: number; unlinked: number; scan: string | null }
/** A queued check: `bulk` (Update everyone, the trickle) waits during raid mode; `all` counts toward Update everyone. */
type CheckJob = { user: string; all?: true; bulk?: true };

export const progressOf = (text: string): Progress | null => {
  try { return text ? JSON.parse(text) as Progress : null; } catch { return null; }
};

export async function updateCommand(event: CommandEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  if (!(await core.isStaff(guild, event.user.id))) return void await ctx.reply(privately(TEXT.onlyStaffUpdate));
  const member = typeof event.options.member === "string" ? event.options.member : null;
  if (!member) return void await ctx.reply(await everyoneCard(ctx, core, guild, event.user.id));
  // A staff action on another member follows role order, as moderation's do (your own is always yours).
  if (member !== event.user.id) {
    const refused = await core.mayActOn(guild, event.user.id, member, "update");
    if (refused) return void await ctx.reply(privately(refused));
  }
  const checked = await checkMember(ctx, core, guild, member, "staff");
  await ctx.reply(privately(await staffAnswer(ctx, core, guild, member, checked)));
}

/** What a staff check found, in a sentence (also roblox:sync's answer). */
export async function staffAnswer(ctx: Ctx, core: RobloxCore, guild: string, user: string, checked: Checked): Promise<string> {
  const who = userMention(user);
  if (checked.kind === "busy") return TEXT.busy;
  if (checked.kind === "none" || checked.kind === "left" || (checked.kind === "unlinked" && !checked.taken.length)) return TEXT.hasntLinked(who);
  if (checked.kind === "gated") return TEXT.updatedGated(who);
  if (checked.kind === "held" && checked.person?.flag) {
    const settings = await core.settings(guild);
    return TEXT.updatedHeld(who, await staffReason(ctx, guild, checked.person.flag, checked.person, settings, escapeMarkdown(await groupName(ctx, guild, settings.group)), Date.now()));
  }
  const changes = [changesText(checked, true), checked.nick ? TEXT.theirNick(checked.nick) : ""].filter(Boolean).join(" ");
  return changes ? TEXT.updated(who, changes) : TEXT.nothingFor(who);
}

/** The confirm card: how many, and about how long; or how far a running one is. */
export async function everyoneCard(ctx: Ctx, core: RobloxCore, guild: string, caller: string): Promise<LayoutMessage | ReturnType<typeof privately>> {
  const running = progressOf((await getServer(ctx, guild)).everyone);
  if (running) return privately(TEXT.everyoneRunning(running.done, running.total));
  const linked = await countLinked(ctx, guild);
  const lines = [TEXT.everyoneKnown(linked, Math.max(1, Math.ceil(linked / 60)))];
  if (await hasMembersIntent(ctx, guild)) {
    const others = Math.max(0, (await ctx.discord.getServer(guild)).members - linked);
    if (others) lines.push(TEXT.everyoneOthers(others, Math.max(1, Math.ceil(others / 60))));
  }
  lines.push(TEXT.everyoneFix);
  if (await core.raid.get(guild)) lines.push(TEXT.everyoneRaid);
  return card({
    title: TEXT.everyoneTitle, text: lines, ephemeral: true,
    rows: [{ type: "row", components: [
      { type: "button", customId: `${ALL}:${caller}`, label: TEXT.everyoneButton, style: "primary" },
      { type: "button", customId: `${ALL}:${caller}:no`, label: TEXT.cancel, style: "secondary" },
    ] }],
  });
}

/** Whether listMembers works here (the Server Members intent): without it, Update everyone checks known members only. */
async function hasMembersIntent(ctx: Ctx, guild: string): Promise<boolean> {
  try { await ctx.discord.listMembers(guild, { limit: 1 }); return true; } catch (error) { if (isBusy(error)) throw error; return false; }
}

/** Update everyone pressed (staff): every linked member queued, and the scan of the rest started. */
export async function everyoneClick(event: InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  const [, caller = "", no] = idParts(event.customId);
  if (caller !== event.user.id) return void await ctx.reply(privately(TEXT.notYours));
  if (!(await staffPress(event, core))) return void await ctx.reply(privately(TEXT.staffOnly));
  const done = (text: string) => show(event, ctx, card({ text, ephemeral: true }));
  if (no) return void await done(TEXT.everyoneCancelled);
  const started = await startEveryone(ctx, core, guild, caller);
  await done(started.ok ? TEXT.everyoneStarted : TEXT.everyoneRunning(started.done, started.total));
}

export async function startEveryone(ctx: Ctx, core: RobloxCore, guild: string, caller: string): Promise<{ ok: true; total: number } | { ok: false; done: number; total: number }> {
  const running = progressOf((await getServer(ctx, guild)).everyone);
  if (running) return { ok: false, done: running.done, total: running.total };
  // Every member is checked again, so a stored "role refused" is cleared: a role still above the bot sets it again.
  await core.problem(guild, "roblox-roles", null);
  const users = await linkedUsers(ctx, guild);
  const scan = (await hasMembersIntent(ctx, guild)) ? "0" : null;
  await updateServer(ctx, guild, { everyone: JSON.stringify({ by: caller, at: Date.now(), total: users.length, done: 0, changed: 0, left: 0, unlinked: 0, scan } satisfies Progress) });
  await core.queue.add(guild, "check", users.map((user): CheckJob => ({ user, all: true, bulk: true })), "other");
  if (scan !== null) await core.timers.set({ guild, kind: "everyone", key: "scan", when: 1_000 });
  else if (!users.length) await finishIfDone(ctx, core, guild);
  return { ok: true, total: users.length };
}

/** The `everyone` timer: one page of members; those this server has no row for are queued too. */
export async function scanTimer(timer: Timer, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = timer.guild;
  const progress = progressOf((await getServer(ctx, guild)).everyone);
  if (!progress || progress.scan === null) return;
  const page = await ctx.discord.listMembers(guild, { limit: 1000, ...(progress.scan !== "0" ? { after: progress.scan } : {}) });
  const known = new Set(await knownUsers(ctx, guild, page.map(member => member.id)));
  const fresh = page.filter(member => !member.bot && !known.has(member.id)).map(member => member.id);
  await core.queue.add(guild, "check", fresh.map((user): CheckJob => ({ user, all: true, bulk: true })), "other");
  const next = page.length === 1000 ? page[page.length - 1]!.id : null;
  await saveProgress(ctx, guild, { ...progress, total: progress.total + fresh.length, scan: next });
  if (next) await core.timers.set({ guild, kind: "everyone", key: "scan", when: 1_000 });
  else await finishIfDone(ctx, core, guild);
}

/** A queued check. Bulk ones wait out raid mode; a busy Roblox or Discord makes the queue try again a minute later. */
export async function checkJob(job: Job, ctx: Ctx, core: RobloxCore): Promise<void> {
  const data = job.data as CheckJob;
  if (data.bulk && (await core.raid.get(job.guild))) throw new Error("slow down: raid mode is on, so bulk Roblox checks wait until it ends");
  const checked = await checkMember(ctx, core, job.guild, data.user, data.bulk ? "trickle" : "queued");
  if (checked.kind === "busy" || checked.slowed) throw new Error("slow down: Roblox or Discord asked to wait");
  if (!data.all) return;
  const progress = progressOf((await getServer(ctx, job.guild)).everyone);
  if (!progress) return;
  const changed = checked.given.length + checked.taken.length > 0 ? 1 : 0;
  await saveProgress(ctx, job.guild, {
    ...progress, done: progress.done + 1, changed: progress.changed + changed, left: progress.left + (checked.leftGroup ? 1 : 0),
    unlinked: progress.unlinked + (checked.kind === "unlinked" ? 1 : 0),
  });
  await finishIfDone(ctx, core, job.guild);
}

async function saveProgress(ctx: Ctx, guild: string, progress: Progress): Promise<void> {
  await updateServer(ctx, guild, { everyone: JSON.stringify(progress) });
}

/**
 * Every check done and the scan finished (or a day passed: a check that kept failing was dropped): the summary in the
 * log channel, and on the Roblox page of /settings.
 */
export async function finishIfDone(ctx: Ctx, core: RobloxCore, guild: string): Promise<void> {
  const progress = progressOf((await getServer(ctx, guild)).everyone);
  const over = progress && progress.scan === null && progress.done >= progress.total;
  if (!progress || (!over && Date.now() - progress.at < 86_400_000)) return;
  const text = TEXT.everyoneDone(progress.done, progress.changed, progress.left, progress.unlinked);
  await updateServer(ctx, guild, { everyone: "", everyone_last: text });
  await markCounter(ctx, guild, "everyone_done_at");
  await logLine(core, guild, (await core.settings(guild)).logChannel, text);
}

/**
 * The hourly trickle: in each server set up (not in raid mode, nothing still queued), the members whose check is
 * oldest, SWEEP_PER_HOUR of them; and Roblox names past NAME_REFRESH, 100 a read. It stops for the hour when Roblox is busy.
 */
export async function trickle(sweep: Sweep, ctx: Ctx, core: RobloxCore, guilds: readonly string[]): Promise<void> {
  for (const guild of guilds) {
    // The sweep's own budget, not just the event's time: many servers' rows would run past one event's calls.
    if (core.timeLeft() < 5_000 || core.callsLeft() < 100) return;
    const settings = await core.settings(guild);
    if (!settings.ready || (await core.raid.get(guild)) || (await core.queue.pending(guild, "check")) > 0) continue;
    // A server the bot was removed from keeps its row, but nothing is checked there: Discord refuses every read.
    try {
      await ctx.discord.getServer(guild);
    } catch (error) {
      if (isBusy(error)) throw error;
      continue;
    }
    const due = await ctx.sql.query<{ user_id: string }>(
      `update roblox_people set checked_at = ? where guild_id = ? and user_id in
         (select user_id from roblox_people where guild_id = ? and status = 'linked' and checked_at <= ? order by checked_at limit ?)
       returning user_id`, sweep.at, guild, guild, sweep.at - settings.checkEvery, SWEEP_PER_HOUR);
    await core.queue.add(guild, "check", due.map((row): CheckJob => ({ user: row.user_id, bulk: true })), "other");
    if (!(await refreshNames(ctx, guild, sweep.at))) return;
  }
}

/** Roblox usernames and display names past NAME_REFRESH, 100 at once: false when Roblox was busy (the sweep stops). */
async function refreshNames(ctx: Ctx, guild: string, now: number): Promise<boolean> {
  const rows = await ctx.sql.query<{ roblox_id: number }>(
    "select distinct roblox_id from roblox_people where guild_id = ? and status = 'linked' and roblox_id > 0 and named_at <= ? limit 100", guild, now - NAME_REFRESH);
  if (!rows.length) return true;
  try {
    const users = await ctx.roblox.users(rows.map(row => row.roblox_id));
    // Accounts Roblox no longer has keep their names, and aren't asked about again for a week.
    for (const { roblox_id } of rows) {
      const user = users.find(found => found.id === roblox_id);
      if (user) await ctx.sql.exec("update roblox_people set roblox_name = ?, display_name = ?, named_at = ? where guild_id = ? and roblox_id = ?", user.name, user.displayName, now, guild, roblox_id);
      else await ctx.sql.exec("update roblox_people set named_at = ? where guild_id = ? and roblox_id = ?", now, guild, roblox_id);
    }
    return true;
  } catch (error) {
    if (isRobloxBusy(error)) return false;
    throw error;
  }
}
