// Raid mode, on core's shared state (core.raid): one per server, seen by every module. Verification starts it from a
// burst of accounts pressing Verify (always seen) or joining (with the Server Members intent), posts the alert when it
// started it, makes its checks stricter while it is on (check.ts), gathers its log lines into one a minute, and ends it
// from the alert's button or /verify raid. Another module's start (moderation's) gets a log line here, not an alert.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { COLORS, card, parseDuration, privately, timestamp, userMention, type Raid, type Timer } from "../core/index.ts";
import { JOIN_WINDOW_MS, RAID_ANY_AGE, RAID_WINDOW_MS, TEXT } from "./config.ts";
import type { Flow } from "./check.ts";
import { log } from "./gate.ts";
import type { VerificationCore, VerificationSettings } from "./settings.ts";
import { countEvents, eventCounts, getServer, pending, saveServer } from "./store.ts";
import { buttons } from "./views.ts";
import { denyAllAsk, staffOnly } from "./review.ts";

const MINUTE = 60_000;

/**
 * After a press starts a check: "Raid mode at" new accounts (under 30 days) in 2 minutes, or three times as many of any
 * age, start it, or keep it on while bursts go on (each moves the end). Twice the line starts it even within the hour
 * after staff ended one (core's hold). Raid mode as it is now, when on.
 */
export async function countStart(flow: Flow): Promise<Raid | null> {
  const { ctx, core, guild, settings } = flow;
  const line = settings.raidAt;
  if (!line) return null;
  const { people, young } = await countEvents(ctx, guild, "start", Date.now() - RAID_WINDOW_MS);
  if (young < line && people < line * RAID_ANY_AGE) return null;
  const reason = young >= line ? TEXT.raidFromPresses(young) : TEXT.raidFromAnyAge(people);
  await startRaid(ctx, core, guild, settings, reason, young >= 2 * line || people >= 2 * line * RAID_ANY_AGE);
  return core.raid.get(guild);
}

/** After a join (with the intent): "Raid mode at" joins in a minute. */
export async function countJoin(ctx: Ctx, core: VerificationCore, guild: string, settings: VerificationSettings): Promise<void> {
  const line = settings.raidAt;
  const { people } = line ? await countEvents(ctx, guild, "join", Date.now() - JOIN_WINDOW_MS) : { people: 0 };
  if (line && people >= line) await startRaid(ctx, core, guild, settings, TEXT.raidFromJoins(people), people >= 2 * line);
}

/** Start it (or keep it on), and post the alert when this started it: staff channel, else log channel, else /settings. */
async function startRaid(ctx: Ctx, core: VerificationCore, guild: string, settings: VerificationSettings, reason: string, force: boolean, ms = settings.raidLasts): Promise<void> {
  if ((await core.raid.start(guild, { by: "verification", reason, ms, force })) !== "started") return;
  const channel = settings.staffChannel ?? settings.logChannel;
  if (!channel) return core.problem(guild, "raid", TEXT.raidNowhere);
  const posted = await core.post({ guild, channel, purpose: "raid" }, await alertCard(ctx, guild, settings, (await core.raid.get(guild))!));
  if (posted.ok) await saveServer(ctx, guild, { alert_channel: channel, alert_message: posted.id });
}

async function alertCard(ctx: Ctx, guild: string, settings: VerificationSettings, raid: Raid): Promise<LayoutMessage> {
  return card({
    color: COLORS.bad,
    text: [
      `### ${TEXT.raidTitle}`, `${raid.reason} ${TEXT.raidWaiting((await pending(ctx, guild)).total)}`, TEXT.raidChanges[settings.raidMode],
      TEXT.raidEnds(timestamp(raid.until)), TEXT.raidFalseAlarm, TEXT.raidInvites,
    ],
    rows: [buttons(
      { type: "button", customId: "verification:raid:end", label: TEXT.endRaid, style: "danger" },
      { type: "button", customId: "verification:raid:keep", label: TEXT.keepRaid, style: "secondary" },
      { type: "button", customId: "verification:raid:deny", label: TEXT.denyWaiting, style: "secondary" },
    )],
  });
}

