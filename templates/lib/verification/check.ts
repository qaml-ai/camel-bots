// Pressing Verify, and the check that follows. The press answers the first that applies (paused, already verified,
// waiting, turned away, on a break, coming back, here before setup); otherwise a check starts. Which path someone gets
// is decided here in code from what is known for free (their account's age from the id, their record, raid mode, the
// name check), as a Plan: the steps to do (a Roblox or Minecraft link, the emoji), the rules to agree to, the question,
// and why staff look. Each step is a private card, edited in place, whose buttons carry the step's id (an attempt):
// the plan and the answer are only in its row.
import type { Ctx, GuildMember, InteractionEvent, LayoutMessage } from "camel-bots";
import { isBusy, isDayBudget, privately, timestamp, type Raid } from "../core/index.ts";
import {
  ANSWER_QUESTIONS, ATTEMPT_MS, BUDGET_OR_REFUSED, DAY, DAY_MISS_LIMIT, GAME, KICKS, MISS_BREAK_MS, MISS_LIMIT, MISS_WINDOW_MS, NAME_AT,
  PRESS_COOLDOWN_MS, RAID_NEW_ACCOUNT_MS, RAID_YOUNG_MS, TEXT,
} from "./config.ts";
import type { VerificationCore, VerificationSettings } from "./settings.ts";
import { addEvent, attemptOwner, getLink, getMember, getServer, saveMember, signalsOf, takeAttempt, type Member } from "./store.ts";
import { madeAt, noAvatar, privateCard, span } from "./views.ts";
import { agreeCard, emojiCard, questionCard } from "./challenge.ts";
import { minecraftCard, robloxStep } from "./link.ts";
import { alreadyCard, grant, passCard, toStaff, type Person } from "./gate.ts";
import { countStart } from "./raid.ts";
import { robloxApi } from "./roblox.ts";
import { queueKick } from "./kicks.ts";

/** Why someone is asked the question (the card's first line). */
export type QuestionWhy = keyof typeof TEXT.questionWhy;

/** What a check still has to do, and what it found: kept in the attempt's row between steps. */
export interface Plan {
  /** Steps before the rules and the question. */
  steps: Array<"roblox" | "minecraft" | "emoji">;
  /** The rules are still to agree to (Agree to the rules on), and when they agreed. */
  agree: boolean;
  agreedAt?: number;
  /** The question is still to answer, and why it is asked. */
  question: QuestionWhy | null;
  /** Why staff look, in plain words ("their account is under a day old"). */
  staff: string[];
  /** Nobody can look, so they come back later: their account is too new, or raid mode holds new accounts. */
  wait: "young" | "raid" | null;
  /** The small line on staff's card ("answered very fast"). */
  signals: string[];
  challenge: "emoji" | "button" | "question";
  gate: "roblox" | "minecraft" | null;
  /** Their name was judged already. */
  named: boolean;
  answerMisses: number;
  answer?: string;
  minecraft?: { id: string; name: string; edition: string };
  roblox?: string;
  /** A verified member linking another Minecraft name: no check, just the link. */
  relink?: boolean;
}

/** One person's check in one event. `card`: their check card, edited in place (null: answer with a new private one). */
export interface Flow {
  ctx: Ctx;
  core: VerificationCore;
  guild: string;
  settings: VerificationSettings;
  person: Person;
  now: number;
  card: string | null;
}

/** Show the next card: in place of their check card, or as a private answer to the panel's press. */
export async function show(flow: Flow, message: LayoutMessage): Promise<void> {
  if (flow.card) await flow.ctx.discord.edit(flow.card, message);
  else await flow.ctx.reply(message);
}

async function flowOf(event: InteractionEvent, ctx: Ctx, core: VerificationCore, card: string | null): Promise<Flow> {
  const { id, name, avatar } = event.user;
  return { ctx, core, guild: event.guild!, settings: await core.settings(event.guild!), person: { id, name, ...(avatar ? { avatar } : {}) }, now: Date.now(), card };
}

