// The cards' buttons and forms. Buttons have no `requires`, so every press checks mayPress (a staff role, the owner,
// or Discord's own moderator permissions: an admin whose role was never added in /setup); Time out, Kick and Ban also need the presser's own Discord permission for it (memberPermissions) and
// mayActOn. Undo puts the message back (an embed with their name, picture and words, marked "put back by staff"),
// removes the strike and the bot's timeout, says sorry, and makes an AI rule a little less strict here (bounded, and
// never the safety rules). Right call, It's fine and Remove it move the rule's line a little too.
// Answering a flag, removing what one flagged, Undo and acting on a member are plain functions (answerFlag,
// removeFlagged, undoCase, actOnMember: see staff.ts), which make those checks themselves and take no Discord event;
// cardButton only calls them and shows their answer.
import type { Ctx, InteractionEvent } from "camel-bots";
import { COLORS, channelMention, escapeMarkdown, fitText, privately, userMention } from "../core/index.ts";
import { CASE_TEXT_DAYS, LEARN, NEVER_LEARNS, PINGS_MAX } from "./config.ts";
import { CARD, DM, PINGS, REPLY } from "./copy.ts";
import { pingList, readServer, saveRow, saveRule, type Rule, type Server } from "./server.ts";
import { auditReason, deleteMessages, orNull } from "./act.ts";
import { cardCases, dropCase, getCase, handle, liftOwnTimeout, liftStepBan, markCard, noteOnCard, openOnCard, replacedWords, serverFacts, setCaseNotes, banStates, timedOut, timeoutNow, type Case, type CardKind, type CardNotes, type TimeoutNow } from "./cases.ts";
import { cachedMessages } from "./store.ts";
import { blockedWords, findInvite, findLink, findWord, listOf } from "./checks.ts";
import { mayDo } from "./exempt.ts";
import { refusalWords, respond } from "./respond.ts";
import { MAX_TIMEOUT, addNote, historyCard, removeStrike, staffAct, undoStaff, type StaffAction } from "./commands.ts";
import type { ModCore, ModSettings } from "./settings.ts";
import { formText, isId, mayActOnNow, mayTakeBack, notStaff, refuse, type Actor, type Result } from "./staff.ts";

