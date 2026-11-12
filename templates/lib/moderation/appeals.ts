// Appeals. A member's DM about a case has an Appeal button (moderation:appeal:<guild>:<case>; the DM has no server),
// which opens the appeal form. It works after a ban: answering a press, and editing the message it is on, need no
// shared server. A member still in the server (a strike or a timeout) gets a ticket when the Tickets module is in the
// bot (`tickets:open`, with Accept and Keep it on its row); otherwise, and always for kicks and bans, staff get an
// appeal card. Every member sees the answer with Check my appeal on their DM, which their appeal's reply says; one
// still in the server is told by DM too when the bot can reach them, and staff read which. Moderators are never named
// to the member. Answering an appeal and stopping a member's appeals are plain functions (answerAppeal, stopAppeals:
// see staff.ts), which take no Discord event.
import { APPEAL_QUEUED, appealStatus, markAppealSubmitted, queueAppeal, receipt, takeAppeals } from "./appeal-inbox.ts";
import type { Ctx, InteractionEvent, Row } from "camel-bots";
import { COLORS, fitText, privately, userMention, type Events } from "../core/index.ts";
import { APPEAL_DAYS, APPEALS_AS_TICKETS } from "./config.ts";
import { APPEAL, CARD, DM, REPLY, quoted } from "./copy.ts";
import { readServer, type Server } from "./server.ts";
import { alertsChannel, bannedNow, getCase, handle, liftedSince, newCase, openOnCard, refusedWords, replacedWords, ruleNameOf, serverFacts, setCaseNotes, slash, banStates, timedOut, timeoutNow, timeoutStillOn, type Case, type CardNotes } from "./cases.ts";
import { auditReason, removeMember, tell, timeoutMember } from "./act.ts";
import { undo } from "./buttons.ts";
import { mayDo } from "./exempt.ts";
import type { ModCore, ModSettings } from "./settings.ts";
import { formText, isId, mayTakeBack, notStaff, refuse, type Actor, type Result } from "./staff.ts";

interface Appeal { what: string; why: string; at: number; dm: string; gone: boolean; ticket?: number; ticketChannel?: string; answer?: "accepted" | "kept"; note?: string; unbanned?: boolean }

const appealOf = (c: Case): Appeal | null => (c.appeal ? (JSON.parse(c.appeal) as Appeal) : null);
const goneKinds = ["kick", "ban"];

async function saveAppeal(ctx: Ctx, c: Case, appeal: Appeal): Promise<void> {
  await appealStatus(ctx, c.guild_id, c.case_id, appeal.answer
    ? `Your appeal was ${appeal.answer === "accepted" ? "accepted" : "kept"}.${appeal.note ? ` ${appeal.note}` : ""}`
    : "Your appeal is waiting for the server's staff to review it.");
  await ctx.sql.exec("update moderation_cases set appeal = ? where guild_id = ? and case_id = ?", JSON.stringify(appeal), c.guild_id, c.case_id);
}

