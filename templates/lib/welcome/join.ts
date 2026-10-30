// Joins and leaves (the `member` handler; Discord sends them only with its Server Members intent, README.md). A join:
// roles (now, delayed, queued, or held in a raid), the welcome (batch.ts) when Welcome them says so, a DM (with
// WELCOME_DM), a join log line. A leave: off their card if they stayed under QUICK_LEAVE_MS, else a goodbye (when on);
// the steady count goes down by one. Also the role delay's timer, the end of a raid, and the DM job.
import type { Ctx, MemberEvent } from "camel-bots";
import { errorText, escapeMarkdown, fillTemplate, formatNumber, isBusy, timestamp, userMention, type Job } from "../core/index.ts";
import { QUICK_LEAVE_MS, RAID_HOLDS_ROLES, REJOIN_MS, WELCOME_DM } from "./config.ts";
import type { WelcomeCore, WelcomeSettings, When } from "./settings.ts";
import { getJoin, getState, markLeft, saveJoin, setRoles, takeHeldRoles, writeState, type Person } from "./store.ts";
import { takeOffCard, welcome, welcomeChannel } from "./batch.ts";
import { giveRoles } from "./roles.ts";
import { howLong, joinedLine, logLine } from "./log.ts";
import { shownName } from "./names.ts";

/** A DM to send, as a queued job's data. */
type DmJob = { user: string; text: string };

/** When to welcome, as it works out here: with verification in the bot, it is what lets people in. */
export function welcomeWhen(when: When, verifies: boolean): "join" | "rules" | "verified" {
  if (verifies) return when === "join" ? "join" : "verified";
  return when === "rules" ? "rules" : "join";
}

export async function memberJoined(event: MemberEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  const guild = event.guild;
  const settings = await core.settings(guild);
  const person: Person = { id: event.user.id, name: event.user.name, avatar: event.user.avatar ?? null };
  if (event.member.bot) return giveRoles(ctx, core, guild, settings, person.id, settings.botRoles, false);
  const now = Date.now();
  const before = await getJoin(ctx, guild, person.id);
  const back = before?.welcomed_at != null && now - before.welcomed_at < REJOIN_MS;
  const state = await getState(ctx, guild);
  // A join proves joins arrive: setup needn't ask Discord.
  if (state.joins !== "yes") await writeState(ctx, guild, state, { joins: "yes" });
  const when = welcomeWhen(settings.when, core.has("verification"));
  await saveJoin(ctx, guild, person, now, back || when !== "join" ? "quiet" : "new");
  await joinRoles(ctx, core, guild, settings, person.id, state.batchDue !== null);
  if (back) {
    const left = before?.left_at ? ` They left ${timestamp(before.left_at)}.` : "";
    await logLine(ctx, core, guild, settings, "back", person.id, `📥 ${userMention(person.id)} came back.${left} No second welcome.`);
    return;
  }
  const number = when === "join" ? await welcome(ctx, core, guild, person, now, { join: before }) : null;
  if (WELCOME_DM && settings.dm) await welcomeDm(ctx, core, guild, settings, person);
  const { kind, line } = joinedLine(person.id, number);
  await logLine(ctx, core, guild, settings, kind, person.id, line);
}

/** Join roles: held in a raid, after the delay, queued while a batch waits, or now. */
async function joinRoles(ctx: Ctx, core: WelcomeCore, guild: string, settings: WelcomeSettings, user: string, busy: boolean): Promise<void> {
  if (!settings.autoRoles.length) return;
  if (RAID_HOLDS_ROLES && (await core.raid.get(guild))) return setRoles(ctx, guild, user, "raid");
  if (!settings.roleDelay) return giveRoles(ctx, core, guild, settings, user, settings.autoRoles, busy);
  await setRoles(ctx, guild, user, "later");
  await core.timers.set({ guild, kind: "role", key: user, when: settings.roleDelay });
}

/** The delay's `role` timer: their join roles, if still owed (here, not given). Safe to run twice. */
export async function delayedRoles(ctx: Ctx, core: WelcomeCore, guild: string, user: string): Promise<void> {
  if ((await getJoin(ctx, guild, user))?.roles !== "later") return;
  await setRoles(ctx, guild, user, "");
  const settings = await core.settings(guild);
  await giveRoles(ctx, core, guild, settings, user, settings.autoRoles, false);
}