/** A press of the panel's Verify button. */
export async function press(event: InteractionEvent, ctx: Ctx, core: VerificationCore): Promise<void> {
  // One account hammering the button can't use up the bot's time: one query.
  if (await core.cooldown(event.guild!, event.user.id, "press", PRESS_COOLDOWN_MS)) {
    await ctx.reply(privately(TEXT.cooldown));
    return;
  }
  const flow = await flowOf(event, ctx, core, null);
  if (!flow.settings.verifiedRole) {
    await ctx.reply(privately(TEXT.notSetUp));
    return;
  }
  // They found the panel and pressed it, so the daily safety check's worry (new people can't see #verify) is over:
  // its problem comes off /settings, as the spec says the next press does.
  await core.problem(event.guild!, "safety", null);
  try {
    const answer = await answerPress(flow);
    if (answer) await show(flow, answer);
  } catch (error) {
    // camel's AI out or too slow (DECIDE_UNAVAILABLE, DECIDE_TOO_SLOW, a failed decision) or Discord saying wait: no
    // check started, so they press again, rather than seeing Discord's "This interaction failed". The name check is on
    // by default, so any press can meet this. Anything else is core's to count.
    if (!(error instanceof DecideDown) && !isBusy(error)) throw error;
    core.log("press stopped before a check:", String(error));
    await ctx.reply(privately(TEXT.aiBusy));
  }
}

/** The press's answer when one of the early cases applies; otherwise the check starts (and shows its own card). */
async function answerPress(flow: Flow): Promise<LayoutMessage | null> {
  const { ctx, core, guild, settings, person } = flow;
  const raid = await core.raid.get(guild);
  const row = await getMember(ctx, guild, person.id);
  const known = row?.status === "verified" || row?.status === "approved";
  // In Pause nobody new gets in (members coming back still do), with no Discord call.
  if (raid && settings.raidMode === "pause" && !known) return privateCard(null, [TEXT.paused(timestamp(raid.until))]);
  const member = await core.member(guild, person.id);
  if (!member) return null;
  if (isVerified(member, settings)) return alreadyCard(flow);
  if (row?.status === "pending") return privateCard(null, [TEXT.waiting]);
  if (row?.status === "denied") return privateCard(null, [TEXT.turnedAway(row.deny_reason)]);
  if (row && row.break_until > flow.now) return privateCard(null, [TEXT.onBreak(timestamp(row.break_until))]);
  if (row && known) {
    // One tap only for someone who really left and came back. A role staff took by hand (or a jail or mute module
    // stripped) would otherwise be back with one press.
    if (member.joinedAt > row.at) {
      const approved = row.status === "approved";
      return passCard(flow, await grant(flow, approved ? "staff" : "returning", { by: row.by, newHere: approved }), TEXT.welcomeBack);
    }
  }
  const server = await getServer(ctx, guild);
  if (settings.beforeSetup && server?.started_at && member.joinedAt < server.started_at && (!row || row.status === "started")) {
    return passCard(flow, await grant(flow, "before-setup", { newHere: false }), TEXT.beforeSetup);
  }
  await begin(flow, member, row, raid);
  return null;
}

/** Whether they're in already: they have the Verified role and not the Unverified role. */
export function isVerified(member: GuildMember, settings: VerificationSettings): boolean {
  const { verifiedRole, unverifiedRole } = settings;
  return !!verifiedRole && member.roles.includes(verifiedRole) && !(unverifiedRole && member.roles.includes(unverifiedRole));
}

/** Staff can look: review isn't Never and there is a staff channel. */
export const reachable = (settings: VerificationSettings) => settings.review !== "never" && settings.staffChannel !== null;

