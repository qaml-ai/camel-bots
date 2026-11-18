// Doing a rule's response to a message it caught: whether the person is let be, what the response comes to (first time
// forgiven, the gentle start, raid mode, camel's limits), then, in order: delete, write the case, give strikes and
// take their step, post the note, queue the DM, post (or merge) the card, and tell the bus (`moderation:case`).
// act.ts does the Discord part. The queued jobs (DMs, kicks and bans from steps, deletes Discord said wait to) are
// here too.
import type { Ctx, Embed, Row } from "camel-bots";
import { COLORS, channelMention, escapeMarkdown, fitText, userMention, type Job, type Raid } from "../core/index.ts";
import { BREAKER, DM_STALE_MS, FORGIVE_MS, GENTLE, MINORS_DELETE_AT_ONCE, NOTICE_COOLDOWN, NOTICE_MS, RAID } from "./config.ts";
import { CARD, DM, DONE, LIMITS_TEXT, NOTE, RESPONSE_DOES, lengthWords, nextStepSentence, quoted, reasonFor, APPEAL } from "./copy.ts";
import { actLine, gentleUntil, rowOf, saveRow, type Server, type Rule } from "./server.ts";
import type { Found } from "./checks.ts";
import { accountMadeAt } from "./checks.ts";
import type { Verdict } from "./ai.ts";
import { auditReason, byChannel, deleteMessages, deletesNow, removeMember, removalsNow, tell, timeoutMember, type Refusal } from "./act.ts";
import { activeStrikes, nextStep, parseSteps, stepFor, type Step } from "./strikes.ts";
import { armSummary, describe, dropCase, flaggedCount, getCase, messageLink, newCase, noteOnCard, postCard, serverFacts, setCaseNotes, timeoutNow, timeoutStillOn, type Case, type CardKind, type CardNotes } from "./cases.ts";
import { messagesOf } from "./store.ts";
import { noteRaider, noteRaidTimeout, raidTimeoutEnd } from "./raid.ts";
import type { ModCore, ModSettings } from "./settings.ts";

/** A message a rule caught, as the response needs it. */
export interface Caught {
  mentionsEveryone?: true;
  id: string; channel: string; user: { id: string; name: string; avatar?: string }; text: string; files: string[]; replyTo: string; at: number;
  /** A young account (younger than "New account"), and one of its first messages here. */
  young: boolean; first: boolean;
}
export interface Hit { rule: Rule; found?: Found; verdict?: Verdict; message: Caught }

/** A delete's refusal in words for staff. */
export const refusalWords = (refusal: Refusal, channel: string) =>
  refusal.why === "permission" ? DONE.noDelete(channelMention(channel)) : refusal.why === "held" ? DONE.heldBack : refusal.text;

/** What a response comes to now. */
type Plan = { delete: boolean; strikes: number; timeoutMs: number; warned: boolean; card: CardKind | null; unsure: boolean; gentle?: boolean };

async function planFor(ctx: Ctx, server: Server, hit: Hit, raid: Raid | null): Promise<Plan> {
  const { rule, verdict, message } = hit;
  const plan: Plan = { delete: true, strikes: 0, timeoutMs: 0, warned: false, card: "removal", unsure: false };
  if (rule.id === "selfharm") return { ...plan, delete: false, card: "safety" };
  if (rule.response === "watch" || (verdict && !verdict.act)) return { ...plan, delete: false, card: "unsure", unsure: true };
  if (rule.id === "minors") return { ...plan, delete: MINORS_DELETE_AT_ONCE, timeoutMs: rule.timeoutFor || RAID.timeoutMs, card: MINORS_DELETE_AT_ONCE ? "urgent" : "minorsHeld" };
  // In a raid, a new account (or one whose first message here is now) is timed out for a day at once, without steps.
  if (raid && (message.young || message.first)) return { ...plan, timeoutMs: RAID.timeoutMs, card: null };
  if (rule.response === "delete") return { ...plan, card: null };
  if (rule.response === "timeout") return { ...plan, timeoutMs: rule.timeoutFor };
  plan.strikes = rule.response === "strike2" ? 2 : 1;
  const gentle = rule.kind === "ai" && !GENTLE.strikes && gentleUntil(server) > 0;
  if (gentle || (rule.firstFree && !raid && !(await hadCase(ctx, server.guild, message.user.id, rule.id)))) return { ...plan, strikes: 0, warned: true, gentle };
  return plan;
}

