// Joins and leaves (the `member` handler; Discord sends them only with its Server Members intent, README.md). A join:
// roles (now, delayed, queued, or held in a raid), the welcome (batch.ts) when Welcome them says so, a DM (with
// WELCOME_DM), a join log line. A leave: off their card if they stayed under QUICK_LEAVE_MS, else a goodbye (when on);
// the steady count goes down by one. Also the role delay's timer, the end of a raid, and the DM job.
//
// A join or leave is never run again, so neither throws a wait (isBusy): what Discord or camel can't do now is a timer
// (later.ts), and what is written stays. A goodbye names only someone a welcome card showed, or an old member.
import type { Ctx, MemberEvent } from "camel-bots";
import { errorText, escapeMarkdown, fillTemplate, formatNumber, isBusy, timestamp, userMention, type Job, type Timer } from "../core/index.ts";
import { BYE_LATE_MS, QUICK_LEAVE_MS, RAID_HOLDS_ROLES, REJOIN_MS, WELCOME_DM } from "./config.ts";
import type { WelcomeCore, WelcomeSettings, When } from "./settings.ts";
import { getJoin, getState, markLeft, saveJoin, setRoles, setState, takeHeldRoles, writeState, type Join, type Person, type State } from "./store.ts";
import { syncCard, welcome, welcomeChannel } from "./batch.ts";
import { giveRoles } from "./roles.ts";
import { howLong, joinedLine, logLine } from "./log.ts";
import { looksLikeAd, shownName } from "./names.ts";
import { orLater } from "./later.ts";

/** A DM to send, as a queued job's data: its words are made when it goes, from the server as it is then. */
type DmJob = { user: string; name: string };
/** A goodbye to say: the name as it is shown, the steady count then, and when it was meant to go. */
type Bye = { name: string; count: number; at: number };

const HOUR = 3_600_000;
const DAY = 86_400_000;

/**
 * Whether joins reach the bot: a join in the last day says so; otherwise Discord is asked once a day (listMembers needs
 * the Server Members intent), so an intent taken away shows too. A wait keeps the old answer and the time it was asked.
 */
export async function probeJoins(ctx: Ctx, guild: string, state: State): Promise<State> {
  const now = Date.now();
  if (state.joins !== "" && now - Math.max(state.joinsCheckedAt, state.joins === "yes" ? state.lastJoinAt : 0) < DAY) return state;
  let joins: State["joins"] = "yes";
  try {
    await ctx.discord.listMembers(guild, { limit: 1 });
  } catch (error) {
    if (isBusy(error)) return state;
    joins = "no";
  }
  return setState(ctx, guild, { joins, joinsCheckedAt: now });
}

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
  // A join proves joins arrive: setup needn't ask Discord for a day (written at most once an hour).
  if (state.joins !== "yes" || now - state.lastJoinAt > HOUR) await writeState(ctx, guild, state, { joins: "yes", lastJoinAt: now });
  const when = welcomeWhen(settings.when, core.has("verification"));
  await saveJoin(ctx, guild, person, now, back || when !== "join" ? "quiet" : "new");
  await joinRoles(ctx, core, guild, settings, person.id, state.batchDue !== null);
  if (back) {
    const left = before?.left_at ? ` They left ${timestamp(before.left_at)}.` : "";
    await logLine(ctx, core, guild, settings, "back", person.id, `📥 ${userMention(person.id)} came back.${left} No second welcome.`);
    return;
  }
  // The state is read again: the roles may have noted a problem in it.
  const number = when === "join" ? await welcome(ctx, core, guild, person, now, { join: before }) : null;
  if (WELCOME_DM && settings.dm) await welcomeDm(ctx, core, guild, person);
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
  const held = await takeHeldRoles(ctx, guild);
  if (!held.join.length && !held.agree.length) return;
  const settings = await core.settings(guild);
  const agreeRole = settings.agreeRole;
  // The jobs are what is owed now: roles staff took off during the raid are not, and the line counts people with a job.
  const jobs = [
    ...held.join.flatMap(user => settings.autoRoles.map(role => ({ user, role }))),
    ...(agreeRole ? held.agree.map(user => ({ user, role: agreeRole })) : []),
  ];
  if (!jobs.length) return;
  await core.queue.add(guild, "role", jobs, "moderation");
  const people = new Set(jobs.map(job => job.user)).size;
  const who = people === 1 ? "1 person" : `${formatNumber(people)} people`;
  await logLine(ctx, core, guild, settings, "raid", "", `🌊 The raid is over. I'm giving ${who} the roles they waited for.`);
}