/** A raid ended: the join roles it held, queued for everyone still here (a job for someone who left is done). */
export async function raidEnded(ctx: Ctx, core: WelcomeCore, guild: string): Promise<void> {
  const users = await takeHeldRoles(ctx, guild);
  if (!users.length) return;
  const settings = await core.settings(guild);
  await core.queue.add(guild, "role", users.flatMap(user => settings.autoRoles.map(role => ({ user, role }))), "moderation");
  const who = users.length === 1 ? "1 person" : `${formatNumber(users.length)} people`;
  await logLine(ctx, core, guild, settings, "raid", "", `🌊 The raid is over. I'm giving join roles to the ${who} who waited.`);
}

export async function memberLeft(event: MemberEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  if (event.member.bot) return;
  const guild = event.guild;
  const user = event.user.id;
  const now = Date.now();
  const join = await getJoin(ctx, guild, user);
  const stayed = join && join.left_at === null ? now - join.joined_at : null;
  const quick = stayed !== null && stayed < QUICK_LEAVE_MS;
  await markLeft(ctx, guild, user, now);
  if (quick && join?.card_id) await takeOffCard(ctx, core, guild, user, join.card_id);
  const settings = await core.settings(guild);
  const state = await getState(ctx, guild);
  // The steady count goes down for someone it counted (on a card, or here from before), not for someone still waiting.
  const counted = join === null || (join.state !== "waiting" && join.state !== "quiet");
  const count = Math.max(0, state.count - (counted ? 1 : 0));
  if (count !== state.count) await writeState(ctx, guild, state, { count });
  const name = shownName(event.user.name);
  const quiet = state.waveUntil > now || (await core.raid.get(guild)) !== null;
  if (settings.goodbye && !quick && !quiet && join?.state !== "hidden") {
    const server = await ctx.discord.getServer(guild);
    const words = fillTemplate(settings.goodbyeMessage, { name, count: formatNumber(count || server.members), server: escapeMarkdown(server.name) });
    await core.post({ guild, channel: settings.goodbyeChannel ?? welcomeChannel(settings, server), purpose: "goodbye" }, words);
  }
  await logLine(ctx, core, guild, settings, "left", user, `📤 **${name}** left${stayed === null ? "" : ` after ${howLong(stayed)}`}.`);
}

/** The welcome DM (WELCOME_DM and the server's setting; never in a raid or wave): now, or the DM lane when it's busy. */
async function welcomeDm(ctx: Ctx, core: WelcomeCore, guild: string, settings: WelcomeSettings, person: Person): Promise<void> {
  const state = await getState(ctx, guild);
  if (state.waveUntil > Date.now() || (await core.raid.get(guild))) return;
  const server = await ctx.discord.getServer(guild);
  const words = fillTemplate(settings.dmMessage, { name: shownName(person.name), server: escapeMarkdown(server.name), count: formatNumber(state.count || server.members) });
  const job: DmJob = { user: person.id, text: words };
  if ((await core.queue.pending(guild, "dm")) > 0 || (await sendDm(ctx, job)) === "busy") await core.queue.add(guild, "dm", [job], "dm");
}

/** A DM: closed DMs are only logged (nothing waits on it). Discord limiting how fast a bot opens DMs is a wait too. */
async function sendDm(ctx: Ctx, job: DmJob): Promise<"done" | "busy"> {
  try {
    await ctx.discord.dm(job.user, job.text);
  } catch (error) {
    if (isBusy(error) || /limiting how fast/i.test(errorText(error))) return "busy";
    console.log(`[welcome] the welcome DM to ${job.user} wasn't sent: ${errorText(error)}`);
  }
  return "done";
}

/** A queued DM. A cap reached throws, so the queue waits a minute and tries again. */
export async function dmJob(job: Job, ctx: Ctx): Promise<void> {
  if ((await sendDm(ctx, job.data as DmJob)) === "busy") throw new Error("slow down: the DM cap");
}