async function hadCase(ctx: Ctx, guild: string, user: string, rule: string): Promise<boolean> {
  const [row] = await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_cases where guild_id = ? and user_id = ? and rule_id = ? and at > ? and status != 'undone'", guild, user, rule, Date.now() - FORGIVE_MS);
  return (row?.n ?? 0) > 0;
}

/**
 * Respond to a hit (after letBe): whether its message was deleted (the message handler then returns STOP).
 * `deleted`: the batch deleted it already, bundled per channel (its refusal, or null when it went).
 */
export async function respond(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, hit: Hit, raid: Raid | null, deleted?: { refusal: Refusal | null }, options: { noCard?: boolean } = {}): Promise<{ deleted: boolean; done: string[]; caseId: number }> {
  const { rule, message } = hit;
  const guild = server.guild;
  // Raid mode treats new accounts (and first messages here) as raiders. Established members are dealt with as always.
  const raided = raid !== null && (message.young || message.first);
  const plan = await planFor(ctx, server, hit, raided ? raid : null);
  if (plan.unsure && !settings.unsure && rule.id !== "selfharm") return { deleted: false, done: [], caseId: 0 };
  const done: string[] = [];
  // Near camel's breaker, automod asks staff instead of deleting (scams excepted).
  if (plan.delete && rule.id !== "scam" && !deleted && deletesNow(server) >= BREAKER.holdDeletes) {
    Object.assign(plan, { delete: false, strikes: 0, timeoutMs: 0, card: "unsure", unsure: true });
    done.push(DONE.heldBack);
  }
  let refusal: Refusal | null = deleted?.refusal ?? null;
  if (plan.delete && !deleted) {
    const kind = rule.id === "scam" ? "scam" : raid ? "raid" : "normal";
    refusal = (await deleteMessages(ctx, server, new Map([[message.channel, [message.id]]]), auditReason(fitText(reasonFor(rule), 300), null), kind)).refusal;
  }
  if (plan.delete && refusal && refusal.why !== "busy" && refusal.why !== "rate" && refusal.why !== "gone") {
    // Not deleted: no strike or timeout; staff are asked instead, with why.
    done.push(refusalWords(refusal, message.channel));
    if (refusal.why === "permission") await core.problem(guild, "delete", `Couldn't delete a message in ${channelMention(message.channel)}. The bot needs Manage Messages there.`);
    Object.assign(plan, { delete: false, strikes: 0, timeoutMs: 0, warned: false, card: "unsure", unsure: true });
  } else if (refusal && refusal.why !== "gone") {
    // camel's rate (or a backlog): it is tried again from the queue, and the card says so (the rate, with where to raise it).
    await core.queue.add(guild, "delete", [{ channel: message.channel, ids: [message.id], reason: reasonFor(rule) }], "delete");
    if (refusal.why === "rate") done.push(refusal.text);
  }
  const caseId = await newCase(ctx, guild, {
    user_id: message.user.id, user_name: message.user.name, user_avatar: message.user.avatar ?? "", kind: plan.card === "safety" ? "safety" : plan.unsure ? "unsure" : rule.id === "minors" ? "urgent" : "remove",
    rule_id: rule.id, strikes: plan.strikes, channel_id: message.channel, message_id: message.id, reply_to: message.replyTo, text: message.text,
    files: message.files.length ? JSON.stringify(message.files) : "", score: hit.verdict?.sure ?? 0, status: "open", at: message.at,
    reason: reasonFor(rule),
  }, core);
  if (plan.delete) done.unshift(refusal?.why === "gone" ? DONE.theyDeleted : DONE.deleted);
  // A scam also takes the rest of their last 10 minutes; the card keeps which, so Undo can put them back.
  let swept: string[] = [];
  if (rule.id === "scam" && plan.delete) {
    const others = (await messagesOf(ctx, guild, message.user.id, Date.now() - RAID.cleanMs)).filter(row => row.message_id !== message.id);
    if (others.length) {
      const sent = await deleteMessages(ctx, server, byChannel(others), auditReason("Scam link", null, caseId), "scam");
      swept = [...sent.done];
      done.push(DONE.alsoDeleted(sent.deleted));
    }
  }
  let timedOutUntil = 0, step: Step | null = null, active = 0;
  const steps = parseSteps(settings.steps).steps;
  if (plan.strikes) {
    active = await activeStrikes(ctx, guild, message.user.id, settings.strikesLast);
    done.push(plan.strikes === 2 ? DONE.strikes(active - 1, active) : DONE.strike(active));
    step = stepFor(active, steps);
    if (step?.kind === "timeout") plan.timeoutMs = Math.max(plan.timeoutMs, step.ms);
  }
  if (plan.warned) done.push(DONE.warned);
  // A raider is on the raid card (Ban the N spam accounts), and timed out once: the raid's cleanup may have done it.
  const raider = raided && plan.card === null && plan.timeoutMs > 0;
  if (raider && (await noteRaider(ctx, core, guild, message.user.id, plan.delete))) plan.timeoutMs = 0;
  if (plan.timeoutMs) {
    // A busy read goes on without too: the message is deleted already, so its case and strike must stand.
    const longer = (await core.member(guild, message.user.id).catch(() => null))?.timedOutUntil ?? 0;
    if (longer < Date.now() + plan.timeoutMs) {
      const refused = await timeoutMember(ctx, guild, message.user, plan.timeoutMs, auditReason(reasonFor(rule), null, caseId));
      if (!refused) {
        timedOutUntil = Date.now() + plan.timeoutMs;
        done.push(step?.kind === "timeout" ? DONE.step(active, `timed out for ${lengthWords(step.ms)}`) : DONE.timedOut(lengthWords(plan.timeoutMs)));
        // A raider's is the raid's own: its end is kept, so the raid's end lifts this one and no other.
        if (raider) await noteRaidTimeout(ctx, guild, 0, message.user.id, timedOutUntil);
      } else if (refused.why === "rate" || refused.why === "busy") {
        await core.queue.add(guild, "timeout", [{ user: message.user.id, ms: plan.timeoutMs, reason: reasonFor(rule), ...(raider ? { raid: 0 } : { case: caseId }) }], "moderation");
        if (refused.why === "rate") done.push(refused.text);
      }
      else {
        done.push(refused.why === "role" ? DONE.noTimeout : refused.text);
        await core.problem(guild, "timeout", "Couldn't time someone out. Drag the bot's role above your members' roles (Server Settings > Roles).");
        await saveRow(ctx, guild, "timeout_refused", Date.now());
      }
    }
  }
  const blocked = step && step.kind !== "timeout" ? await core.botMayActOn(guild, message.user.id, step.kind) : null;
  if (blocked) done.push(blocked);
  if (step && step.kind !== "timeout" && !blocked) {
    await core.queue.add(guild, "remove", [{ user: message.user.id, name: message.user.name, action: step.kind, case: caseId, reason: `${active} strikes. The last one was for breaking the rule ${rule.name}.` }], "moderation");
    done.push(DONE.step(active, step.kind === "kick" ? "kicked" : "banned"));
  }
  if (timedOutUntil) await ctx.sql.exec("update moderation_cases set timed_out_until = ? where guild_id = ? and case_id = ?", timedOutUntil, guild, caseId);
  if (plan.card === "minorsHeld") await core.timers.set({ guild, kind: "minors", key: String(caseId), when: 10 * 60_000 });
  const quiet = raided;
  // Protect minors is told to staff alone: the channel gets no note naming it (a wrong call would be a public accusation).
  const noted = plan.delete && rule.id !== "minors" && settings.notice && !quiet && (await notice(ctx, core, guild, hit, plan, timedOutUntil));
  const dms = settings.dm && !blocked && !quiet && plan.delete && !plan.warned && (plan.strikes > 0 || plan.timeoutMs > 0) && rule.id !== "minors";
  if (dms) await queueDm(ctx, core, server, settings, caseId, hit, { strikes: active, step, timedOutUntil, steps });
  if (plan.delete || plan.unsure) done.push(DONE.told(Boolean(noted), dms));
  if (options.noCard) {
    await ctx.sql.exec("update moderation_cases set notes = ? where guild_id = ? and case_id = ?", JSON.stringify({ kind: "removal", embed: { title: CARD.removed(rule.name) } }), guild, caseId);
  } else if (plan.card && !(quiet && plan.card === "removal")) {
    const c = (await getCase(ctx, guild, caseId))!;
    const notes = await cardFor(ctx, core, server, hit, c, plan.card, done, { strikes: active, steps, timedOutUntil, lasts: settings.strikesLast, swept });
    await postCard(ctx, core, server, settings, c, notes, { exempt: plan.timeoutMs >= 86_400_000 });
  } else if (!plan.card && plan.delete) {
    // A raider's removal is the raid's (its card counts it, and the page's raid block): kept as such (`raid`).
    const notes: CardNotes = { kind: "removal", embed: { title: CARD.removed(rule.name) }, ...(raided ? { raid: true } : {}) };
    await ctx.sql.exec("update moderation_cases set summed = 1, notes = ? where guild_id = ? and case_id = ?", JSON.stringify(notes), guild, caseId);
    await armSummary(core, guild);
  }
  await core.emit("moderation:case", { guild, user: message.user.id, case: caseId, rule: rule.id, kind: plan.unsure ? "unsure" : "remove" });
  return { deleted: plan.delete, done, caseId };
}