export async function memberLeft(event: MemberEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  if (event.member.bot) return;
  const guild = event.guild;
  const user = event.user.id;
  const now = Date.now();
  const row = await getJoin(ctx, guild, user);
  // A regular who only agreed in a raid has a quiet row with their old join date: when they leave they are as a regular is
  // with no row (a goodbye, the count down by one), not as someone still waiting for the rules.
  const join = row && row.state === "quiet" && now - row.joined_at >= REJOIN_MS ? null : row;
  const stayed = join && join.left_at === null ? now - join.joined_at : null;
  const quick = stayed !== null && stayed < QUICK_LEAVE_MS;
  await markLeft(ctx, guild, user, now);
  // Off their card, if this stay's welcome is on one (a rejoiner's old card is from their first stay, and stays).
  const card = join?.card_id;
  if (quick && card && (join.welcomed_at ?? 0) >= join.joined_at) await orLater(core, guild, "card", card, () => syncCard(ctx, core, guild, card));
  const settings = await core.settings(guild);
  const state = await getState(ctx, guild);
  // The steady count goes down for someone it counted (on a card, or here from before), not for someone still waiting.
  const counted = join === null || (join.state !== "waiting" && join.state !== "quiet");
  const count = Math.max(0, state.count - (counted ? 1 : 0));
  if (count !== state.count) await writeState(ctx, guild, state, { count });
  const quiet = state.waveUntil > now || (await core.raid.get(guild)) !== null;
  const name = byeName(join, event.user.name);
  if (settings.goodbye && !quick && !quiet && name !== null) {
    const bye: Bye = { name, count, at: now };
    await orLater(core, guild, "bye", user, () => sayGoodbye(ctx, core, guild, bye), bye);
  }
  await logLine(ctx, core, guild, settings, "left", user, `📤 **${shownName(event.user.name)}** left${stayed === null ? "" : ` after ${howLong(stayed)}`}.`);
}

/**
 * The name a goodbye may say: one a welcome card showed (it was checked), or an old member's when it is no link or invite.
 * Not someone still waiting in a batch, waiting for the rules or verification, welcomed in a wave or a raid (no card) or
 * hidden: nobody has checked their name. null for them.
 */
function byeName(join: Join | null, name: string): string | null {
  const checked = join === null ? name : join.state === "welcomed" && join.card_id ? join.name : null;
  return checked === null || looksLikeAd(checked) ? null : shownName(checked);
}

/** The goodbye, in the goodbye channel. Throws when Discord says wait (the `bye` timer runs it again). */
async function sayGoodbye(ctx: Ctx, core: WelcomeCore, guild: string, bye: Bye): Promise<void> {
  const settings = await core.settings(guild);
  if (!settings.goodbye) return;
  const server = await ctx.discord.getServer(guild);
  const words = fillTemplate(settings.goodbyeMessage, { name: bye.name, count: formatNumber(bye.count || server.members), server: escapeMarkdown(server.name) });
  const posted = await core.post({ guild, channel: settings.goodbyeChannel ?? welcomeChannel(settings, server), purpose: "goodbye" }, words);
  if (!posted.ok && posted.problem === "busy") throw new Error(`try it again later: ${posted.text}`);
}

/** The `bye` timer: a goodbye that waited for Discord, unless it has waited too long to be worth saying. */
export async function byeTimer(ctx: Ctx, core: WelcomeCore, timer: Timer): Promise<void> {
  const bye = timer.data as Bye | null;
  if (bye && Date.now() - bye.at < BYE_LATE_MS) await sayGoodbye(ctx, core, timer.guild, bye);
}

/** The welcome DM (WELCOME_DM and the server's setting; never in a raid or wave): now, or the DM lane when it's busy. */
async function welcomeDm(ctx: Ctx, core: WelcomeCore, guild: string, person: Person): Promise<void> {
  const state = await getState(ctx, guild);
  if (state.waveUntil > Date.now() || (await core.raid.get(guild))) return;
  const job: DmJob = { user: person.id, name: person.name };
  if ((await core.queue.pending(guild, "dm")) > 0 || (await sendDm(ctx, core, guild, job)) === "busy") await core.queue.add(guild, "dm", [job], "dm");
}

/** A DM, made from the server as it is: closed DMs are only logged (nothing waits on it). Discord limiting how fast a bot opens DMs is a wait too. */
async function sendDm(ctx: Ctx, core: WelcomeCore, guild: string, job: DmJob): Promise<"done" | "busy"> {
  const settings = await core.settings(guild);
  const state = await getState(ctx, guild);
  try {
    const server = await ctx.discord.getServer(guild);
    await ctx.discord.dm(job.user, fillTemplate(settings.dmMessage, { name: shownName(job.name), server: escapeMarkdown(server.name), count: formatNumber(state.count || server.members) }));
  } catch (error) {
    if (isBusy(error) || /limiting how fast/i.test(errorText(error))) return "busy";
    console.log(`[welcome] the welcome DM to ${job.user} wasn't sent: ${errorText(error)}`);
  }
  return "done";
}

/** A queued DM. A cap reached throws, so the queue waits a minute and tries again. */
export async function dmJob(job: Job, ctx: Ctx, core: WelcomeCore): Promise<void> {
  if ((await sendDm(ctx, core, job.guild, job.data as DmJob)) === "busy") throw new Error("slow down: the DM cap");
}
