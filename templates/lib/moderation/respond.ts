// Doing a rule's response to a message it caught: whether the person is let be, what the response comes to (first time
// forgiven, the gentle start, raid mode, camel's limits), then, in order: delete, write the case, give strikes and
// take their step, post the note, queue the DM, post (or merge) the card, and tell the bus (`moderation:case`).
// act.ts does the Discord part. The queued jobs (DMs, kicks and bans from steps, deletes Discord said wait to) are
// here too.
import type { Ctx, Embed, Row } from "camel-bots";
import { COLORS, channelMention, escapeMarkdown, fitText, hasAnyRole, userMention, type Job, type Raid } from "../core/index.ts";
import { BREAKER, DM_STALE_MS, FORGIVE_MS, GENTLE, MINORS_DELETE_AT_ONCE, NOTICE_COOLDOWN, NOTICE_MS, RAID, STAFF_PERMISSIONS } from "./config.ts";
import { CARD, DM, DONE, NOTE, RESPONSE_DOES, lengthWords, nextStepSentence, quoted, reasonFor, APPEAL } from "./copy.ts";
import { actLine, gentleUntil, rowOf, saveRow, type Server, type Rule } from "./server.ts";
import type { Found } from "./checks.ts";
import { accountMadeAt, youngerThan } from "./checks.ts";
import type { Verdict } from "./ai.ts";
import { auditReason, byChannel, deleteMessages, deletesNow, removeMember, removalsNow, tell, timeoutMember, type Refusal } from "./act.ts";
import { activeStrikes, nextStep, parseSteps, stepFor, type Step } from "./strikes.ts";
import { armSummary, describe, flaggedCount, getCase, messageLink, newCase, postCard, serverFacts, setDmOk, type Case, type CardKind, type CardNotes } from "./cases.ts";
import { messagesOf } from "./store.ts";
import type { ModCore, ModSettings } from "./settings.ts";

/** A message a rule caught, as the response needs it. */
export interface Caught {
  id: string; channel: string; user: { id: string; name: string; avatar?: string }; text: string; files: string[]; replyTo: string; at: number;
  /** A young account (younger than "New account"), and one of its first messages here. */
  young: boolean; first: boolean;
}
export interface Hit { rule: Rule; found?: Found; verdict?: Verdict; message: Caught }

/** Is this person let be: the owner, staff (by role or Discord permission), trusted or skipped roles, a bot? */
export async function letBe(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, hit: Hit, raid: Raid | null): Promise<boolean> {
  const guild = server.guild, user = hit.message.user.id;
  // In a raid, a new account that sent the raid's message isn't staff: no Discord call for it.
  if (raid && hit.message.young && hit.message.first) return false;
  if ((await serverFacts(ctx, server)).owner === user) return true;
  const member = await core.member(guild, user).catch(() => null);
  if (member?.bot) return true;
  const roles = member?.roles ?? [];
  if (hasAnyRole(roles, settings.trustedRoles) || hasAnyRole(roles, hit.rule.skipRoles)) return true;
  if (await core.isStaff(guild, user, roles)) return true;
  // Admins and moderators by Discord permission, whatever their roles (the bot reads them now).
  const permissions = await ctx.discord.memberPermissions(guild, user).catch(() => null);
  if (permissions?.some(permission => STAFF_PERMISSIONS.includes(permission))) return true;
  return hit.rule.skipNsfw && (await ageRestricted(ctx, server, hit.message.channel));
}

/** Whether a channel is age-restricted (getChannel's nsfw), kept per channel for a day. */
async function ageRestricted(ctx: Ctx, server: Server, channel: string): Promise<boolean> {
  const kept = rowOf<Record<string, [boolean, number]>>(server.rows, "nsfw", {});
  const known = kept[channel];
  if (known && known[1] > Date.now() - 86_400_000) return known[0];
  const nsfw = await ctx.discord.getChannel(channel).then(info => info.nsfw, () => false);
  const entries = Object.entries({ ...kept, [channel]: [nsfw, Date.now()] as [boolean, number] }).slice(-200);
  await saveRow(ctx, server.guild, "nsfw", Object.fromEntries(entries));
  return nsfw;
}