/** The note in the channel (mentioning them), at most one a member a minute and one a channel every 5 seconds; gone after 15 seconds. */
async function notice(ctx: Ctx, core: ModCore, guild: string, hit: Hit, plan: Plan, timedOutUntil: number): Promise<boolean> {
  const { rule, message } = hit;
  if (await core.cooldown(guild, message.user.id, "notice", NOTICE_COOLDOWN.member)) return false;
  if (await core.cooldown(guild, message.channel, "notice-channel", NOTICE_COOLDOWN.channel)) return false;
  const mention = userMention(message.user.id), reason = reasonFor(rule);
  const text = rule.id === "scam" && timedOutUntil ? NOTE.scam(mention) : plan.warned ? NOTE.warned(mention, reason, plan.gentle === true)
    : timedOutUntil ? NOTE.timedOut(mention, lengthWords(plan.timeoutMs), reason) : NOTE.removed(mention, reason);
  try {
    const { id } = await ctx.discord.send(message.channel, text);
    await core.timers.set({ guild, kind: "notice", key: id, when: NOTICE_MS, data: { channel: message.channel } });
    return true;
  } catch (error) {
    core.log(`couldn't post the note in ${message.channel}: ${(error as Error).message}`);
    return false;
  }
}

/** The Appeal button a DM carries (it works after a ban: answering a press needs no shared server), by the Appeals setting: for all, all but bans, or none. */
export function appealFor(settings: ModSettings, guild: string, caseId: number, ban = false): Row | null {
  return (ban ? settings.appeals === "on" : settings.appeals !== "off")
    ? { type: "row", components: [{ type: "button", customId: `moderation:appeal:${guild}:${caseId}`, label: APPEAL.button, style: "primary", modal: "moderation-appeal" }] } : null;
}