/** The member's Appeal form, submitted from their DM: checked, then a ticket or an appeal card. */
export async function submitAppeal(event: InteractionEvent, ctx: Ctx, core: ModCore, guild: string, caseId: number): Promise<void> {
  if (core.storage === "server" && !event.guild) {
    const text = await queueAppeal(ctx, guild, caseId, event);
    await ctx.reply({ ...privately(text), ...(text === APPEAL.already ? {} : { components: [checkRow(guild, caseId)] }) });
    // The DM they pressed Appeal on keeps Check my appeal, as the reply (gone when the DM reloads) has it.
    if (text === APPEAL_QUEUED) await keepCheck(event, ctx, guild, caseId, event.at ?? Date.now());
    return;
  }
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const { name } = await serverFacts(ctx, server);
  const c = await getCase(ctx, guild, caseId);
  const blocked = await ctx.sql.query<{ n: number }>("select no_appeals as n from moderation_members where guild_id = ? and user_id = ?", guild, event.user.id);
  // With "no appeals for bans", the case's own ban counts: itself, or the ban its strike's step made (whichever DM they press Appeal on).
  const own = JSON.stringify([c?.case_id, (JSON.parse(c?.notes || "{}") as CardNotes).ban]);
  const [after] = settings.appeals === "nobans" ? await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_cases where guild_id = ? and user_id = ? and kind = 'ban' and status = 'right' and case_id in (select value from json_each(?))", guild, event.user.id, own) : [];
  const banned = (after?.n ?? 0) > 0;
  const refusal = !c || c.user_id !== event.user.id ? "That isn't your case."
    : settings.appeals === "off" ? APPEAL.off(name)
      : banned ? APPEAL.noBans(name)
        : c.status === "undone" || c.status === "accepted" ? APPEAL.undone
          : c.appeal ? APPEAL.already
            : c.at < Date.now() - APPEAL_DAYS * 86_400_000 ? APPEAL.tooOld
              : blocked[0]?.n ? APPEAL.blocked(name) : null;
  if (refusal || !c) return void (await ctx.reply(privately(refusal ?? APPEAL.undone)));
  const appeal: Appeal = { what: fitText(event.fields?.what ?? "", 1000), why: fitText(event.fields?.why ?? "", 500), at: event.at ?? Date.now(), dm: event.message?.id ?? "", gone: goneKinds.includes(c.kind) };
  await saveAppeal(ctx, c, appeal);
  if (!appeal.gone && APPEALS_AS_TICKETS) {
    const ticket = await deliverAppeal(ctx, core, c, appeal, event.user.name, name);
    // The form is answered too (the DM says the same): where their ticket is.
    if (ticket) {
      await ctx.reply(privately(APPEAL.ticket(name, `<#${ticket}>`)));
      return void (await keepCheck(event, ctx, guild, caseId, appeal.at));
    }
  }
  await postAppealCard(ctx, core, server, settings, { ...c, appeal: JSON.stringify(appeal) }, appeal);
  await ctx.reply(privately(APPEAL.sent(name)));
  await keepCheck(event, ctx, guild, caseId, appeal.at);
}

/**
 * Every appeal's DM keeps Check my appeal, where its answer is read whatever else tells them (a DM, a ticket): its
 * Appeal button becomes Check my appeal, only once the appeal is delivered and answered (Discord's edit can't be undone).
 */
async function keepCheck(event: InteractionEvent, ctx: Ctx, guild: string, caseId: number, at: number): Promise<void> {
  if (event.message) await ctx.discord.edit(event.message.id, { content: APPEAL.sentLine(at), components: [checkRow(guild, caseId)] }).catch(() => undefined);
}

const checkRow = (guild: string, caseId: number): Row => ({ type: "row", components: [{ type: "button", customId: `moderation:check:${guild}:${caseId}`, label: APPEAL.check, style: "secondary" }] });
const answerRow = (c: Case): Row => ({ type: "row", components: [
  { type: "button", customId: `moderation:acc:${c.case_id}`, label: "Accept", style: "success", modal: "moderation-answer" },
  { type: "button", customId: `moderation:keep:${c.case_id}`, label: "Keep it", style: "danger", modal: "moderation-answer" },
] });

/** What happened, in one line: "Removed for Be respectful. Strike 2. Decided by the bot." */
function whatHappened(c: Case): string {
  if (!c.by_id && goneKinds.includes(c.kind)) return `${c.kind === "ban" ? "Banned" : "Kicked"} by the bot. ${c.reason}`.trim();
  if (!c.by_id) return `Removed for ${ruleNameOf(c)}.${c.strikes ? ` ${c.strikes === 2 ? "2 strikes" : "A strike"}.` : ""}`;
  const words: Record<string, string> = { warn: "A strike from staff.", timeout: "Timed out by staff.", kick: "Kicked by staff.", ban: "Banned by staff." };
  return `${words[c.kind] ?? "A staff action."}${c.reason ? ` They said '${fitText(c.reason, 200)}'.` : ""}`;
}

/**
 * The seam to tickets: an appeal ticket for a member still in the server (tickets.md 5.9). The ticket's channel when
 * tickets opened one; null (refused, or no Tickets module) and the appeal card is posted instead.
 */
export async function deliverAppeal(ctx: Ctx, core: ModCore, c: Case, appeal: Appeal, name: string, server: string): Promise<string | null> {
  const [result] = await core.emit("tickets:open", {
    guild: c.guild_id, user: { id: c.user_id, name }, type: "appeal", from: "moderation", ref: `case:${c.case_id}`, heading: "Their appeal",
    answers: [{ label: "What happened?", value: appeal.what || "…" }, ...(appeal.why ? [{ label: "Why should staff change it?", value: appeal.why }] : [])],
    lines: [`${whatHappened(c)} Decided by ${c.by_id ? "staff" : "the bot"}.`], rows: [answerRow(c)], answer: false,
  });
  if (!result || !("opened" in result)) return null;
  await saveAppeal(ctx, c, { ...appeal, ticket: result.opened.number, ticketChannel: result.opened.channel });
  await tell(ctx, c.user_id, { content: APPEAL.ticket(server, `<#${result.opened.channel}>`), components: [checkRow(c.guild_id, c.case_id)] });
  return result.opened.channel;
}