/** What a response comes to now. */
type Plan = { delete: boolean; strikes: number; timeoutMs: number; warned: boolean; card: CardKind | null; unsure: boolean };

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
  if (gentle || (rule.firstFree && !raid && !(await hadCase(ctx, server.guild, message.user.id, rule.id)))) return { ...plan, strikes: 0, warned: true };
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
  const plan = await planFor(ctx, server, hit, raid);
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
  if (plan.delete && refusal && refusal.why !== "busy" && refusal.why !== "rate") {
    // Not deleted: no strike or timeout; staff are asked instead, with why.
    done.push(refusal.why === "permission" ? DONE.noDelete(channelMention(message.channel)) : refusal.why === "held" ? DONE.heldBack : refusal.text);
    if (refusal.why === "permission") await core.problem(guild, "delete", `Couldn't delete a message in ${channelMention(message.channel)}. The bot needs Manage Messages there.`);
    Object.assign(plan, { delete: false, strikes: 0, timeoutMs: 0, warned: false, card: "unsure", unsure: true });
  } else if (refusal) {
    await core.queue.add(guild, "delete", [{ channel: message.channel, ids: [message.id], reason: reasonFor(rule) }], "delete");
  }
  const caseId = await newCase(ctx, guild, {
    user_id: message.user.id, user_name: message.user.name, user_avatar: message.user.avatar ?? "", kind: plan.card === "safety" ? "safety" : plan.unsure ? "unsure" : rule.id === "minors" ? "urgent" : "remove",
    rule_id: rule.id, strikes: plan.strikes, channel_id: message.channel, message_id: message.id, reply_to: message.replyTo, text: message.text,
    files: message.files.length ? JSON.stringify(message.files) : "", score: hit.verdict?.sure ?? 0, status: "open", at: message.at,
    reason: reasonFor(rule),
  });
  if (plan.delete) done.unshift(deleted?.refusal?.why === "gone" ? DONE.theyDeleted : DONE.deleted);
  if (rule.id === "scam" && plan.delete) {
    const others = (await messagesOf(ctx, guild, message.user.id, Date.now() - RAID.cleanMs)).filter(row => row.message_id !== message.id);
    if (others.length) done.push(DONE.alsoDeleted((await deleteMessages(ctx, server, byChannel(others), auditReason("Scam link", null, caseId), "scam")).deleted));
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
  if (plan.timeoutMs) {
    const longer = (await core.member(guild, message.user.id).catch(() => null))?.timedOutUntil ?? 0;
    if (longer < Date.now() + plan.timeoutMs) {
      const refused = await timeoutMember(ctx, guild, message.user, plan.timeoutMs, auditReason(reasonFor(rule), null, caseId));
      if (!refused) { timedOutUntil = Date.now() + plan.timeoutMs; done.push(step?.kind === "timeout" ? DONE.step(active, `timed out for ${lengthWords(step.ms)}`) : DONE.timedOut(lengthWords(plan.timeoutMs))); }
      else if (refused.why === "rate" || refused.why === "busy") await core.queue.add(guild, "timeout", [{ user: message.user.id, ms: plan.timeoutMs, reason: reasonFor(rule) }], "moderation");
      else {
        done.push(refused.why === "role" ? DONE.noTimeout : refused.text);
        await core.problem(guild, "timeout", "Couldn't time someone out. Drag the bot's role above your members' roles (Server Settings > Roles).");
        await saveRow(ctx, guild, "timeout_refused", Date.now());
      }
    }
  }
  if (step && step.kind !== "timeout") {
    await core.queue.add(guild, "remove", [{ user: message.user.id, name: message.user.name, action: step.kind, case: caseId, reason: `${active} strikes. The last one was for breaking the rule ${rule.name}.` }], "moderation");
    done.push(DONE.step(active, step.kind === "kick" ? "kicked" : "banned"));
  }
  if (timedOutUntil) await ctx.sql.exec("update moderation_cases set timed_out_until = ?, step = ? where guild_id = ? and case_id = ?", timedOutUntil, step ? JSON.stringify(step) : "", guild, caseId);
  const quiet = raid !== null;
  const noted = plan.delete && settings.notice && !quiet && (await notice(ctx, core, guild, hit, plan, timedOutUntil));
  const dms = settings.dm && !quiet && plan.delete && !plan.warned && (plan.strikes > 0 || plan.timeoutMs > 0) && rule.id !== "minors";
  if (dms) await queueDm(ctx, core, server, settings, caseId, hit, { strikes: active, step, timedOutUntil, steps });
  if (plan.delete || plan.unsure) done.push(DONE.told(Boolean(noted), dms));
  if (options.noCard) {
    await ctx.sql.exec("update moderation_cases set notes = ? where guild_id = ? and case_id = ?", JSON.stringify({ kind: "removal", embed: { title: CARD.removed(rule.name) } }), guild, caseId);
  } else if (plan.card && !(quiet && plan.card === "removal")) {
    const c = (await getCase(ctx, guild, caseId))!;
    const notes = await cardFor(ctx, server, hit, c, plan.card, done, { strikes: active, steps, timedOutUntil });
    await postCard(ctx, core, server, settings, c, notes, { exempt: plan.timeoutMs >= 86_400_000 });
  } else if (!plan.card && plan.delete) {
    await ctx.sql.exec("update moderation_cases set summed = 1, notes = ? where guild_id = ? and case_id = ?", JSON.stringify({ kind: "removal", embed: { title: CARD.removed(rule.name) } }), guild, caseId);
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
  const text = rule.id === "scam" && timedOutUntil ? NOTE.scam(mention) : plan.warned ? NOTE.warned(mention, reason)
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

/** The Appeal button a DM carries (it works after a ban: answering a press needs no shared server). */
export const appealRow = (guild: string, caseId: number): Row => ({ type: "row", components: [{ type: "button", customId: `moderation:appeal:${guild}:${caseId}`, label: APPEAL.button, style: "primary", modal: "moderation-appeal" }] });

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
  const dm = { embeds: [{ ...embed, color: COLORS.bad }], ...(settings.appeals !== "off" ? { components: [appealRow(server.guild, caseId)] } : {}) };
  await core.queue.add(server.guild, "dm", [{ user: message.user.id, message: dm, at: Date.now(), case: caseId }], "dm");
}

/** A removal, Unsure, safety or urgent card's embed, and what it keeps to be drawn again. */
async function cardFor(ctx: Ctx, server: Server, hit: Hit, c: Case, kind: CardKind, done: string[], facts: { strikes: number; steps: Step[]; timedOutUntil: number }): Promise<CardNotes> {
  const { rule, message, verdict, found } = hit;
  const guild = server.guild, mention = userMention(message.user.id);
  const removed = kind !== "unsure" && kind !== "safety" && kind !== "minorsHeld";
  const link = await messageLink(ctx, guild, message.channel, message.id, message.at, removed);
  const member = await ctx.discord.fetchMember(guild, message.user.id).catch(() => null);
  const flagged = await flaggedCount(ctx, guild, message.user.id);
  const strikes = facts.strikes || (await activeStrikes(ctx, guild, message.user.id, 30 * 86_400_000));
  const sure = Math.round((verdict?.sure ?? 0) * 100);
  const why = verdict ? (verdict.act ? CARD.whyAi(sure, verdict.before) : CARD.whyUnsure(sure, Math.round(actLine(rule, server) * 100)))
    : rule.id === "scam" && found ? CARD.whyScam(found.found, found.site) : CARD.whyCode(rule.name, found?.found ?? "");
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
  return { embed, kind, done, ...(removed ? {} : { link }) };
}

// ── Queued jobs ──

/** A queued job of the response's: a DM, a step's kick or ban, a delete or timeout Discord said wait to. */
export async function runJob(job: Job, ctx: Ctx, core: ModCore, server: Server): Promise<void> {
  const data = job.data as Record<string, any>;
  const guild = job.guild;
  if (job.kind === "dm") {
    if (Date.now() - Number(data.at) > DM_STALE_MS) return;
    const ok = await tell(ctx, String(data.user), data.message);
    if (data.case) {
      await setDmOk(ctx, guild, Number(data.case), ok);
      if (!ok) await noteOnCard(ctx, guild, Number(data.case), CARD.noDm);
    }
  } else if (job.kind === "remove") {
    if (removalsNow(server) >= BREAKER.queuedRemovals) throw new Error("slow down: the bot keeps its kicks and bans under camel's 20 in 10 minutes");
    const c = await getCase(ctx, guild, Number(data.case));
    const { name } = await serverFacts(ctx, server);
    const ban = data.action === "ban";
    const settings = await core.settings(guild);
    await tell(ctx, String(data.user), { embeds: [{ title: ban ? DM.banTitle(name, null) : DM.kickTitle(name), description: [ban ? "" : DM.kickAgain, DM.staffReason, quoted(String(data.reason)), ban && settings.appeals === "on" ? DM.banAppeal : ""].filter(Boolean).join("\n"), color: COLORS.bad }], ...(ban && settings.appeals === "on" && c ? { components: [appealRow(guild, c.case_id)] } : {}) });
    const refused = await removeMember(ctx, server, ban ? "ban" : "kick", { id: String(data.user), name: String(data.name) }, auditReason(String(data.reason), null, Number(data.case)), { limit: BREAKER.queuedRemovals });
    if (refused?.why === "rate" || refused?.why === "busy" || refused?.why === "held") throw new Error(`slow down: ${refused.text}`);
    if (refused && c) await noteOnCard(ctx, guild, c.case_id, refused.text);
  } else if (job.kind === "delete") {
    const { refusal } = await deleteMessages(ctx, server, new Map([[String(data.channel), data.ids as string[]]]), String(data.reason));
    if (refusal?.why === "rate" || refusal?.why === "busy") throw new Error(`slow down: ${refusal.text}`);
  } else if (job.kind === "timeout") {
    const refused = await timeoutMember(ctx, guild, { id: String(data.user), name: "them" }, Number(data.ms), String(data.reason));
    if (refused?.why === "rate" || refused?.why === "busy") throw new Error(`slow down: ${refused.text}`);
  }
}

/** Add a line to a card's Done field (a DM that didn't go, a step Discord refused). */
async function noteOnCard(ctx: Ctx, guild: string, caseId: number, line: string): Promise<void> {
  const c = await getCase(ctx, guild, caseId);
  if (!c?.card_id || !c.notes) return;
  const notes = JSON.parse(c.notes) as CardNotes;
  const fields = (notes.embed.fields ?? []).map(field => (field.name === "Done" ? { ...field, value: `${field.value} ${line}` } : field));
  notes.embed = { ...notes.embed, fields };
  await ctx.sql.exec("update moderation_cases set notes = ? where guild_id = ? and case_id = ?", JSON.stringify(notes), guild, caseId);
  try { await ctx.discord.edit(c.card_id, { embeds: [notes.embed] }, c.card_channel); } catch { /* the card may be gone */ }
}