/** Every DM this module sends: an embed in the bad colour, with Appeal when given. */
export const dmCard = (embed: Embed, appeal: Row | null = null): { embeds: Embed[]; components?: Row[] } => ({ embeds: [{ ...embed, color: COLORS.bad }], ...(appeal ? { components: [appeal] } : {}) });

/** Queue the member's DM: what happened, their strikes and what comes next, with Appeal. */
async function queueDm(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, caseId: number, hit: Hit, facts: { strikes: number; step: Step | null; timedOutUntil: number; steps: Step[] }): Promise<void> {
  const { rule, message } = hit;
  const { name } = await serverFacts(ctx, server);
  const reason = reasonFor(rule);
  let embed: Embed;
  if (rule.id === "scam") embed = { title: DM.scamTitle(name), description: DM.scam.join("\n") };
  else if (facts.step?.kind === "timeout" && facts.timedOutUntil) {
    embed = { title: DM.timedOutTitle(name, lengthWords(facts.step.ms)), description: [DM.stepStrikes(facts.strikes, rule.name), DM.talkAgain(facts.timedOutUntil)].join("\n") };
  } else if (facts.timedOutUntil && !facts.strikes) {
    embed = { title: DM.timedOutTitle(name, lengthWords(facts.timedOutUntil - Date.now() + 1_000)), description: [reason, DM.talkAgain(facts.timedOutUntil)].join("\n") };
  } else {
    embed = { title: DM.removedTitle(name), description: [rule.kind === "ai" ? `${reason} ${rule.meaning}` : reason, quoted(fitText(message.text, 500)), DM.strikes(facts.strikes, settings.strikesLast), nextStepSentence(nextStep(facts.strikes, facts.steps)), settings.appeals !== "off" ? DM.appealLine : ""].filter(Boolean).join("\n") };
  }
  await core.queue.add(server.guild, "dm", [{ user: message.user.id, message: dmCard(embed, appealFor(settings, server.guild, caseId)), at: Date.now(), case: caseId }], "dm");
}