async function postAppealCard(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, c: Case, appeal: Appeal): Promise<void> {
  const embed = {
    title: `Appeal · case ${c.case_id} · ${c.user_name}`, color: COLORS.brand,
    fields: [
      { name: "What happened", value: whatHappened(c) },
      { name: "Decided by", value: c.by_id ? userMention(c.by_id) : "The bot", inline: true },
      { name: "Their words", value: quoted([appeal.what, appeal.why].filter(Boolean).join("\n\n")) },
    ],
    footer: { text: CARD.footer(c.case_id, c.user_id) },
  };
  const channel = settings.appealChannel ?? (await alertsChannel(ctx, core, server, settings));
  const rows: Row[] = [answerRow(c), { type: "row", components: [
    { type: "button", customId: `moderation:hist:${c.user_id}`, label: "History", style: "secondary" },
    { type: "button", customId: `moderation:noappeal:${c.user_id}`, label: "Stop their appeals", style: "secondary" },
  ] }];
  const sent = await core.post({ guild: server.guild, channel, purpose: "appeals" }, { embeds: [embed], components: rows });
  if (sent.ok) await setCaseNotes(ctx, server.guild, c.case_id, { ...((c.notes ? JSON.parse(c.notes) : {}) as CardNotes), appealCard: sent.id, appealChannel: channel });
}

/** An appeal card, answered: grey, who answered and what the member was told, and no buttons. */
const answeredCard = (c: Case, accept: boolean, line: string) => ({ embeds: [{ title: `${accept ? CARD.handled.accepted : CARD.handled.kept} Appeal · case ${c.case_id} · ${c.user_name}`, color: COLORS.muted, description: line }], components: [] });

/**
 * The staff's appeal card drawn answered, from where its case says it is: for an answer that didn't come from the
 * card, so has no press to go by. Quiet when the card is gone; nothing to draw when the appeal went to a ticket.
 */
async function markAppealCard(ctx: Ctx, c: Case, accept: boolean, line: string): Promise<void> {
  const notes = JSON.parse(c.notes || "{}") as Partial<CardNotes>;
  if (!notes.appealCard) return;
  try { await ctx.discord.edit(notes.appealCard, answeredCard(c, accept, line), notes.appealChannel || undefined); }
  catch (error) { console.log(`[moderation] couldn't edit appeal card ${notes.appealCard}: ${(error as Error).message}`); }
}

/**
 * Answer an appeal, Accept or Keep it: undo or keep, tell them (with `note`, a few words for them), and close the
 * ticket. `pressed`: the message the answer's button was on, an appeal card or a ticket's row; without one (no press
 * asked), the appeal card kept on the case is drawn answered.
 */
