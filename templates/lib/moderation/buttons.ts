// The cards' buttons and forms. Buttons have no `requires`, so every press checks core.isStaff (a staff role or the
// owner); Time out, Kick and Ban also need the presser's own Discord permission for it (memberPermissions) and
// mayActOn. Undo puts the message back (an embed with their name, picture and words, marked "put back by staff"),
// removes the strike and the bot's timeout, says sorry, and makes an AI rule a little less strict here (bounded, and
// never the safety rules). Right call, It's fine, Remove it and the rest move the rule's line a little too.
import type { Ctx, InteractionEvent } from "camel-bots";
import { COLORS, escapeMarkdown, fitText, privately, userMention } from "../core/index.ts";
import { CASE_TEXT_DAYS, LEARN, NEVER_LEARNS, PINGS_MAX } from "./config.ts";
import { CARD, DM, PINGS, REPLY } from "./copy.ts";
import { pingList, readServer, saveRow, saveRule, type Rule, type Server } from "./server.ts";
import { auditReason, deleteMessages, timeoutMember } from "./act.ts";
import { cardCases, getCase, handle, markCard, serverFacts, type Case } from "./cases.ts";
import { findInvite, findLink, findWord, blockedWords, listOf } from "./checks.ts";
import { respond } from "./respond.ts";
import { addNote, historyCard, removeStrike, staffAct, undoStaff, type StaffAction } from "./commands.ts";
import type { ModCore, ModSettings } from "./settings.ts";