/** A removal, Unsure, safety or urgent card's embed, and what it keeps to be drawn again. */
async function cardFor(ctx: Ctx, core: ModCore, server: Server, hit: Hit, c: Case, kind: CardKind, done: string[], facts: { strikes: number; steps: Step[]; timedOutUntil: number; lasts: number; swept: string[] }): Promise<CardNotes> {
  const { rule, message, verdict, found } = hit;
  const guild = server.guild, mention = userMention(message.user.id);
  const removed = kind !== "unsure" && kind !== "safety" && kind !== "minorsHeld";
  const link = await messageLink(ctx, guild, message.channel, message.id, message.at, removed);
  const member = await core.member(guild, message.user.id).catch(() => null);
  const flagged = await flaggedCount(ctx, guild, message.user.id);
  const strikes = facts.strikes || (await activeStrikes(ctx, guild, message.user.id, facts.lasts));
  const sure = Math.round((verdict?.sure ?? 0) * 100);
  const why = verdict ? (verdict.act ? CARD.whyAi(sure, verdict.before) : CARD.whyUnsure(sure, Math.round(actLine(rule, server) * 100)))
    : (rule.id === "scam" || rule.id === "scamline") && found ? CARD.whyScam(found.found, found.site) : CARD.whyCode(rule.id, rule.name, found?.found ?? "");
  const color = kind === "unsure" ? COLORS.warn : kind === "safety" ? 0x9b59b6 : kind === "urgent" || kind === "minorsHeld" ? 0x992d22 : COLORS.bad;
  const title = kind === "unsure" ? CARD.unsure(rule.name) : kind === "safety" ? CARD.checkOn(escapeMarkdown(message.user.name)) : kind === "urgent" || kind === "minorsHeld" ? CARD.urgent(rule.name)
    : facts.timedOutUntil ? CARD.removedTimedOut(rule.name) : CARD.removed(rule.name);
  const lead = kind === "safety" ? CARD.safety(mention) : kind === "urgent" || kind === "minorsHeld" ? CARD.urgentText(mention, message.user.id, kind === "urgent") : "";
  if (kind === "unsure" && !done.length) done.push(CARD.unsureDone(RESPONSE_DOES[rule.response] ?? "deletes it"));
  if (kind === "minorsHeld") done.push(DONE.minorsHeld);
  const embed: Embed = {
    title, color, ...(message.user.avatar ? { thumbnail: { url: message.user.avatar } } : {}),
    description: [lead, describe(c, link)].filter(Boolean).join("\n\n"),
    fields: [
      { name: "Member", value: `${mention} ${escapeMarkdown(message.user.name)}`, inline: true },
      ...(kind === "safety" ? [] : [
        { name: "Strikes", value: CARD.strikesField(strikes, nextStep(strikes, facts.steps)), inline: true },
        { name: "Flagged", value: CARD.flagged(flagged.n, flagged.undone), inline: true },
      ]),
      { name: "Account", value: CARD.account(accountMadeAt(message.user.id), member?.joinedAt ?? null), inline: true },
      { name: "Why", value: why },
      { name: "Done", value: done.filter(Boolean).join(" ") || "Nothing yet." },
    ],
    footer: { text: CARD.footer(c.case_id, message.user.id) },
  };
  return { embed, kind, done, ...(removed ? {} : { link }), ...(facts.swept.length ? { swept: facts.swept } : {}) };
}

// ── Kicks and bans: the DM, and what is kept ──