export async function answerAppeal(ctx: Ctx, core: ModCore, guild: string, by: Actor, caseId: number, accept: boolean, words = "", pressed?: string): Promise<Result> {
  const stop = await notStaff(ctx, core, guild, by.id);
  if (stop) return stop;
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const c = await getCase(ctx, guild, caseId);
  const appeal = c && appealOf(c);
  if (!c || !appeal) return refuse("gone", "That appeal is gone.");
  if (appeal.answer) return refuse("handled", CARD.already(c.handled_by ? userMention(c.handled_by) : "someone"));
  // A case undone since (its card's Undo, Put one back) leaves the appeal nothing to answer: Keep it would tell them
  // the opposite of the truth, and Accept would take back nothing.
  if (!openOnCard(c)) return refuse("handled", REPLY.appealUndone);
  const note = formText(words, 500);
  // A ban's case (a ban, or a strike whose step banned them) takes the answerer's own Ban Members, as the card's Ban
  // does, whether or not that ban still stands: asked first, so nothing is half done and the appeal isn't used up. A
  // ban a newer ban or unban replaced is that case's: Accept is refused, so they're never told "accepted" while banned
  // (in words that follow what replaced it: replacedWords). So is a strike's whose step's ban had its own appeal kept: that ban stays, and the strike's Accept doesn't lift it.
  // A ban's own appeal once they were unbanned (anyone's unban, or its time's end) is the exception: what it asked for
  // has happened, so Accept closes it, lifting nothing, and no appeal waits for good (`closes`, liftedSince).
  const ban = (await banStates(ctx, guild, [c]))(c), closes = liftedSince(c, ban);
  if (accept && ban && !(await mayDo(ctx, server, by.id, "ban"))) return refuse("permission", REPLY.noPermission("Ban Members", "unban"));
  if (accept && ban?.replaced && !closes) return refuse("handled", replacedWords(core, ban));
  if (accept && ban?.kept) return refuse("handled", REPLY.banKept(slash(core, "unban")));
  // Keep it on a ban's own appeal once they were unbanned keeps nothing: refused, so they're never told "kept their
  // decision" while unbanned.
  if (!accept && closes) return refuse("handled", REPLY.nothingToKeep);
  // Lifting a timeout takes Timeout Members, as setting one does; and only the case's own is lifted (one changed since stays).
  if (accept && c.kind === "timeout" && !(await mayDo(ctx, server, by.id, "timeout"))) return refuse("permission", REPLY.noPermission("Timeout Members", "lift a timeout"));
  // Then who it is about: never their own case, and only below them (as giving it was).
  const theirs = accept ? await mayTakeBack(core, guild, by.id, c.user_id, "accept appeals of") : null;
  if (theirs) return theirs;
  // Whether its timeout is still theirs is read before anything changes: unread, the appeal waits (none lifted blind).
  const now = accept && c.kind !== "ban" && c.kind !== "kick" && timedOut(c) ? await timeoutNow(core, guild, c.user_id) : {};
  if (!now) return refuse("discord", REPLY.noAnswer);
  const lift = accept && c.kind === "timeout" && timeoutStillOn(c, now);
  let done: Awaited<ReturnType<typeof undo>> = null, liftedNow = false;
  // The ban a strike's step made is lifted first too, so an unban Discord refuses leaves the appeal unanswered.
  const stepBan = accept && c.kind !== "ban" && ban?.standing ? ban.id : 0;
  if (accept) {
    const who = { id: c.user_id, name: c.user_name }, reason = auditReason("Appeal accepted", by.name, c.case_id);
    const refused = c.kind === "ban" ? closes ? null : await removeMember(ctx, server, "unban", who, reason) : lift ? await timeoutMember(ctx, guild, who, 0, reason)
      : stepBan ? await removeMember(ctx, server, "unban", who, auditReason("Appeal accepted", by.name, stepBan)) : null;
    // Discord wouldn't (a member already out is as good): nothing is answered yet, and Accept works again. A timeout the
    // bot's role isn't above can't be lifted any more than set: said as the lift.
    if (refused && refused.why === "role" && lift) return refuse("bot", REPLY.cantLift(c.user_name || "them"));
    if (refused && refused.why !== "gone") return refuse("discord", refusedWords(refused, "Press Accept again in a minute."));
    // What the member is told follows what happened: a lift Discord answered "not a member" (a banned member never is)
    // lifted nothing.
    liftedNow = lift && !refused;
    // A timed ban's timer goes with it, as Undo's does (undoStaff): it is this ban's, as a newer one is refused above.
    if (c.kind === "ban") await core.timers.cancel({ guild, kind: "unban", key: c.user_id });
    if (stepBan) await handle(ctx, guild, [stepBan], ["right"], "accepted", by.id);
    if (c.kind !== "ban" && c.kind !== "kick") done = await undo(ctx, core, server, settings, c, by, { learns: !c.by_id, merged: false, to: "accepted", timeout: now });
    else await handle(ctx, guild, [c.case_id], ["open", "right"], "accepted", by.id);
  } else await handle(ctx, guild, [c.case_id], ["open", "right"], "kept", by.id);
  const answered: Appeal = { ...appeal, answer: accept ? "accepted" : "kept", note, ...(done?.unbanned || stepBan ? { unbanned: true } : {}) };
  await saveAppeal(ctx, c, answered);
  const { name } = await serverFacts(ctx, server);
  const banned = accept && (await banStands(ctx, core, guild, c.user_id));
  const answer = answerText(c, accept, note, name, answered.unbanned, (c.kind === "timeout" || timedOut(c)) && !(liftedNow || done?.lifted), banned);
  await appealStatus(ctx, guild, caseId, answer, true);
  let told = APPEAL.toldCheck;
  if (!appeal.gone) {
    // Told now, so whether a ban of theirs stands (one the answer didn't lift) is read now: never "Good news" while banned.
    told = (await tell(ctx, c.user_id, answer)) ? APPEAL.toldDm : APPEAL.toldNot;
  }
  if (appeal.ticket) await core.emit("tickets:close", { guild, number: appeal.ticket, by: by.id, reason: note || (accept ? "Appeal accepted" : "Appeal kept"), outcome: accept ? "Accepted" : "Kept" });
  // An appeal Accept only closed lifted nothing: staff read why (they were unbanned since).
  const closed = accept && closes ? ban?.lifted === "time" ? REPLY.closesEnded : REPLY.closesUnbanned : "";
  const line = fitText([[`${accept ? "Accepted" : "Kept"} by ${userMention(by.id)}.`, closed, told].filter(Boolean).join(" "), ...(done?.lost ?? [])].join("\n"), 1900);
  if (pressed === undefined) await markAppealCard(ctx, c, accept, line);
  // Only its own appeal card is edited (Accept on a ticket's row is on tickets' card).
  else if (pressed && (JSON.parse(c.notes || "{}") as CardNotes).appealCard === pressed) await ctx.discord.edit(pressed, answeredCard(c, accept, line)).catch(() => undefined);
  return { ok: true, text: line };
}