/** A new check: count it (raid mode may start), make the plan from what is known, and show the first step. */
async function begin(flow: Flow, member: GuildMember, row: Member | null, raid: Raid | null): Promise<void> {
  const { ctx, core, guild, settings, person, now } = flow;
  const age = now - madeAt(person.id);
  await addEvent(ctx, guild, "start", person.id, madeAt(person.id), age < RAID_NEW_ACCOUNT_MS);
  // The press that starts raid mode is checked as one in it.
  const raidNow = (await countStart(flow)) ?? raid;
  const found = await signalsOf(ctx, guild, person.id, MISS_WINDOW_MS);
  const plan: Plan = { steps: [], agree: await rulesOn(flow), question: null, staff: [], wait: null, signals: [], challenge: settings.challenge, gate: null, named: false, answerMisses: 0 };
  if (found.batch) plan.signals.push(TEXT.signals.batch(found.batch));
  if (noAvatar(person.avatar)) plan.signals.push(TEXT.signals.noAvatar);
  if (row?.denials) plan.signals.push(TEXT.signals.deniedBefore);
  // The question: new accounts, a miss today, raid mode's Stricter, or the server's challenge.
  if (settings.newAccounts > 0 && age < settings.newAccounts) plan.question = "new";
  if (found.today) plan.question = "missed";
  if (raidNow && settings.raidMode === "stricter") plan.question = "raid";
  if (settings.challenge === "question") plan.question ??= "everyone";
  // Staff: everyone, very new accounts, raid mode. With nobody to look, very new accounts and raid holds wait.
  if (settings.review === "everyone") plan.staff.push(TEXT.reasons.everyone);
  if (settings.staffYounger > 0 && age < settings.staffYounger) {
    if (settings.review !== "never") plan.staff.push(TEXT.reasons.young(span(settings.staffYounger)));
    else plan.wait = "young";
  }
  if (raidNow && (settings.raidMode === "staff" || (settings.raidMode === "stricter" && age < RAID_YOUNG_MS))) {
    if (reachable(settings)) plan.staff.push(TEXT.reasons.raid);
    else plan.wait ??= "raid";
  }
  // The gates: a Roblox link replaces the emoji; a Minecraft name proves nothing, so the emoji follows it.
  if (settings.robloxRequired && robloxApi(core)) plan.gate = "roblox";
  else if (GAME === "minecraft" && settings.minecraftRequired && !(await getLink(ctx, guild, person.id))) plan.gate = "minecraft";
  if (plan.gate) plan.steps.push(plan.gate);
  if (plan.gate !== "roblox" && settings.challenge === "emoji") plan.steps.push("emoji");
  if (settings.checkNames && !plan.question && !plan.wait) await judgeName(flow, plan);
  // Removed by staff: the full check (and no one tap for being here before setup) until they pass.
  await saveMember(ctx, guild, person.id, { status: row?.status === "removed" ? "removed" : "started", name: person.name, account_at: madeAt(person.id), joined_at: member.joinedAt, left_at: null, at: now });
  // Without joins (no Server Members intent), removal reaches the people who pressed Verify and didn't finish.
  if (KICKS && settings.removeAfter > 0) await core.timers.set({ guild, kind: "remove", key: person.id, when: settings.removeAfter, sooner: true });
  await advance(flow, plan);
}

/** Whether the check asks them to agree to the rules: on, and (with welcome, whose rules they are) some are written. */
async function rulesOn(flow: Flow): Promise<boolean> {
  const welcome = flow.core.module("welcome");
  if (!flow.settings.agreeRules) return false;
  return welcome ? (await welcome.rules(flow.guild)).length > 0 : true;
}

/** camel's AI couldn't answer the name check (out, too slow, a failed decision): the press answers with TEXT.aiBusy. */
class DecideDown extends Error {}

/** The name check on its own (a check with a question asks it with the answer): a signal for staff, never a refusal. */
async function judgeName(flow: Flow, plan: Plan): Promise<void> {
  plan.named = true;
  try {
    const { answers } = await flow.ctx.decide({ state: { name: flow.person.name }, questions: { name: { type: "noul", instructions: ANSWER_QUESTIONS.name } } });
    if (answers.name.noul > NAME_AT && reachable(flow.settings)) plan.staff.push(TEXT.reasons.name);
  } catch (error) {
    // Only the day's AI budget skips it (the spec says so, and it is logged): camel saying wait, or being out, is no
    // verdict on the name, so the press stops here and nothing is written.
    if (!isDayBudget(error, BUDGET_OR_REFUSED)) throw new DecideDown(String(error));
    flow.core.log("name check skipped (the day's AI budget):", String(error));
  }
}