/** The DM for a kick or a ban, sent before it (once they're out they share no server with the bot). `by`: staff's words, or the bot's strike step. */
export function removalDm(server: string, action: "kick" | "ban", options: { reason: string; by: "staff" | "bot"; length?: string | null; appeal: Row | null }): { embeds: Embed[]; components?: Row[] } {
  const ban = action === "ban";
  const why = options.by === "bot" ? [options.reason] : options.reason ? [DM.staffReason, quoted(options.reason)] : [DM.noReason];
  const description = [ban ? "" : DM.kickAgain, ...why, options.appeal ? DM.banAppeal : ""].filter(Boolean).join("\n");
  return dmCard({ title: ban ? DM.banTitle(server, options.length || null) : DM.kickTitle(server), description }, options.appeal);
}

/**
 * A kick or ban that Discord refused after the member was told: its case goes (History never lists one that didn't
 * happen) and they get a follow-up saying it didn't. `told`: whether the first DM went.
 */
export async function takeBackRemoval(ctx: Ctx, server: Server, caseId: number, user: string, ban: boolean, told: boolean): Promise<void> {
  await dropCase(ctx, server.guild, caseId);
  if (told) await tell(ctx, user, { embeds: [{ description: DM.notRemoved((await serverFacts(ctx, server)).name, ban), color: COLORS.muted }] });
}

interface StepJob { user: string; name: string; action: "kick" | "ban"; case: number; reason: string; own?: number }

/**
 * A strike step's kick or ban, queued when the strike was given. Not done if the strike was undone (or its appeal
 * accepted) while it waited. It is a case of its own (kind kick or ban, by the bot), so appeals, "no appeals for
 * bans" and Accept act on the ban itself. The member is told once, before. When camel's rate says wait after that, the
 * job isn't thrown (that would undo its case, and the DM would go again): a timer queues it again with its case in
 * `own`. If Discord refuses for good, the case goes and they're told it didn't happen.
 */
async function stepRemoval(ctx: Ctx, core: ModCore, server: Server, data: StepJob): Promise<void> {
  const guild = server.guild, ban = data.action === "ban";
  const strike = await getCase(ctx, guild, data.case);
  // Its case goes, and a ban's number leaves the strike with it: the server's next case takes that number.
  const drop = async (own: number) => {
    await takeBackRemoval(ctx, server, own, data.user, ban, true);
    const now = strike && (await getCase(ctx, guild, strike.case_id));
    const notes = now?.notes ? (JSON.parse(now.notes) as CardNotes) : null;
    if (notes?.ban === own) { delete notes.ban; await setCaseNotes(ctx, guild, now!.case_id, notes); }
  };
  if (strike && (strike.status === "undone" || strike.status === "accepted")) {
    if (data.own) await drop(data.own);
    return;
  }
  const blocked = await core.botMayActOn(guild, data.user, data.action);
  if (blocked) {
    if (data.own) await drop(data.own);
    if (strike) await noteOnCard(ctx, guild, strike.case_id, blocked);
    return;
  }
  if (!data.own && removalsNow(server) >= BREAKER.queuedRemovals) throw new Error("slow down: the bot keeps its kicks and bans under camel's 20 in 10 minutes");
  let own = data.own ?? 0;
  if (!own) {
    own = await newCase(ctx, guild, { user_id: data.user, user_name: data.name, kind: data.action, rule_id: strike?.rule_id ?? "", reason: data.reason, status: "right" }, core);
    // The strike keeps the ban's case, so Undo on its card lifts the ban too.
    if (ban && strike?.notes) await setCaseNotes(ctx, guild, strike.case_id, { ...(JSON.parse(strike.notes) as CardNotes), ban: own });
    const appeal = ban ? appealFor(await core.settings(guild), guild, own, true) : null;
    await tell(ctx, data.user, removalDm((await serverFacts(ctx, server)).name, data.action, { reason: data.reason, by: "bot", appeal }), true);
  }
  const refused = await removeMember(ctx, server, data.action, { id: data.user, name: data.name }, auditReason(data.reason, null, own), { limit: BREAKER.queuedRemovals });
  if (refused?.why === "rate" || refused?.why === "busy" || refused?.why === "held") {
    await core.timers.set({ guild, kind: "step", key: String(data.case), when: 60_000, data: { ...data, own } });
    return;
  }
  if (!refused) return;
  await drop(own);
  // Camel's app's kicks and bans used for now: the strike's card says the step didn't happen, then core's words.
  if (strike) await noteOnCard(ctx, guild, strike.case_id, refused.why === "camelApp" ? `${LIMITS_TEXT.stepStopped(ban)} ${refused.text}` : refused.text);
}