/** A rule learning from staff: its line moved (bounded), and an example the second look reads ("Not like this"). */
export async function learn(ctx: Ctx, server: Server, rule: Rule | undefined, move: number, example?: { text: string; by: string; byName: string }): Promise<boolean> {
  if (!rule || rule.kind !== "ai" || NEVER_LEARNS.includes(rule.id)) return false;
  const nudge = Math.round(Math.min(LEARN.most, Math.max(LEARN.least, rule.nudge + move)) * 100) / 100;
  const text = example ? fitText(example.text.replace(/<[@#][!&]?\d+>/g, "").replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim(), LEARN.exampleChars) : "";
  const examples = text ? [...rule.examples, { text, by: example!.by, byName: example!.byName, at: Date.now() }].slice(-LEARN.examples) : rule.examples;
  await saveRule(ctx, server, rule.id, { nudge, examples });
  return true;
}

/**
 * Undo a case (a card's Undo, Put one back, an accepted appeal) and the cases merged into its card: their strikes and
 * the bot's timeouts gone, the message put back, an apology queued, and (`learns`) the rule taught. Null when someone
 * handled it first.
 */
export async function undo(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, c: Case, by: { id: string; name: string }, options: { learns: boolean; merged: boolean; to?: string }): Promise<{ back: boolean; learned: boolean } | null> {
  const cases = options.merged ? await cardCases(ctx, server.guild, c.case_id) : [c];
  if (!(await handle(ctx, server.guild, cases.map(one => one.case_id), ["open", "right"], options.to ?? "undone", by.id))) return null;
  const { name } = await serverFacts(ctx, server);
  let back = false, learned = false;
  for (const one of cases) {
    if (one.timed_out_until > Date.now()) {
      // Only the bot's own timeout: one staff changed since is theirs to keep.
      const now = (await core.member(server.guild, one.user_id).catch(() => null))?.timedOutUntil;
      if (now === undefined || Math.abs(now - one.timed_out_until) < 60_000) await timeoutMember(ctx, server.guild, { id: one.user_id, name: one.user_name }, 0, auditReason("Undone", by.name, one.case_id));
    }
    const puts = await putBack(ctx, one);
    back ||= puts;
    if (one.kind === "remove" || one.kind === "urgent") {
      if (settings.dm) await core.queue.add(server.guild, "dm", [{ user: one.user_id, message: puts ? DM.undoBack(name) : DM.undoGone(name), at: Date.now() }], "dm");
    }
    if (options.learns && !one.by_id) learned = (await learn(ctx, server, server.rules.find(rule => rule.id === one.rule_id), LEARN.undo, { text: one.text, by: by.id, byName: by.name })) || learned;
  }
  return { back, learned };
}

/** Put a removed message back in its channel as the bot's embed: their name, picture and words, marked "put back by staff". */
async function putBack(ctx: Ctx, c: Case): Promise<boolean> {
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
    return false;
  }
}

/** Is the presser staff? Answers them when not. */
async function staffOnly(event: InteractionEvent, ctx: Ctx, core: ModCore): Promise<boolean> {
  if (await core.isStaff(event.guild!, event.user.id)) return true;
  await ctx.reply(privately(CARD.notStaff));
  return false;
}

const PERMISSIONS: Readonly<Record<string, [string, string, string]>> = { to: ["timeout", "Timeout Members", "time out"], kick: ["kick", "Kick Members", "kick"], ban: ["ban", "Ban Members", "ban"] };

/** A card's button, select or form (customId `moderation:<action>:…`). Returns false when it isn't one of these. */
export async function cardButton(event: InteractionEvent, ctx: Ctx, core: ModCore, parts: string[]): Promise<boolean> {
  const [action = "", first = "", second = ""] = parts;
  const guild = event.guild;
  if (!guild) return false;
  if (!["undo", "right", "hist", "to", "kick", "ban", "rm", "del", "fine", "onit", "support", "joke", "sundo", "allow", "back", "pingme", "pingstop", "unstrike", "note"].includes(action)) return false;
  if (!(await staffOnly(event, ctx, core))) return true;
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const by = { id: event.user.id, name: event.user.name };
  if (action === "pingme" || action === "pingstop") {
    await pings(event, ctx, server, action === "pingme");
    return true;
  }
  if (action === "hist") {
    const c = await ctx.sql.query<{ user_name: string }>("select user_name from moderation_cases where guild_id = ? and user_id = ? order by case_id desc limit 1", guild, first);
    const shown = await historyCard(ctx, server, settings, { id: first, name: c[0]?.user_name || "Member" }, Number(second) || 0);
    // The card's History button opens the record; its page buttons turn its pages.
    if (second && event.message) await ctx.discord.edit(event.message.id, shown);
    else await ctx.reply({ ...shown, ephemeral: true });
    return true;
  }
  if (action === "unstrike") return await removeStrike(event, ctx, core, server, settings, first), true;
  if (action === "note") return await addNote(event, ctx, server, first), true;
  if (action === "to" || action === "kick" || action === "ban") return await memberForm(event, ctx, core, server, settings, action, first, Number(second)), true;
  const id = action === "back" ? Number(event.values?.[0] ?? 0) : Number(first);
  const c = await getCase(ctx, guild, id);
  if (!c) return void (await ctx.reply(privately("That case is gone."))), true;
  const handledBy = () => CARD.already(c.handled_by ? userMention(c.handled_by) : "someone");
  const rule = server.rules.find(found => found.id === c.rule_id);
  const reply = (text: string) => ctx.reply(privately(text));
  if (action === "sundo") return await reply(await undoStaff(ctx, core, server, c, by)), true;
  if (action === "undo" || action === "back") {
    const done = await undo(ctx, core, server, settings, c, by, { learns: true, merged: action === "undo" });
    if (!done) return await reply(handledBy()), true;
    await markCard(ctx, c, CARD.handled.undone, CARD.undoneBy(userMention(by.id), Date.now(), done.back, done.learned));
    const allow = c.rule_id === "words" ? "Allow this word" : c.rule_id === "links" || c.rule_id === "invites" ? "Allow this site" : null;
    if (allow) await ctx.reply({ content: CARD.undoneBy("you", Date.now(), done.back, false), ephemeral: true, components: [{ type: "row", components: [{ type: "button", customId: `moderation:allow:${c.case_id}`, label: allow, style: "secondary" }] }] });
    else await reply(CARD.undoneBy("you", Date.now(), done.back, done.learned));
    return true;
  }
  if (action === "allow") return await reply(await allowFrom(core, guild, settings, c)), true;
  if (action === "right") {
    if (!(await handle(ctx, guild, [c.case_id], ["open"], "right", by.id))) return await reply(handledBy()), true;
    await learn(ctx, server, rule, LEARN.right);
    await markCard(ctx, c, CARD.handled.right, CARD.handledBy(userMention(by.id), Date.now()), "right");
    return await reply("Thanks. The bot will keep doing this."), true;
  }
  if (action === "fine" || action === "joke") {
    if (!(await handle(ctx, guild, [c.case_id], ["open"], "dismissed", by.id))) return await reply(handledBy()), true;
    if (action === "fine") await learn(ctx, server, rule, LEARN.fine);
    await markCard(ctx, c, CARD.handled.dismissed, CARD.handledBy(userMention(by.id), Date.now()));
    return await reply("Left as it is."), true;
  }
  if (action === "onit") {
    if (!(await handle(ctx, guild, [c.case_id], ["open"], "onit", by.id))) return await reply(handledBy()), true;
    await markCard(ctx, { ...c, status: "onit" }, CARD.handled.onIt, CARD.handledBy(userMention(by.id), Date.now()));
    return await reply("Thanks for checking on them."), true;
  }
  if (action === "support") {
    const sent = await ctx.sql.query<{ value: string }>("select value from moderation_server where guild_id = ? and key = ?", guild, `support:${c.case_id}`);
    if (sent.length) return await reply(CARD.alreadySent(userMention(JSON.parse(sent[0]!.value) as string))), true;
    await saveRow(ctx, guild, `support:${c.case_id}`, by.id);
    const { name } = await serverFacts(ctx, server);
    await core.queue.add(guild, "dm", [{ user: c.user_id, message: { embeds: [{ title: DM.supportTitle(name), description: DM.support.join("\n"), color: COLORS.brand }] }, at: Date.now() }], "dm");
    return await reply("Sent. It doesn't say who asked."), true;
  }
  if (action === "rm" || action === "del") {
    if (!(await handle(ctx, guild, [c.case_id], ["open"], "right", by.id))) return await reply(handledBy()), true;
    if (c.kind === "unsure") await learn(ctx, server, rule, LEARN.right);
    if (action === "del" || !rule) {
      await deleteMessages(ctx, server, new Map([[c.channel_id, [c.message_id]]]), auditReason("Deleted by staff", by.name, c.case_id), c.rule_id === "minors" ? "scam" : "normal");
      await markCard(ctx, c, CARD.handled.deleted, CARD.handledBy(userMention(by.id), Date.now()));
      return await reply("Deleted."), true;
    }
    const message = { id: c.message_id, channel: c.channel_id, user: { id: c.user_id, name: c.user_name, ...(c.user_avatar ? { avatar: c.user_avatar } : {}) }, text: c.text, files: c.files ? JSON.parse(c.files) as string[] : [], replyTo: c.reply_to, at: c.at, young: false, first: false };
    const forced = { ...rule, response: rule.response === "watch" ? "strike" as const : rule.response, firstFree: false };
    const done = await respond(ctx, core, server, settings, { rule: forced, message, verdict: { rule: forced, sure: c.score, act: true, before: 0 } }, null, undefined, { noCard: true });
    await markCard(ctx, c, CARD.handled.removed, `${CARD.handledBy(userMention(by.id), Date.now())} ${done.done.join(" ")}`);
    return await reply(done.done.join(" ") || "Removed."), true;
  }
  return false;
}

/** Ping me / Stop pinging me: the urgent ping list (5 people), the owner on it to start with. */
async function pings(event: InteractionEvent, ctx: Ctx, server: Server, join: boolean): Promise<void> {
  const list = pingList(server, (await serverFacts(ctx, server)).owner);
  const has = list.includes(event.user.id);
  if (join && !has && list.length >= PINGS_MAX) return void (await ctx.reply(privately(PINGS.full(PINGS_MAX))));
  const next = join ? (has ? list : [...list, event.user.id]) : list.filter(user => user !== event.user.id);
  await saveRow(ctx, server.guild, "pings", next);
  server.rows.set("pings", next);
  await ctx.reply(privately(join ? PINGS.added : PINGS.removed));
}

/** Allow this word / site (after Undo on a words, links or invites card): added to Words never blocked or Allowed sites. */
async function allowFrom(core: ModCore, guild: string, settings: ModSettings, c: Case): Promise<string> {
  if (c.rule_id === "words") {
    const word = findWord(c.text, blockedWords(settings));
    if (!word) return "That word is allowed already.";
    await core.setSetting(guild, "allowedWords", fitText([...listOf(settings.allowedWords), word].join(", "), 1000));
    return CARD.allowedWord(escapeMarkdown(word));
  }
  const site = c.rule_id === "invites" ? findInvite(c.text, listOf(settings.allowedSites)) : findLink(c.text, listOf(settings.allowedSites));
  if (!site) return "That site is allowed already.";
  await core.setSetting(guild, "allowedSites", fitText([...listOf(settings.allowedSites), site.replace(/^https?:\/\//, "")].join(", "), 1000));
  return CARD.allowedSite(escapeMarkdown(site));
}

/** A card's Time out, Kick or Ban form, submitted (Discord opens the form before the bot runs, so the checks are here). */
async function memberForm(event: InteractionEvent, ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, action: string, user: string, caseId: number): Promise<void> {
  const [permission, name, verb] = PERMISSIONS[action]!;
  const theirs = await ctx.discord.memberPermissions(server.guild, event.user.id).catch(() => null);
  const owner = (await serverFacts(ctx, server)).owner === event.user.id;
  if (!owner && !theirs?.some(found => found === permission || found === "administrator")) return void (await ctx.reply(privately(REPLY.noPermission(name, verb))));
  const fields = event.fields ?? {};
  const c = caseId ? await getCase(ctx, server.guild, caseId) : null;
  const target = { id: user, name: c?.user_name || "That member", ...(c?.user_avatar ? { avatar: c.user_avatar } : {}) };
  const what: StaffAction = action === "to" ? { action: "timeout", reason: (fields.reason ?? "").trim(), ms: Number(fields.length ?? 3_600_000) }
    : action === "kick" ? { action: "kick", reason: (fields.reason ?? "").trim() }
      : { action: "ban", reason: (fields.reason ?? "").trim(), deleteSeconds: Number(fields.delete ?? 86_400), banFor: Number(fields.length ?? 0) };
  const answer = await staffAct(ctx, core, server, settings, { id: event.user.id, name: event.user.name }, target, what);
  // On an Unsure card, acting on the member counts as a right call.
  if (c?.kind === "unsure" && (await handle(ctx, server.guild, [c.case_id], ["open"], "right", event.user.id))) {
    await learn(ctx, server, server.rules.find(rule => rule.id === c.rule_id), LEARN.right);
    await markCard(ctx, c, CARD.handled.right, CARD.handledBy(userMention(event.user.id), Date.now()), "right");
  }
  await ctx.reply(privately(answer));
}
