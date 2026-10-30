// The cards' buttons and forms. Buttons have no `requires`, so every press checks mayPress (a staff role, the owner,
// or Discord's own moderator permissions: an admin whose role was never added in /setup); Time out, Kick and Ban also need the presser's own Discord permission for it (memberPermissions) and
// mayActOn. Undo puts the message back (an embed with their name, picture and words, marked "put back by staff"),
// removes the strike and the bot's timeout, says sorry, and makes an AI rule a little less strict here (bounded, and
// never the safety rules). Right call, It's fine and Remove it move the rule's line a little too.
import type { Ctx, InteractionEvent } from "camel-bots";
import { COLORS, channelMention, escapeMarkdown, fitText, privately, userMention } from "../core/index.ts";
import { CASE_TEXT_DAYS, LEARN, NEVER_LEARNS, PINGS_MAX } from "./config.ts";
import { CARD, DM, PINGS, REPLY } from "./copy.ts";
import { pingList, readServer, saveRow, saveRule, type Rule, type Server } from "./server.ts";
import { auditReason, deleteMessages, orNull, removeMember, timeoutMember } from "./act.ts";
import { cardCases, dropCase, getCase, handle, markCard, noteOnCard, serverFacts, slash, type Case, type CardNotes } from "./cases.ts";
import { cachedMessages } from "./store.ts";
import { blockedWords, findInvite, findLink, findWord, listOf } from "./checks.ts";
import { mayDo, mayPress } from "./exempt.ts";
import { refusalWords, respond } from "./respond.ts";
import { addNote, historyCard, removeStrike, staffAct, undoStaff, type StaffAction } from "./commands.ts";
import type { ModCore, ModSettings } from "./settings.ts";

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
export async function undo(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, c: Case, by: { id: string; name: string }, options: { learns: boolean; merged: boolean; to?: string }): Promise<{ back: boolean; struck: boolean; lifted: boolean; unbanned: boolean; learned: boolean; lost: string[] } | null> {
  // A case merged onto a card: the card's own case and all of its cases, whichever of their buttons was pressed.
  const cases = options.merged ? await cardCases(ctx, server.guild, c.card_case || c.case_id) : [c];
  if (!(await handle(ctx, server.guild, cases.map(one => one.case_id), ["open", "right"], options.to ?? "undone", by.id))) return null;
  const { name } = await serverFacts(ctx, server);
  const done = { back: false, struck: false, lifted: false, unbanned: false, learned: false, lost: [] as string[] };
  for (const one of cases) {
    // Only what was true is said: a strike given, a timeout the bot set, a message put back, a ban its step made.
    done.struck ||= one.strikes > 0 && !one.cleared;
    if (one.timed_out_until > Date.now()) {
      // Only the bot's own timeout: one staff changed since is theirs to keep.
      const now = (await orNull(core.member(server.guild, one.user_id)))?.timedOutUntil;
      if (now === undefined || Math.abs(now - one.timed_out_until) < 60_000) {
        if (!(await timeoutMember(ctx, server.guild, { id: one.user_id, name: one.user_name }, 0, auditReason("Undone", by.name, one.case_id)))) done.lifted = true;
      }
    }
    const ban = (JSON.parse(one.notes || "{}") as CardNotes).ban;
    if (ban && (await handle(ctx, server.guild, [ban], ["right"], options.to ?? "undone", by.id))) {
      const refused = await removeMember(ctx, server, "unban", { id: one.user_id, name: one.user_name }, auditReason("Undone", by.name, ban));
      if (refused) done.lost.push(refused.text); else done.unbanned = true;
    }
    const back = await putBack(ctx, one);
    done.back ||= back === true;
    if (typeof back === "string") done.lost.push(back);
    done.lost.push(...(await putBackSwept(ctx, one)));
    if (options.learns && !one.by_id) done.learned = (await learn(ctx, server, server.rules.find(rule => rule.id === one.rule_id), LEARN.undo, { text: one.text, by: by.id, byName: by.name })) || done.learned;
  }
  // One apology for the card, with all it did (a card of several removals is one member).
  if (settings.dm && cases.some(one => one.kind === "remove" || one.kind === "urgent")) {
    await core.queue.add(server.guild, "dm", [{ user: c.user_id, message: DM.undone(name, done), at: Date.now() }], "dm");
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

/** The answers that only mark a case and its card: the status it takes, how the rule learns, what the card and presser read. */
const ANSWERS: Readonly<Record<string, { from: string[]; to: string; learn: number; prefix: string; rows?: "right"; reply: string }>> = {
  right: { from: ["open"], to: "right", learn: LEARN.right, prefix: CARD.handled.right, rows: "right", reply: "Thanks. The bot will keep doing this." },
  fine: { from: ["open"], to: "dismissed", learn: LEARN.fine, prefix: CARD.handled.dismissed, reply: "Left as it is." },
  joke: { from: ["open"], to: "dismissed", learn: 0, prefix: CARD.handled.dismissed, reply: "Left as it is." },
  onit: { from: ["open"], to: "onit", learn: 0, prefix: CARD.handled.onIt, reply: "Thanks for checking on them." },
};

const ACTIONS = ["undo", "right", "hist", "to", "kick", "ban", "rm", "del", "fine", "onit", "support", "joke", "sundo", "allow", "back", "pingme", "pingstop", "unstrike", "note"];

/** A card's button, select or form (customId `moderation:<action>:…`). False when it isn't one of these. */
export async function cardButton(event: InteractionEvent, ctx: Ctx, core: ModCore, parts: string[]): Promise<boolean> {
  const [action = "", first = "", second = ""] = parts;
  const guild = event.guild;
  if (!guild || !ACTIONS.includes(action)) return false;
  if (!(await mayPress(ctx, core, guild, event.user.id))) {
    await ctx.reply(privately(CARD.notStaff(slash(core, "setup"))));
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
  } else if (action === "unstrike") await removeStrike(event, ctx, core, server, settings, first);
  else if (action === "note") await addNote(event, ctx, server, first);
  else if (action === "to" || action === "kick" || action === "ban") await memberForm(event, ctx, core, server, settings, action, first, Number(second));
  else {
    const c = await getCase(ctx, guild, action === "back" ? Number(event.values?.[0] ?? 0) : Number(first));
    await ctx.reply(c ? await caseButton(event, ctx, core, server, settings, action, c) : privately("That case is gone."));
  }
  return true;
}

/** A button on one case's card: what to answer the presser (privately). */
async function caseButton(event: InteractionEvent, ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, action: string, c: Case) {
  const by = { id: event.user.id, name: event.user.name };
  const handled = CARD.handledBy(userMention(by.id), Date.now());
  const already = privately(CARD.already(c.handled_by ? userMention(c.handled_by) : "someone"));
  const rule = server.rules.find(found => found.id === c.rule_id);
  const simple = ANSWERS[action];
  if (simple) {
    const onCard = (await cardCases(ctx, server.guild, c.card_case || c.case_id)).map(one => one.case_id);
    if (!(await handle(ctx, server.guild, onCard, simple.from, simple.to, by.id))) return already;
    if (simple.learn) await learn(ctx, server, rule, simple.learn);
    await markCard(ctx, c, simple.prefix, handled, simple.rows);
    return privately(simple.reply);
  }
  if (action === "sundo") return privately(await undoStaff(ctx, core, server, c, by));
  if (action === "allow") return privately(await allowFrom(core, server.guild, settings, c));
  if (action === "support") return privately(await support(ctx, core, server, c, by.id));
  if (action === "undo" || action === "back") {
    const done = await undo(ctx, core, server, settings, c, by, { learns: true, merged: action === "undo" });
    if (!done) return already;
    await markCard(ctx, c, CARD.handled.undone, CARD.undoneBy(userMention(by.id), Date.now(), done, done.learned));
    const text = [CARD.undoneBy("you", Date.now(), done, done.learned), ...done.lost, ...(c.kind === "remove" && !c.text ? [CARD.textGone] : [])].join("\n");
    const allow = c.rule_id === "words" ? "Allow this word" : c.rule_id === "links" || c.rule_id === "invites" ? "Allow this site" : null;
    return { ...privately(text), ...(allow ? { components: [{ type: "row" as const, components: [{ type: "button" as const, customId: `moderation:allow:${c.case_id}`, label: allow, style: "secondary" as const }] }] } : {}) };
  }
  // Remove it and Delete only (an Unsure card, or a held urgent one): a right call, then the rule's response or the delete.
  // Claimed first, so a second press finds it handled. If Discord then refuses the delete, the card is open again and
  // the presser is told why: nothing is marked deleted that wasn't.
  if (!(await handle(ctx, server.guild, [c.case_id], ["open"], "right", by.id))) return already;
  const reopen = async (why: string) => { await handle(ctx, server.guild, [c.case_id], ["right"], "open", ""); return privately(why); };
  let [said, prefix, line] = ["Deleted.", CARD.handled.deleted, handled];
  if (action === "del" || !rule) {
    const sent = await deleteMessages(ctx, server, new Map([[c.channel_id, [c.message_id]]]), auditReason("Deleted by staff", by.name, c.case_id), c.rule_id === "minors" ? "scam" : "normal");
    if (!sent.done.has(c.message_id) && sent.refusal) return reopen(refusalWords(sent.refusal, c.channel_id));
  } else {
    const message = { id: c.message_id, channel: c.channel_id, user: { id: c.user_id, name: c.user_name, ...(c.user_avatar ? { avatar: c.user_avatar } : {}) }, text: c.text, files: c.files ? JSON.parse(c.files) as string[] : [], replyTo: c.reply_to, at: c.at, young: false, first: false };
    const forced = { ...rule, response: rule.response === "watch" ? "strike" as const : rule.response, firstFree: false };
    const done = await respond(ctx, core, server, settings, { rule: forced, message, verdict: { rule: forced, sure: c.score, act: true, before: 0 } }, null, undefined, { noCard: true });
    if (!done.deleted) {
      await dropCase(ctx, server.guild, done.caseId);
      return reopen(done.done.join(" ") || "Couldn't remove it.");
    }
    [said, prefix, line] = [done.done.join(" ") || "Removed.", CARD.handled.removed, `${handled} ${done.done.join(" ")}`];
  }
  if (c.kind === "unsure") await learn(ctx, server, rule, LEARN.right);
  await markCard(ctx, c, prefix, line);
  return privately(said);
}

/** A Protect minors message left up for staff to report (MINORS_DELETE_AT_ONCE off): deleted 10 minutes later, unless staff did. */
export async function deleteHeld(ctx: Ctx, core: ModCore, server: Server, caseId: number): Promise<void> {
  const c = await getCase(ctx, server.guild, caseId);
  if (!c || c.status !== "open") return;
  const sent = await deleteMessages(ctx, server, new Map([[c.channel_id, [c.message_id]]]), auditReason("Protect minors", null, c.case_id), "scam");
  const refusal = sent.done.has(c.message_id) ? null : sent.refusal;
  if (!refusal) return markCard(ctx, c, CARD.handled.deleted, CARD.handledBy("the bot", Date.now()), "right");
  // Camel's rate or limit: tried again soon. Anything else (no permission): staff are told on the card, and it stays open.
  if (["rate", "busy", "held"].includes(refusal.why)) return core.timers.set({ guild: server.guild, kind: "minors", key: String(caseId), when: 60_000 });
  await noteOnCard(ctx, server.guild, caseId, refusalWords(refusal, c.channel_id));
}

/** Send them support (a safety card): one kind DM, never naming who asked; a second press says who did. */
async function support(ctx: Ctx, core: ModCore, server: Server, c: Case, by: string): Promise<string> {
  const [sent] = await ctx.sql.query<{ value: string }>("select value from moderation_server where guild_id = ? and key = ?", server.guild, `support:${c.case_id}`);
  if (sent) return CARD.alreadySent(userMention(JSON.parse(sent.value) as string));
  await saveRow(ctx, server.guild, `support:${c.case_id}`, by);
  const { name } = await serverFacts(ctx, server);
  await core.queue.add(server.guild, "dm", [{ user: c.user_id, message: { embeds: [{ title: DM.supportTitle(name), description: DM.support.join("\n"), color: COLORS.brand }] }, at: Date.now() }], "dm");
  return "Sent. It doesn't say who asked.";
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

const PERMISSIONS: Readonly<Record<string, [string, string, string]>> = { to: ["timeout", "Timeout Members", "time out"], kick: ["kick", "Kick Members", "kick"], ban: ["ban", "Ban Members", "ban"] };

/** A card's Time out, Kick or Ban form, submitted (Discord opens the form before the bot runs, so the checks are here). */
async function memberForm(event: InteractionEvent, ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, action: string, user: string, caseId: number): Promise<void> {
  const [permission, name, verb] = PERMISSIONS[action]!;
  if (!(await mayDo(ctx, server, event.user.id, permission))) return void (await ctx.reply(privately(REPLY.noPermission(name, verb))));
  const fields = event.fields ?? {};
  const reason = (fields.reason ?? "").trim();
  const c = caseId ? await getCase(ctx, server.guild, caseId) : null;
  const target = { id: user, name: c?.user_name || "That member", ...(c?.user_avatar ? { avatar: c.user_avatar } : {}) };
  const what: StaffAction = action === "to" ? { action: "timeout", reason, ms: Number(fields.length ?? 3_600_000) }
    : action === "kick" ? { action: "kick", reason } : { action: "ban", reason, deleteSeconds: Number(fields.delete ?? 86_400), banFor: Number(fields.length ?? 0) };
  const answer = await staffAct(ctx, core, server, settings, { id: event.user.id, name: event.user.name }, target, what);
  // On an Unsure card, acting on the member counts as a right call.
  if (c?.kind === "unsure" && (await handle(ctx, server.guild, [c.case_id], ["open"], "right", event.user.id))) {
    await learn(ctx, server, server.rules.find(rule => rule.id === c.rule_id), LEARN.right);
    await markCard(ctx, c, CARD.handled.right, CARD.handledBy(userMention(event.user.id), Date.now()), "right");
  }
  await ctx.reply(privately(answer));
}