/** The timer that queues a step's kick or ban again, after camel's rate said wait. */
export const queueStepAgain = (core: ModCore, guild: string, data: unknown) => core.queue.add(guild, "remove", [data], "moderation");

// ── Queued jobs ──

/** A queued job of the response's: a DM, a step's kick or ban, a delete or timeout Discord said wait to. */
export async function runJob(job: Job, ctx: Ctx, core: ModCore, server: Server): Promise<void> {
  const data = job.data as Record<string, any>;
  const guild = job.guild;
  if (job.kind === "dm") {
    if (Date.now() - Number(data.at) > DM_STALE_MS) return;
    const ok = await tell(ctx, String(data.user), data.message, true);
    if (data.case && !ok) await noteOnCard(ctx, guild, Number(data.case), CARD.noDm);
  } else if (job.kind === "remove") {
    await stepRemoval(ctx, core, server, data as StepJob);
  } else if (job.kind === "delete") {
    const { refusal } = await deleteMessages(ctx, server, new Map([[String(data.channel), data.ids as string[]]]), String(data.reason));
    if (refusal?.why === "rate" || refusal?.why === "busy") throw new Error(`slow down: ${refusal.text}`);
  } else if (job.kind === "timeout") {
    const raid = data.raid === undefined ? null : Number(data.raid), user = String(data.user), ms = Number(data.ms);
    // A raid's lift (Not a raid, raid mode over) only while the timeout is still the raid's own, by timeoutStillOn's
    // rule (the end the raid set, to the minute): one staff set or changed since stays, longer or shorter. A read
    // Discord doesn't answer is tried once more from the queue, then the timeout is left (never lifted blind).
    if (ms === 0 && raid !== null) {
      const end = await raidTimeoutEnd(ctx, guild, raid, user);
      if (!end) return;
      const now = await timeoutNow(core, guild, user);
      if (!now && job.tries < 1) throw new Error("Discord didn't answer the read of their timeout: tried again");
      if (!now || !timeoutStillOn({ timed_out_until: end }, now)) return;
    }
    // A strike's step timeout (or a rule's) that Discord said wait to is its case's: none once that case was undone,
    // accepted or its strike removed. Once set, its case keeps when it ends, so its Undo lifts it, as any step timeout.
    // A raid's renewal (a member the raid already timed out: its end is kept) holds only while the timeout is still
    // the raid's own, by timeoutStillOn's same end: one staff lifted or changed since stays as they left it. Neither is
    // ever shorter than the timeout they have now (read first: a read Discord doesn't answer is tried once more, then
    // the timeout is left).
    const c = ms > 0 && data.case ? await getCase(ctx, guild, Number(data.case)) : null;
    if (ms > 0 && data.case && (!c || c.status === "undone" || c.status === "accepted" || c.cleared)) return;
    const held = ms > 0 && raid !== null ? await raidTimeoutEnd(ctx, guild, raid, user) : 0;
    if (c || held) {
      const now = await timeoutNow(core, guild, user);
      if (!now && job.tries < 1) throw new Error("Discord didn't answer the read of their timeout: tried again");
      if (!now || (now.until ?? 0) >= Date.now() + ms) return;
      if (held && (now.until === undefined || !timeoutStillOn({ timed_out_until: held }, now))) return;
    }
    const refused = await timeoutMember(ctx, guild, { id: user, name: "them" }, ms, String(data.reason));
    if (refused?.why === "rate" || refused?.why === "busy") throw new Error(`slow down: ${refused.text}`);
    if (!refused && ms > 0 && raid !== null) await noteRaidTimeout(ctx, guild, raid, user, Date.now() + ms);
    if (!refused && c) await ctx.sql.exec("update moderation_cases set timed_out_until = ? where guild_id = ? and case_id = ?", Date.now() + ms, guild, c.case_id);
  }
}