/** The next step: a link, the emoji, the rules, the question; then the end. */
export async function advance(flow: Flow, plan: Plan): Promise<void> {
  const step = plan.steps.shift();
  if (step === "roblox") return robloxStep(flow, plan);
  if (step === "minecraft") return minecraftCard(flow, plan);
  if (step === "emoji") return emojiCard(flow, plan, false);
  if (plan.agree) return agreeCard(flow, plan);
  if (plan.question) return questionCard(flow, plan, false);
  await finish(flow, plan);
}

/** The end of a check: they come back later (nobody can look), staff look, or they're in. */
export async function finish(flow: Flow, plan: Plan): Promise<void> {
  const { settings, person } = flow;
  // Raid mode as it is now, not as it was when the card was made: a card up to 15 minutes old follows today's rules.
  const raid = await flow.core.raid.get(flow.guild);
  if (raid && settings.raidMode === "pause") return show(flow, privateCard(null, [TEXT.paused(timestamp(raid.until))]));
  if (plan.wait === "young") return show(flow, privateCard(null, [TEXT.tooNew(timestamp(madeAt(person.id) + settings.staffYounger), span(settings.staffYounger))]));
  if (plan.wait === "raid" && raid) return show(flow, privateCard(null, [TEXT.raidWait(timestamp(raid.until))]));
  if (raid && (settings.raidMode === "staff" || (settings.raidMode === "stricter" && flow.now - madeAt(person.id) < RAID_YOUNG_MS))) {
    if (!reachable(settings)) return show(flow, privateCard(null, [TEXT.raidWait(timestamp(raid.until))]));
    if (!plan.staff.includes(TEXT.reasons.raid)) plan.staff.push(TEXT.reasons.raid);
  }
  if (plan.staff.length) return toStaff(flow, plan);
  const result = await grant(flow, plan.gate ?? (plan.answer ? "question" : plan.challenge), { newHere: true, plan });
  await show(flow, passCard(flow, result, null));
}

/**
 * A step's button or form: its attempt (used up) with the check's plan; or null when it isn't theirs, expired or was
 * used already (they're told so, in a new private answer, so their card stays).
 */
export async function resume(event: InteractionEvent, ctx: Ctx, core: VerificationCore, id: string): Promise<{ flow: Flow; plan: Plan; expected: number; madeAt: number } | null> {
  const guild = event.guild!;
  const attempt = await takeAttempt(ctx, guild, id, event.user.id);
  if (!attempt || attempt.made_at < Date.now() - ATTEMPT_MS) {
    const row = attempt ? null : await getMember(ctx, guild, event.user.id);
    const done = row?.status === "verified" || row?.status === "pending";
    await ctx.reply(privately(!attempt && (await attemptOwner(ctx, guild, id)) ? TEXT.notYours : done ? TEXT.alreadyDone : TEXT.expired));
    return null;
  }
  const flow = await flowOf(event, ctx, core, event.message?.id ?? null);
  return { flow, plan: JSON.parse(attempt.data) as Plan, expected: attempt.expected, madeAt: attempt.made_at };
}

/**
 * A miss (a wrong tap, a missed answer), counted: three in 10 minutes is a short break ("break"); six in a day goes to
 * staff ("staff"), or is a day's break without a staff channel ("day"; with KICKS and its setting, a removal). Null:
 * they try again now.
 */
export async function miss(flow: Flow, plan: Plan): Promise<"break" | "day" | "staff" | null> {
  const { ctx, core, guild, person, now, settings } = flow;
  await addEvent(ctx, guild, "miss", person.id);
  const { recent, today } = await signalsOf(ctx, guild, person.id, MISS_WINDOW_MS);
  const remove = KICKS && settings.removeMisses && today >= DAY_MISS_LIMIT;
  if (remove) await queueKick(ctx, core, guild, person.id, TEXT.kickMisses);
  if (today >= DAY_MISS_LIMIT && !remove && reachable(settings)) {
    plan.staff.push(TEXT.reasons.manyMisses);
    return "staff";
  }
  const pause = today >= DAY_MISS_LIMIT ? DAY : recent >= MISS_LIMIT ? MISS_BREAK_MS : 0;
  if (pause) await saveMember(ctx, guild, person.id, { break_until: now + pause });
  return pause === DAY ? "day" : pause ? "break" : null;
}