/**
 * What the member is told of the answer (moderators unnamed). `timeoutStays`: a timeout that wasn't lifted (it ended,
 * changed since, or Discord refused), so the answer says nothing of one. `banned`: a ban of theirs stands now, so an
 * accepted appeal says plainly what staff took back (only what was: a kick, or a timeout that stayed, was taken back on
 * their record) and that they stay banned: never "accepted", never "Good news", never "join again".
 */
function answerText(c: Case, accept: boolean, note: string, server: string, unbanned = false, timeoutStays = false, banned = false): string {
  const what = c.kind === "ban" ? APPEAL.acceptedWhat.ban : c.kind === "kick" ? APPEAL.acceptedWhat.kick : timeoutStays ? "" : c.timed_out_until > Date.now() || c.kind === "timeout" ? APPEAL.acceptedWhat.timeout : APPEAL.acceptedWhat.strike;
  const taken = c.kind === "timeout" && timeoutStays ? APPEAL.takenBack.timeoutStays
    : c.kind === "ban" || c.kind === "kick" || c.kind === "timeout" ? APPEAL.takenBack[c.kind] : APPEAL.takenBack.strike;
  const head = !accept ? APPEAL.kept(server) : banned ? APPEAL.acceptedBanned(server, taken, c.kind === "ban" || unbanned)
    : [APPEAL.accepted(server), what, unbanned ? APPEAL.acceptedWhat.ban : ""].filter(Boolean).join(" ");
  return note ? `${head}\n${DM.theySaid}\n${quoted(note)}` : head;
}

/**
 * Whether a ban of theirs stands here now, for the member's words: bannedNow (the read the page's Accept line for a kick
 * makes too), unless they're in the server, as nobody banned is. A timed ban that ended on a bot from before version 20
 * wrote no case, so it still reads as standing: the member is read once, only to clear it, and a failed read keeps it.
 */
async function banStands(ctx: Ctx, core: ModCore, guild: string, user: string): Promise<boolean> {
  if (!(await bannedNow(ctx, guild, [user])).has(user)) return false;
  return !(await core.member(guild, user).catch(() => null));
}

/** Check my appeal (the member's press on their DM): where it stands, privately, and the DM edited to match. */
export async function checkAppeal(event: InteractionEvent, ctx: Ctx, core: ModCore, guild: string, caseId: number): Promise<void> {
  if (core.storage === "server" && !event.guild) {
    const shared = await receipt(ctx, guild, caseId, event.user.id, true);
    const status = shared?.status ?? "Your appeal is waiting for the server to receive it.";
    // A DM cannot inspect the server database. Present the answer as a historical receipt,
    // never as a fresh claim that the member is still unbanned or their timeout is lifted.
    await ctx.reply(privately(shared ? shared.answered
      ? `Recorded staff answer. Later bans or timeouts may have changed your access.\n\n${status}`
      : status : "That appeal is gone."));
    return;
  }
  const c = await getCase(ctx, guild, caseId);
  const appeal = c && c.user_id === event.user.id ? appealOf(c) : null;
  if (!c || !appeal) return void (await ctx.reply(privately("That appeal is gone.")));
  const { name } = await serverFacts(ctx, await readServer(ctx, guild));
  // An accepted appeal (a kick's or a ban's answer is read only here) is "Good news" only while no ban of theirs stands:
  // a ban since (theirs again, or Discord's) is read at the press.
  const banned = appeal.answer === "accepted" && (await banStands(ctx, core, guild, c.user_id));
  const text = appeal.answer ? answerText(c, appeal.answer === "accepted", appeal.note ?? "", name, appeal.unbanned, false, banned) : APPEAL.waiting;
  if (appeal.answer && event.message) await ctx.discord.edit(event.message.id, { content: fitText(text, 2000), components: [] }).catch(() => undefined);
  await ctx.reply(privately(text));
}