/** A rule learning from staff: its line moved (bounded), and an example the second look reads ("Not like this"). */
export async function learn(ctx: Ctx, server: Server, rule: Rule | undefined, move: number, example?: { text: string; by: string; byName: string }): Promise<boolean> {
  if (!rule || rule.kind !== "ai" || NEVER_LEARNS.includes(rule.id)) return false;
  const nudge = Math.round(Math.min(LEARN.most, Math.max(LEARN.least, rule.nudge + move)) * 100) / 100;
  const text = example ? fitText(example.text.replace(/<[@#][!&]?\d+>|https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim(), LEARN.exampleChars) : "";
  const examples = text ? [...rule.examples, { text, by: example!.by, byName: example!.byName, at: Date.now() }].slice(-LEARN.examples) : rule.examples;
  await saveRule(ctx, server, rule.id, { nudge, examples });
  return true;
}

/**
 * Undo a case (a card's Undo, Put one back, an accepted appeal) and the cases merged into its card: their strikes and
 * the bot's timeouts gone, the message put back, an apology queued, and (`learns`) the rule taught. Null when someone
 * handled it first; `lost` lists the texts that couldn't go back, for staff.
 */
export async function undo(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, c: Case, by: { id: string; name: string }, options: { learns: boolean; merged: boolean; to?: string; timeout: TimeoutNow; most?: number }): Promise<{ back: boolean; struck: boolean; lifted: boolean; unbanned: boolean; learned: boolean; lost: string[] } | null> {
  // A case merged onto a card: the card's own case and all of its cases (its first `most`, oldest first), whichever of
  // their buttons was pressed. Only those still open on it: one put back alone, or whose appeal was kept or accepted,
  // stays as it is (never posted twice).
  const cases = (options.merged ? (await cardCases(ctx, server.guild, c.card_case || c.case_id)).slice(0, options.most) : [c]).filter(openOnCard);
  if (!cases.length || !(await handle(ctx, server.guild, cases.map(one => one.case_id), ["open", "right"], options.to ?? "undone", by.id))) return null;
  const { name } = await serverFacts(ctx, server);
  const done = { back: false, struck: false, lifted: false, unbanned: false, learned: false, lost: [] as string[] };
  for (const one of cases) {
    // Only what was true is said: a strike given, a timeout the bot set, a message put back, a ban its step made.
    done.struck ||= one.strikes > 0 && !one.cleared;
    const lift = await liftOwnTimeout(ctx, core, server, one, by, options.timeout);
    if (lift === true) done.lifted = true;
    else if (lift) done.lost.push(lift);
    const lifted = await liftStepBan(ctx, core, server, one, by, options.to ?? "undone");
    if (typeof lifted === "string") done.lost.push(lifted); else done.unbanned ||= lifted;
    const back = await putBack(ctx, one);
    done.back ||= back === true;
    if (typeof back === "string") done.lost.push(back);
    done.lost.push(...(await putBackSwept(ctx, one)));
    if (options.learns && !one.by_id) done.learned = (await learn(ctx, server, server.rules.find(rule => rule.id === one.rule_id), LEARN.undo, { text: one.text, by: by.id, byName: by.name })) || done.learned;
  }
  // One apology for the card, with all it did (a card of several removals is one member).
  if (settings.dm && options.to !== "accepted" && cases.some(one => one.kind === "remove" || one.kind === "urgent")) {
    await core.queue.add(server.guild, "dm", [{ user: c.user_id, message: DM.undone(name, done), at: Date.now(), case: c.case_id }], "dm");
  }
  return done;
}

/**
 * Put a removed message back in its channel as the bot's embed: their name, picture and words, marked "put back by
 * staff" (no bot can post as someone else). True when it went; the text for staff when the channel refused it.
 */
async function putBack(ctx: Ctx, c: Case): Promise<boolean | string> {
  if (c.rule_id === "minors" || !c.text || c.kind !== "remove" || c.at < Date.now() - CASE_TEXT_DAYS * 86_400_000) return false;
  const files = c.files ? (JSON.parse(c.files) as string[]) : [];
  const link = c.reply_to ? `https://discord.com/channels/${c.guild_id}/${c.channel_id}/${c.reply_to}` : "";
  try {
    await ctx.discord.send(c.channel_id, { embeds: [{
      title: fitText(c.user_name || "A member", 256), color: COLORS.muted, ...(c.user_avatar ? { thumbnail: { url: c.user_avatar } } : {}),
      description: [link ? CARD.replyingTo(link) : "", c.text, files.length ? CARD.fileGone(files) : "", CARD.putBackSent(c.at)].filter(Boolean).join("\n"),
      footer: { text: CARD.putBackFooter },
    }] });
    return true;
  } catch {
    return CARD.putBackFailed(channelMention(c.channel_id), c.text);
  }
}

/** The other messages a scam's cleanup took (their ids are in the case's card notes), put back as the scam message is. The texts that couldn't go back. */
async function putBackSwept(ctx: Ctx, c: Case): Promise<string[]> {
  const swept = c.notes ? (JSON.parse(c.notes) as CardNotes).swept ?? [] : [];
  const lost: string[] = [];
  for (const row of swept.length ? await cachedMessages(ctx, c.guild_id, swept) : []) {
    const result = await putBack(ctx, { ...c, kind: "remove", rule_id: "", channel_id: row.channel_id, text: row.text, at: row.at, reply_to: row.reply_to, files: row.files });
    if (typeof result === "string") lost.push(result);
  }
  return lost;
}

/** The answers that only mark a case and its card: the cards that offer it, the status it takes, how the rule learns, what the card and presser read. */
const ANSWERS: Readonly<Record<string, { on: CardKind[]; from: string[]; to: string; learn: number; prefix: string; rows?: "right"; reply: string }>> = {
  right: { on: ["removal", "urgent"], from: ["open"], to: "right", learn: LEARN.right, prefix: CARD.handled.right, rows: "right", reply: "Thanks. The bot will keep doing this." },
  fine: { on: ["unsure"], from: ["open"], to: "dismissed", learn: LEARN.fine, prefix: CARD.handled.dismissed, reply: "Left as it is." },
  joke: { on: ["safety"], from: ["open"], to: "dismissed", learn: 0, prefix: CARD.handled.dismissed, reply: "Left as it is." },
  onit: { on: ["safety"], from: ["open"], to: "onit", learn: 0, prefix: CARD.handled.onIt, reply: "Thanks for checking on them." },
};

const GONE = "That case is gone.";
const already = (c: Case) => CARD.already(c.handled_by ? userMention(c.handled_by) : "someone");
/** The kind of card a case has (kept on it when its card went into the summary too): what can be answered or undone on it. */
const kindOf = (c: Case) => (JSON.parse(c.notes || "{}") as Partial<CardNotes>).kind;

/**
 * Answer a flag without touching the member: "right" (Right call, a removal's card), "fine" (It's fine, an Unsure
 * card), "onit" and "joke" (a safety card). The case and those merged onto its card are marked, the rule learns, and
 * the card is drawn handled. A case whose card has no such button is refused without words.
 */
export async function answerFlag(ctx: Ctx, core: ModCore, guild: string, actor: Actor, caseId: number, answer: string): Promise<Result> {
  const stop = await notStaff(ctx, core, guild, actor.id);
  if (stop) return stop;
  const server = await readServer(ctx, guild);
  const c = await getCase(ctx, guild, caseId);
  if (!c) return refuse("gone", GONE);
  const simple = ANSWERS[answer];
  if (!simple?.on?.includes(kindOf(c)!)) return refuse("nothing", "");
  // Saying the bot was right or wrong about one's own message, or closing a Check on them flag about oneself, is no
  // one's own call (as every take-back: staff.ts).
  if (c.user_id === actor.id) return refuse("target", REPLY.ownCase);
  const onCard = (await cardCases(ctx, guild, c.card_case || c.case_id)).map(one => one.case_id);
  if (!(await handle(ctx, guild, onCard, simple.from, simple.to, actor.id))) return refuse("handled", already(c));
  if (simple.learn) await learn(ctx, server, server.rules.find(found => found.id === c.rule_id), simple.learn);
  await markCard(ctx, c, simple.prefix, CARD.handledBy(userMention(actor.id), Date.now()), simple.rows);
  return { ok: true, text: simple.reply };
}

/**
 * Remove it, Delete only and Delete it. `only`: delete the message and nothing else. An Unsure card offers both, a
 * held Protect minors card only the delete; a case whose card has neither is refused without words.
 */
export async function removeFlagged(ctx: Ctx, core: ModCore, guild: string, actor: Actor, caseId: number, only = false): Promise<Result> {
  const stop = await notStaff(ctx, core, guild, actor.id);
  if (stop) return stop;
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const c = await getCase(ctx, guild, caseId);
  if (!c) return refuse("gone", GONE);
  const kind = kindOf(c);
  if (kind !== "unsure" && !(kind === "minorsHeld" && only)) return refuse("nothing", "");
  if (c.user_id === actor.id) return refuse("target", REPLY.ownCase);
  const handled = CARD.handledBy(userMention(actor.id), Date.now());
  const rule = server.rules.find(found => found.id === c.rule_id);
  // The rule's response (its strike, timeout or step) is the bot's, as the server's rule, but staff pick it: only for a
  // member below them, as their own Time out is (someone promoted since the flag isn't).
  if (!only && rule) {
    const refused = await mayActOnNow(core, guild, actor.id, c.user_id, "act on");
    if (refused) return refused;
  }
  // A right call, then the rule's response or the delete. Claimed first, so a second call finds it handled. If Discord
  // then refuses the delete, the case is open again and the caller is told why: nothing is marked deleted that wasn't.
  if (!(await handle(ctx, guild, [c.case_id], ["open"], "right", actor.id))) return refuse("handled", already(c));
  const reopen = async (why: string) => { await handle(ctx, guild, [c.case_id], ["right"], "open", ""); return refuse("discord", why); };
  let [said, prefix, line] = ["Deleted.", CARD.handled.deleted, handled];
  if (only || !rule) {
    const sent = await deleteMessages(ctx, server, new Map([[c.channel_id, [c.message_id]]]), auditReason("Deleted by staff", actor.name, c.case_id), c.rule_id === "minors" ? "scam" : "normal");
    if (!sent.done.has(c.message_id) && sent.refusal) return reopen(refusalWords(sent.refusal, c.channel_id));
  } else {
    const message = { id: c.message_id, channel: c.channel_id, user: { id: c.user_id, name: c.user_name, ...(c.user_avatar ? { avatar: c.user_avatar } : {}) }, text: c.text, files: c.files ? JSON.parse(c.files) as string[] : [], replyTo: c.reply_to, at: c.at, young: false, first: false };
    const forced = { ...rule, response: rule.response === "watch" ? "strike" as const : rule.response, firstFree: false };
    const done = await respond(ctx, core, server, settings, { rule: forced, message, verdict: { rule: forced, sure: c.score, act: true, before: 0 } }, null, undefined, { noCard: true });
    if (!done.deleted) {
      await dropCase(ctx, guild, done.caseId);
      return reopen(done.done.join(" ") || "Couldn't remove it.");
    }
    // Its removal is staff's call, made as it is made: a right call by the presser, so nothing new waits in Needs a
    // look (it has no card to answer either) and the rule learns once, below.
    await handle(ctx, guild, [done.caseId], ["open"], "right", actor.id);
    [said, prefix, line] = [done.done.join(" ") || "Removed.", CARD.handled.removed, `${handled} ${done.done.join(" ")}`];
  }
  if (c.kind === "unsure") await learn(ctx, server, rule, LEARN.right);
  await markCard(ctx, c, prefix, line);
  return { ok: true, text: said };
}

/**
 * Undo a case, as its card's Undo does. A strike, timeout or ban from staff: undoStaff. Something the bot removed:
 * undo, with the cases merged onto its card (`alone`: only this one, as Put one back), and `allow` is the button to
 * offer next ("Allow this word"). `most`: how many cases the card had when a page's window counted them; merges only
 * add newer ones, so it takes back those alone, oldest first (the case pressed always among them), and `left` says how
 * many merged since stay as they are. Any other case has no Undo on its card and none here (refused without words).
 */
export async function undoCase(ctx: Ctx, core: ModCore, guild: string, actor: Actor, caseId: number, alone = false, most?: number): Promise<Result<{ allow?: string; left?: number }>> {
  const stop = await notStaff(ctx, core, guild, actor.id);
  if (stop) return stop;
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const c = await getCase(ctx, guild, caseId);
  if (!c) return refuse("gone", GONE);
  const kind = kindOf(c);
  if (kind === "staff") return undoStaff(ctx, core, server, c, actor);
  if (kind !== "removal" && kind !== "urgent" && kind !== "minorsHeld") return refuse("nothing", "");
  // A ban a strike's step made goes with it, which takes the presser's own Ban Members whether or not it still stands:
  // asked first, so nothing is half done. One a newer ban or unban replaced is refused, in words that follow what
  // replaced it (replacedWords).
  const card = alone ? [c] : await cardCases(ctx, guild, c.card_case || c.case_id);
  const upto = most === undefined ? card.length : Math.max(most, card.findIndex(one => one.case_id === c.case_id) + 1);
  const reach = card.slice(0, upto).filter(openOnCard), left = card.slice(upto).filter(openOnCard).length;
  const bans = await banStates(ctx, guild, reach);
  if (reach.some(one => bans(one)) && !(await mayDo(ctx, server, actor.id, "ban"))) return refuse("permission", REPLY.noPermission("Ban Members", "unban"));
  const replaced = reach.map(one => bans(one)).find(ban => ban?.replaced);
  if (replaced) return refuse("handled", replacedWords(core, replaced));
  // Then who it is about: never their own case, and only below them (as for every take-back).
  const theirs = await mayTakeBack(core, guild, actor.id, c.user_id, "undo cases of");
  if (theirs) return theirs;
  // Whether a timeout the bot set is still theirs is read first too: unread, nothing is done (none lifted blind).
  const timeout = reach.some(timedOut) ? await timeoutNow(core, guild, c.user_id) : {};
  if (!timeout) return refuse("discord", REPLY.noAnswer);
  const done = await undo(ctx, core, server, settings, c, actor, { learns: true, merged: !alone, timeout, most: upto });
  if (!done) return refuse("handled", already(c));
  await markCard(ctx, c, CARD.handled.undone, CARD.undoneBy(userMention(actor.id), Date.now(), done, done.learned));
  const text = [CARD.undoneBy("you", Date.now(), done, done.learned), ...done.lost, ...(c.kind === "remove" && !c.text ? [CARD.textGone] : [])].join("\n");
  const allow = c.rule_id === "words" ? "Allow this word" : c.rule_id === "links" || c.rule_id === "invites" ? "Allow this site" : null;
  return { ok: true, text, ...(allow ? { allow } : {}), ...(left ? { left } : {}) };
}

/** Each action's own Discord permission (as its command's `requires`), and how a card names it when it's missing. */
const PERMISSIONS: Readonly<Record<string, [string, string, string]>> = {
  warn: ["timeout", "", ""], timeout: ["timeout", "Timeout Members", "time out"], kick: ["kick", "Kick Members", "kick"], ban: ["ban", "Ban Members", "ban"], unban: ["ban", "Ban Members", "unban"],
};
/** A length a form could have sent (a page sends the forms' own choices). */
const fits = (n: number | undefined, most = Infinity) => n === undefined || (Number.isFinite(n) && n >= 0 && n <= most);

/**
 * Act on a member as staff: a card's Time out, Kick and Ban forms (and a strike or an unban, which Discord has as
 * commands). The actor needs the action's own Discord permission; staffAct then checks the roles and camel's cap.
 * `flag`: the case whose card it was asked from, when it is this member's: their name and picture go on the new case,
 * and an Unsure one counts as a right call. `named`: their name and picture when no card is behind it (a page).
 */
export async function actOnMember(ctx: Ctx, core: ModCore, guild: string, actor: Actor, member: string, what: StaffAction, flag = 0, named?: { name: string; avatar: string }): Promise<Result<{ case: number }>> {
  const stop = await notStaff(ctx, core, guild, actor.id);
  if (stop) return stop;
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const needs = PERMISSIONS[what.action];
  if (!Array.isArray(needs)) return refuse("nothing", "");
  if (!(await mayDo(ctx, server, actor.id, needs[0]))) return refuse("permission", needs[1] ? REPLY.noPermission(needs[1], needs[2]) : "");
  if (!isId(member) || !fits(what.ms, MAX_TIMEOUT) || !fits(what.deleteSeconds, 604_800) || !fits(what.banFor)) return refuse("nothing", "");
  const found = flag ? await getCase(ctx, guild, flag) : null;
  const c = found?.user_id === member ? found : null;
  const avatar = c?.user_avatar || named?.avatar;
  // No case or page has their name (a member whose cases are notes or Discord's own): their member's, read only then.
  const name = c?.user_name || named?.name || (await orNull(core.member(guild, member)))?.name;
  const target = { id: member, name: name || "That member", ...(avatar ? { avatar } : {}) };
  const result = await staffAct(ctx, core, server, settings, actor, target, { ...what, reason: formText(what.reason, 300) });
  // On an Unsure card, acting on the member counts as a right call, once it was done: a refusal leaves the flag open.
  if (result.ok && c?.kind === "unsure" && (await handle(ctx, guild, [c.case_id], ["open"], "right", actor.id))) {
    await learn(ctx, server, server.rules.find(rule => rule.id === c.rule_id), LEARN.right);
    await markCard(ctx, c, CARD.handled.right, CARD.handledBy(userMention(actor.id), Date.now()), "right");
  }
  return result;
}

const ACTIONS = ["undo", "right", "hist", "to", "kick", "ban", "rm", "del", "fine", "onit", "joke", "sundo", "allow", "back", "pingme", "pingstop", "unstrike", "note"];

/** A card's Time out, Kick or Ban form, submitted (Discord opens the form before the bot runs), as the action it asks for. */
function formAction(action: string, fields: Record<string, string>): StaffAction {
  const reason = (fields.reason ?? "").trim();
  return action === "to" ? { action: "timeout", reason, ms: Number(fields.length ?? 3_600_000) }
    : action === "kick" ? { action: "kick", reason } : { action: "ban", reason, deleteSeconds: Number(fields.delete ?? 86_400), banFor: Number(fields.length ?? 0) };
}

/** A card's button, select or form (customId `moderation:<action>:…`). False when it isn't one of these. */
export async function cardButton(event: InteractionEvent, ctx: Ctx, core: ModCore, parts: string[]): Promise<boolean> {
  const [action = "", first = "", second = ""] = parts;
  const guild = event.guild;
  if (!guild || !ACTIONS.includes(action)) return false;
  const by = { id: event.user.id, name: event.user.name };
  const picked = Number(event.values?.[0] ?? 0);
  // What isn't only a card's is a plain function, which checks the presser itself: its answer is shown as it is.
  const result: Result<{ allow?: string }> | null = ANSWERS[action] ? await answerFlag(ctx, core, guild, by, Number(first), action)
    : action === "undo" || action === "sundo" ? await undoCase(ctx, core, guild, by, Number(first))
    : action === "back" ? await undoCase(ctx, core, guild, by, picked, true)
    : action === "unstrike" ? await removeStrike(ctx, core, guild, by, first, picked)
    : action === "note" ? await addNote(ctx, core, guild, by, first, event.fields?.note ?? "")
    : action === "to" || action === "kick" || action === "ban" ? await actOnMember(ctx, core, guild, by, first, formAction(action, event.fields ?? {}), Number(second))
    : action === "rm" || action === "del" ? await removeFlagged(ctx, core, guild, by, Number(first), action === "del")
    : null;
  if (result) {
    const staff = result.ok || result.why !== "staff";
    // History is drawn again whatever was removed (a refusal with words says them instead), and a note is answered
    // whatever was kept.
    if (action === "unstrike" && staff && (result.ok || !result.text)) {
      const named = await getCase(ctx, guild, picked);
      await ctx.discord.edit(event.message!.id, await historyCard(ctx, await readServer(ctx, guild), await core.settings(guild), { id: first, name: named?.user_name ?? "them" }, 0));
    } else if (action === "note" && staff) await ctx.reply(privately(REPLY.noted));
    // No card has a button for it (the plain function has no words): index.ts says the button isn't used any more.
    else if (!result.ok && result.why === "nothing") return false;
    else {
      const allow = result.ok && result.allow;
      const undone = action === "back" ? picked : Number(first);
      await ctx.reply({ ...privately(result.text), ...(allow ? { components: [{ type: "row" as const, components: [{ type: "button" as const, customId: `moderation:allow:${undone}`, label: allow, style: "secondary" as const }] }] } : {}) });
    }
    return true;
  }
  const stop = await notStaff(ctx, core, guild, by.id);
  if (stop) {
    await ctx.reply(privately(stop.text));
    return true;
  }
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  if (action === "pingme" || action === "pingstop") await pings(event, ctx, server, action === "pingme");
  else if (action === "hist") {
    const [named] = await ctx.sql.query<{ user_name: string }>("select user_name from moderation_cases where guild_id = ? and user_id = ? order by case_id desc limit 1", guild, first);
    const shown = await historyCard(ctx, server, settings, { id: first, name: named?.user_name || "Member" }, Number(second) || 0);
    // The card's History button opens the record; its page buttons turn its pages.
    if (second && event.message) await ctx.discord.edit(event.message.id, shown);
    else await ctx.reply({ ...shown, ephemeral: true });
  } else {
    const c = await getCase(ctx, guild, Number(first));
    await ctx.reply(c ? await caseButton(core, server, settings, c) : privately(GONE));
  }
  return true;
}

/** Allow this word / site (the button only a card has): what to answer the presser (privately). */
async function caseButton(core: ModCore, server: Server, settings: ModSettings, c: Case) {
  return privately(await allowFrom(core, server.guild, settings, c));
}

/**
 * A Protect minors message left up for staff to report (MINORS_DELETE_AT_ONCE off): deleted 10 minutes later, unless
 * staff did. Once deleted, the case is a right call by the bot (as staff's Delete it makes it), so it is handled.
 */
export async function deleteHeld(ctx: Ctx, core: ModCore, server: Server, caseId: number): Promise<void> {
  const c = await getCase(ctx, server.guild, caseId);
  if (!c || c.status !== "open") return;
  const sent = await deleteMessages(ctx, server, new Map([[c.channel_id, [c.message_id]]]), auditReason("Protect minors", null, c.case_id), "scam");
  const refusal = sent.done.has(c.message_id) ? null : sent.refusal;
  if (!refusal) {
    await handle(ctx, server.guild, [c.case_id], ["open"], "right", "");
    return markCard(ctx, c, CARD.handled.deleted, CARD.handledBy("the bot", Date.now()), "right");
  }
  // Camel's rate or limit: tried again soon. Anything else (no permission): staff are told on the card, and it stays open;
  // its case keeps that it was left up, and why, so the page says what the card says.
  if (["rate", "busy", "held"].includes(refusal.why)) return core.timers.set({ guild: server.guild, kind: "minors", key: String(caseId), when: 60_000 });
  if (c.notes) await setCaseNotes(ctx, server.guild, caseId, { ...(JSON.parse(c.notes) as CardNotes), undeleted: refusal.why === "permission" ? "permission" : "other" });
  await noteOnCard(ctx, server.guild, caseId, refusalWords(refusal, c.channel_id));
}

/** Ping me / Stop pinging me: the urgent ping list (5 people), the owner on it to start with. */
async function pings(event: InteractionEvent, ctx: Ctx, server: Server, join: boolean): Promise<void> {
  const list = pingList(server, (await serverFacts(ctx, server)).owner);
  const has = list.includes(event.user.id);
  if (join && !has && list.length >= PINGS_MAX) return void (await ctx.reply(privately(PINGS.full(PINGS_MAX))));
  const next = join ? (has ? list : [...list, event.user.id]) : list.filter(user => user !== event.user.id);
  await saveRow(ctx, server.guild, "pings", next);
  await ctx.reply(privately(join ? PINGS.added : PINGS.removed));
}

/** Allow this word / site (after Undo on a words, links or invites card): added to Words never blocked or Allowed sites. */
async function allowFrom(core: ModCore, guild: string, settings: ModSettings, c: Case): Promise<string> {
  const words = c.rule_id === "words";
  const sites = listOf(settings.allowedSites);
  const found = words ? findWord(c.text, blockedWords(settings)) : c.rule_id === "invites" ? findInvite(c.text, sites) : findLink(c.text, sites);
  if (!found) return `That ${words ? "word" : "site"} is allowed already.`;
  const key = words ? "allowedWords" : "allowedSites";
  await core.setSetting(guild, key, fitText([...listOf(settings[key]), found].join(", "), 1000));
  return words ? CARD.allowedWord(escapeMarkdown(found)) : CARD.allowedSite(escapeMarkdown(found));
}