/** `raid:started` (any module's): the minute's log line starts; another module's start gets a line here. */
export async function raidStarted(data: { guild: string; since: number; by: string }, ctx: Ctx, core: VerificationCore): Promise<void> {
  await core.timers.set({ guild: data.guild, kind: "raidlog", key: data.guild, when: MINUTE, data: { since: data.since } });
  if (data.by === "verification") return;
  const who = /^\d+$/.test(data.by) ? userMention(data.by) : data.by.charAt(0).toUpperCase() + data.by.slice(1);
  await log(core, data.guild, await core.settings(data.guild), TEXT.log.raidOther(who), false);
}

/** `raid:ended`: the alert says so (without its buttons), with a line where it was; else a log line. */
export async function raidEnded(data: { guild: string; quiet: boolean }, ctx: Ctx, core: VerificationCore): Promise<void> {
  const { guild } = data;
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  await core.timers.cancel({ guild, kind: "raidlog", key: guild });
  const text = data.quiet ? TEXT.raidOffQuiet(Math.round(settings.raidLasts / MINUTE)) : TEXT.raidOff((await pending(ctx, guild)).total);
  if (!server?.alert_message || !server.alert_channel) return log(core, guild, settings, text, false);
  await saveServer(ctx, guild, { alert_channel: null, alert_message: null });
  await ctx.discord.edit(server.alert_message, card({ color: COLORS.muted, text }), server.alert_channel).catch(error => core.log("raid alert not changed:", String(error)));
  await core.post({ guild, channel: server.alert_channel, purpose: "raid" }, text);
}

/** Each minute while it is on: one log line for the minute, and the alert's counts. */
export async function raidTick(timer: Timer, ctx: Ctx, core: VerificationCore): Promise<void> {
  const { guild } = timer;
  const raid = await core.raid.get(guild);
  if (!raid) return;
  await core.timers.set({ guild, kind: "raidlog", key: guild, when: MINUTE, data: { since: Date.now() } });
  const settings = await core.settings(guild);
  const counts = await eventCounts(ctx, guild, (timer.data as { since?: number } | null)?.since ?? Date.now() - MINUTE);
  if (counts.start || counts.pass || counts.staff || counts.miss) await log(core, guild, settings, TEXT.log.raidMinute(counts.start, counts.pass, counts.staff, counts.miss), false);
  const server = await getServer(ctx, guild);
  if (!server?.alert_message || !server.alert_channel) return;
  await ctx.discord.edit(server.alert_message, await alertCard(ctx, guild, settings, raid), server.alert_channel).catch(error => core.log("raid alert not changed:", String(error)));
}

/** `/verify raid state [for]`: on (for that long, or Raid mode lasts) or off. */
export async function raidCommand(event: CommandEvent, ctx: Ctx, core: VerificationCore): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  if (event.options.state === "off") {
    await core.raid.end(guild, event.user.id);
    await ctx.reply(privately(TEXT.raidIsOff));
    return;
  }
  const ms = typeof event.options.for === "string" ? parseDuration(event.options.for) : settings.raidLasts;
  if (ms === null || ms < 5 * MINUTE || ms > 24 * 60 * MINUTE) {
    await ctx.reply(privately(TEXT.raidBadLength));
    return;
  }
  await startRaid(ctx, core, guild, settings, TEXT.raidByStaff(event.user.name), true, ms);
  const raid = await core.raid.get(guild);
  await ctx.reply(privately(raid ? TEXT.raidOnUntil(timestamp(raid.until)) : TEXT.raidIsOff));
}

/** The alert's buttons (staff only): end it (raidEnded changes the alert), keep it on for 2 hours, deny everyone waiting. */
export async function raidClick(event: InteractionEvent, ctx: Ctx, core: VerificationCore, action: string): Promise<void> {
  const guild = event.guild!;
  if (!(await staffOnly(event, ctx, core))) return;
  if (action === "deny") {
    await ctx.reply(await denyAllAsk(ctx, guild));
    return;
  }
  const raid = await core.raid.get(guild);
  const onAlert = !!event.message && event.message.id === (await getServer(ctx, guild))?.alert_message;
  if (raid && action === "end") await core.raid.end(guild, event.user.id);
  if (raid && action === "keep") await core.raid.start(guild, { by: "verification", reason: raid.reason, ms: 120 * MINUTE, force: true });
  const now = await core.raid.get(guild);
  if (onAlert && now && event.message) await ctx.discord.edit(event.message.id, await alertCard(ctx, guild, await core.settings(guild), now));
  else if (!onAlert || !raid) await ctx.reply(privately(now ? TEXT.raidOnUntil(timestamp(now.until)) : TEXT.raidIsOff));
}