/**
 * An appeal's ticket closed with no answer (tickets:closed, from Tickets): the appeal keeps the ticket's number and
 * drops its channel, so the page answers it, as it does an older appeal (whose channel was never kept).
 */
export async function appealTicketClosed(ctx: Ctx, data: Events["tickets:closed"]): Promise<void> {
  const ref = data.ticket.from === "moderation" ? /^case:(\d+)$/.exec(data.ticket.ref ?? "") : null;
  const c = ref ? await getCase(ctx, data.guild, Number(ref[1])) : null;
  const appeal = c && appealOf(c);
  if (!c || !appeal || appeal.answer || appeal.ticket !== data.ticket.number || !appeal.ticketChannel) return;
  const kept: Appeal = { ...appeal };
  delete kept.ticketChannel;
  await saveAppeal(ctx, c, kept);
}

/** Stop their appeals (harassment): later ones are refused. Who it is about asks what Allow appeals asks: not one's own, and only below. */
export async function stopAppeals(ctx: Ctx, core: ModCore, guild: string, by: Actor, member: string): Promise<Result> {
  const stop = await notStaff(ctx, core, guild, by.id);
  if (stop) return stop;
  if (!isId(member)) return refuse("nothing", "");
  const theirs = await mayTakeBack(core, guild, by.id, member, "stop appeals of");
  if (theirs) return theirs;
  await ctx.sql.exec("insert into moderation_members (guild_id, user_id, first_seen, no_appeals) values (?, ?, ?, 1) on conflict (guild_id, user_id) do update set no_appeals = 1", guild, member, Date.now());
  return { ok: true, text: "Their appeals will be refused from now on." };
}

/** Let a member appeal again, with a case saying who allowed it. */
export async function allowAppeals(ctx: Ctx, core: ModCore, guild: string, actor: Actor, member: string): Promise<Result> {
  const stop = await notStaff(ctx, core, guild, actor.id);
  if (stop) return stop;
  if (!isId(member)) return refuse("nothing", "");
  const theirs = await mayTakeBack(core, guild, actor.id, member, "allow appeals of");
  if (theirs) return theirs;
  const { changes } = await ctx.sql.exec("update moderation_members set no_appeals = 0 where guild_id = ? and user_id = ? and no_appeals = 1", guild, member);
  if (!changes) return refuse("nothing", "");
  const [named] = await ctx.sql.query<{ user_name: string }>(
    "select user_name from moderation_cases where guild_id = ? and user_id = ? and user_name != '' order by case_id desc limit 1", guild, member);
  await newCase(ctx, guild, { user_id: member, user_name: named?.user_name ?? "", kind: "allowappeals", by_id: actor.id, by_name: actor.name, status: "right" }, core);
  return { ok: true, text: "They can appeal again." };
}

/** The server's alarm imports a DM request, using the same permission and case checks as the old flow. */
export async function receiveAppeals(ctx: Ctx, core: ModCore, guild: string): Promise<void> {
  await takeAppeals(ctx, guild, async (id, pending) => {
    const reply = (async (message: Parameters<Ctx["reply"]>[0]) => {
      const text = typeof message === "string" ? message : message.content;
      if (text) await appealStatus(ctx, guild, id, text);
      await tell(ctx, pending.user.id, { content: text ?? "", components: [checkRow(guild, id)] });
      return { id: null };
    }) as Ctx["reply"];
    const event = { guild, at: pending.at, user: pending.user, fields: pending.fields } as InteractionEvent;
    await submitAppeal(event, { ...ctx, reply }, core, guild, id);
    if ((await getCase(ctx, guild, id))?.appeal) await markAppealSubmitted(ctx, guild, id);
  });
}
