// Staff's actions on a member: the /mod commands, and the cards' Time out, Kick and Ban forms, share them. Each checks
// the moderator may (mayActOn: not themselves, not the owner, only below their own highest role), keeps a case, DMs
// the member (before a kick or ban, while they still share a server), acts with the reason in the audit log
// ("spam bot (by Ann) [case 113]"), posts a staff action card and answers in plain words. Also History, notes,
// removing a strike, and purge. staffAct and undoStaff answer with a Result (staff.ts); removeStrike and addNote are
// plain functions a card's button calls, and check the person themselves.
import type { AuditEvent, Command, CommandEvent, Ctx, Embed, Row } from "camel-bots";
import { COLORS, card, channelMention, escapeMarkdown, fitText, pager, parseDuration, plural, privately, timestamp, userMention } from "../core/index.ts";
import { BREAKER } from "./config.ts";
import { CARD, DM, REPLY, agoWords, lengthWords, nextStepSentence, quoted, timeoutWords } from "./copy.ts";
import { readServer, type Server } from "./server.ts";
import { mayDo } from "./exempt.ts";
import { auditReason, deleteMessages, deletesNow, orNull, removalsNow, removeMember, tell, timeoutMember } from "./act.ts";
import { activeStrikes, nextStep, parseSteps, stepFor } from "./strikes.ts";
import { actRow, dropCase, getCase, handle, liftOwnTimeout, liftStepBan, markCard, newCase, postCard, refusedWords, replacedWords, ruleNameOf, serverFacts, banStates, timedOut, timeoutNow, timeoutStillOn, type Case } from "./cases.ts";
import { accountMadeAt } from "./checks.ts";
import { appealFor, dmCard, removalDm, takeBackRemoval } from "./respond.ts";
import { setupCommand } from "./setup.ts";
import { rulesCommand } from "./rules.ts";
import type { ModCore, ModSettings } from "./settings.ts";
import { isId, mayActOnNow, mayTakeBack, notStaff, refuse, type Actor, type Result } from "./staff.ts";

export type Person = { id: string; name: string; avatar?: string };
export interface StaffAction { action: "warn" | "timeout" | "kick" | "ban" | "unban"; reason: string; ms?: number; deleteSeconds?: number; banFor?: number }

const member = (description: string) => ({ name: "member", description, type: "user", required: true }) as const;
const reasonOption = { name: "reason", description: "Why (they'll see it)", type: "string" } as const;

/** Each needs the Discord permission its action does (`requires`), so Discord hides it from everyone else. */
export const COMMANDS: Command[] = [
  { name: "setup", group: "mod", description: "Set up moderation in two minutes", requires: ["manageServer"], ephemeral: true },
  { name: "rules", group: "mod", description: "The rules: change, add, import, test", requires: ["manageServer"], ephemeral: true },
  { name: "warn", group: "mod", description: "Give a member a strike", requires: ["timeout"], ephemeral: true, options: [member("Who"), { ...reasonOption, required: true }] },
  { name: "timeout", group: "mod", description: "Time a member out", requires: ["timeout"], ephemeral: true, options: [member("Who"), { name: "duration", description: "10m, 2h, 1d (0 lifts it)", type: "string", required: true }, reasonOption] },
  { name: "kick", group: "mod", description: "Kick a member", requires: ["kick"], ephemeral: true, options: [member("Who"), reasonOption] },
  {
    name: "ban", group: "mod", description: "Ban someone", requires: ["ban"], ephemeral: true, options: [member("Who"), reasonOption,
      { name: "delete", description: "Delete their messages", type: "string", choices: [{ name: "Don't delete", value: "0" }, { name: "Last hour", value: "3600" }, { name: "Last day", value: "86400" }, { name: "Last 7 days", value: "604800" }] },
      { name: "for", description: "How long", type: "string", choices: [{ name: "Forever", value: "0" }, { name: "1 day", value: "1" }, { name: "7 days", value: "7" }, { name: "30 days", value: "30" }] }],
  },
  { name: "unban", group: "mod", description: "Unban someone", requires: ["ban"], ephemeral: true, options: [member("Who"), reasonOption] },
  { name: "history", group: "mod", description: "A member's record", requires: ["timeout"], ephemeral: true, options: [member("Whose")] },
  { name: "purge", group: "mod", description: "Delete recent messages here", requires: ["manageMessages"], ephemeral: true, options: [{ name: "count", description: "How many (1-100)", type: "integer", required: true }, { name: "member", description: "Only theirs", type: "user" }] },
];

const VERBS: Readonly<Record<StaffAction["action"], string>> = { warn: "warn", timeout: "time out", kick: "kick", ban: "ban", unban: "unban" };
const TITLES: Readonly<Record<string, string>> = { warn: "Strike", timeout: "Timed out", untimeout: "Timeout lifted", kick: "Kicked", ban: "Banned", unban: "Unbanned" };
export const MAX_TIMEOUT = 28 * 86_400_000;
/** Kicks and bans: one with no staff member on it was a strike step's, by the bot. */
const goneKinds = ["kick", "ban"];

export async function command(event: CommandEvent, ctx: Ctx, core: ModCore): Promise<void> {
  const guild = event.guild;
  if (!guild) return void (await ctx.reply(privately(REPLY.serverOnly)));
  if (event.name === "setup") return setupCommand(event, ctx, core);
  if (event.name === "rules") return rulesCommand(event, ctx, core);
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  if (event.name === "purge") return purge(event, ctx, core, server);
  const id = String(event.options.member ?? "");
  const resolved = event.resolved?.users?.[id];
  const target: Person = { id, name: resolved?.name ?? "That member", ...(resolved?.avatar ? { avatar: resolved.avatar } : {}) };
  if (event.name === "history") return void (await ctx.reply(await historyCard(ctx, server, settings, target, 0)));
  const reason = typeof event.options.reason === "string" ? event.options.reason.trim() : "";
  let what: StaffAction;
  if (event.name === "timeout") {
    const ms = parseDuration(String(event.options.duration ?? ""));
    if (ms === null || ms < 0 || ms > MAX_TIMEOUT) return void (await ctx.reply(privately(REPLY.badLength)));
    what = { action: "timeout", reason, ms };
  } else if (event.name === "ban") {
    what = { action: "ban", reason, deleteSeconds: Number(event.options.delete ?? 0), banFor: Number(event.options.for ?? 0) * 86_400_000 };
  } else what = { action: event.name as StaffAction["action"], reason };
  await ctx.reply(privately((await staffAct(ctx, core, server, settings, { id: event.user.id, name: event.user.name }, target, what)).text));
}

/**
 * Do a staff action: what was done (and its case), or why not, in plain words. It checks the roles (may the actor act
 * on them, may the bot) and camel's cap; who the actor is, and their own Discord permission for it, is its caller's
 * to check first (a command's `requires`, or actOnMember in buttons.ts).
 */
export async function staffAct(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, actor: Actor, target: Person, what: StaffAction): Promise<Result<{ case: number }>> {
  const guild = server.guild, mention = userMention(target.id), verb = VERBS[what.action];
  // A strike's step would kick or ban them: /mod warn, a card and the page share this one check.
  if (what.action === "warn" && (await orNull(core.member(guild, target.id)))?.bot) return refuse("target", REPLY.botStrikes);
  if (what.action !== "unban") {
    const refused = await mayActOnNow(core, guild, actor.id, target.id, verb);
    if (refused) return refused;
  }
  const facts = await serverFacts(ctx, server);
  const lifting = what.action === "timeout" && !what.ms;
  // camel's cap on kicks and bans is known before anyone is told they were removed.
  if ((what.action === "kick" || what.action === "ban") && removalsNow(server) >= BREAKER.buttonRemovals) return refuse("limit", REPLY.removalLimit);
  if (what.action === "kick" || what.action === "ban") {
    const refused = await core.botMayActOn(guild, target.id, what.action);
    if (refused) return refuse("bot", refused);
  }
  const caseId = await newCase(ctx, guild, { user_id: target.id, user_name: target.name, user_avatar: target.avatar ?? "", kind: lifting ? "untimeout" : what.action, by_id: actor.id, by_name: actor.name, reason: what.reason, strikes: what.action === "warn" ? 1 : 0, status: "right" }, core);
  const audit = auditReason(what.reason || "No reason given", actor.name, caseId);
  const told = (embed: Embed, appeal = false) => (settings.dm ? tell(ctx, target.id, dmCard(embed, appeal ? appealFor(settings, guild, caseId) : null)) : Promise.resolve(false));
  const given = what.reason ? `\n${DM.staffReason}\n${quoted(what.reason)}` : "";
  // Discord refused: the case goes, so History never lists what didn't happen.
  const failed = async (text: string) => { await dropCase(ctx, guild, caseId); return refuse("discord", text); };
  let reply: string;
  let length = "";
  if (what.action === "warn") {
    const active = await activeStrikes(ctx, guild, target.id, settings.strikesLast);
    const steps = parseSteps(settings.steps).steps;
    const step = stepFor(active, steps);
    reply = REPLY.warned(mention, active);
    const blocked = step && step.kind !== "timeout" ? await core.botMayActOn(guild, target.id, step.kind) : null;
    if (blocked) reply += ` ${blocked}`;
    else {
      await told({ title: DM.staffStrikeTitle(facts.name), description: [DM.theySaid, quoted(what.reason), DM.strikes(active, settings.strikesLast), nextStepSentence(nextStep(active, steps)), settings.appeals !== "off" ? DM.appealLine : ""].filter(Boolean).join("\n") }, true);
      if (step?.kind === "timeout") {
        const refused = await timeoutMember(ctx, guild, target, step.ms, audit);
        reply += refused ? ` ${refused.text}` : ` ${REPLY.stepRan(active, lengthWords(step.ms))}`;
        // camel's rate (or a backlog) says the bot will try again: it does, from the queue, as respond.ts does, for
        // this case only (runJob: not once it is undone or its strike removed).
        if (refused?.why === "rate" || refused?.why === "busy") await core.queue.add(guild, "timeout", [{ user: target.id, ms: step.ms, reason: audit, case: caseId }], "moderation");
        if (!refused) await ctx.sql.exec("update moderation_cases set timed_out_until = ? where guild_id = ? and case_id = ?", Date.now() + step.ms, guild, caseId);
      } else if (step) {
        await core.queue.add(guild, "remove", [{ user: target.id, name: target.name, action: step.kind, case: caseId, reason: what.reason }], "moderation");
      }
    }
  } else if (what.action === "timeout") {
    if (what.ms) {
      const refused = await timeoutMember(ctx, guild, target, what.ms, audit);
      if (refused) return failed(refused.text);
      length = lengthWords(what.ms);
      await ctx.sql.exec("update moderation_cases set timed_out_until = ? where guild_id = ? and case_id = ?", Date.now() + what.ms, guild, caseId);
      await told({ title: DM.timedOutTitle(facts.name, length), description: `${given.trim()}\n${DM.talkAgain(Date.now() + what.ms)}`.trim() }, true);
      reply = REPLY.timedOut(mention, length);
    } else {
      const refused = await timeoutMember(ctx, guild, target, 0, audit);
      if (refused) return failed(refused.text);
      reply = REPLY.lifted(mention);
    }
  } else if (what.action === "unban") {
    const refused = await removeMember(ctx, server, "unban", target, audit);
    if (refused) return failed(refused.text);
    await core.timers.cancel({ guild, kind: "unban", key: target.id });
    reply = REPLY.unbanned(mention);
  } else {
    const ban = what.action === "ban";
    length = ban && what.banFor ? lengthWords(what.banFor) : "";
    // Told first: once they're out they share no server with the bot, and its DM can't reach them. If Discord then
    // refuses (the bot's role is below theirs), the case goes and they're told it didn't happen.
    const sent = settings.dm && (await tell(ctx, target.id, removalDm(facts.name, what.action, { reason: what.reason, by: "staff", length, appeal: ban ? appealFor(settings, guild, caseId, true) : null })));
    const refused = await removeMember(ctx, server, what.action, target, audit, { deleteSeconds: what.deleteSeconds ?? 0 });
    if (refused) {
      await takeBackRemoval(ctx, server, caseId, target.id, ban, sent);
      // Camel's app's kicks and bans used for now is camel's cap, in core's words (the card, /mod and the page say them).
      return refuse(refused.why === "camelApp" ? "limit" : "discord", refused.text);
    }
    // Its time's end lifts this ban only (banTimeUp): the timer carries its case.
    if (ban && what.banFor) {
      await core.timers.set({ guild, kind: "unban", key: target.id, when: new Date(Date.now() + what.banFor), data: { name: target.name, case: caseId } });
    }
    const deleted = what.deleteSeconds === 3600 ? "the last hour" : what.deleteSeconds === 86_400 ? "the last day" : what.deleteSeconds ? "the last 7 days" : null;
    reply = ban ? REPLY.banned(mention, deleted) : REPLY.kicked(mention);
  }
  await staffCard(ctx, core, server, settings, (await getCase(ctx, guild, caseId))!, actor, length);
  await core.emit("moderation:case", { guild, user: target.id, case: caseId, rule: "", kind: what.action });
  return { ok: true, text: reply, case: caseId };
}

/** A staff action card: compact, "Timed out · by Ann", with Undo (where it can be undone) and History. */
async function staffCard(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, c: Case, actor: Actor, length: string): Promise<void> {
  const strikes = await activeStrikes(ctx, server.guild, c.user_id, settings.strikesLast);
  const embed: Embed = {
    title: CARD.staffTitle(TITLES[c.kind] ?? c.kind, escapeMarkdown(actor.name)), color: c.kind === "ban" || c.kind === "kick" ? COLORS.bad : COLORS.warn,
    fields: [
      { name: "Member", value: `${userMention(c.user_id)} ${escapeMarkdown(c.user_name)}`, inline: true },
      { name: "Strikes", value: CARD.strikesField(strikes, nextStep(strikes, parseSteps(settings.steps).steps)), inline: true },
      ...(c.reason ? [{ name: "Reason", value: fitText(c.reason, 300) }] : []),
      ...(length ? [{ name: "Length", value: length, inline: true }] : []),
    ],
    footer: { text: CARD.footer(c.case_id, c.user_id) },
  };
  await postCard(ctx, core, server, settings, c, { embed, kind: c.kind === "warn" || c.kind === "timeout" || c.kind === "ban" ? "staff" : "record" }, { exempt: true });
}

/** Undo a staff action (its card's Undo; undoCase in buttons.ts is the way in): lift the timeout, unban, or take the strike back. */
export async function undoStaff(ctx: Ctx, core: ModCore, server: Server, c: Case, by: Actor): Promise<Result> {
  // A ban's case (a ban, or a strike whose step banned them) takes the presser's own Ban Members, as the card's Ban
  // does, whether or not that ban still stands: asked first, so nothing is half done. One a newer ban or unban replaced
  // is refused, in words that follow what replaced it (replacedWords).
  const ban = (await banStates(ctx, server.guild, [c]))(c), unban = c.kind === "ban" && ban?.standing === true;
  if (ban && !(await mayDo(ctx, server, by.id, "ban"))) return refuse("permission", REPLY.noPermission("Ban Members", "unban"));
  if (ban?.replaced) return refuse("handled", replacedWords(core, ban));
  // Lifting a timeout takes Timeout Members, as setting one does.
  if (c.kind === "timeout" && !(await mayDo(ctx, server, by.id, "timeout"))) return refuse("permission", REPLY.noPermission("Timeout Members", "lift a timeout"));
  // Then who it is about: never their own case, and only below them (as giving it was).
  const theirs = await mayTakeBack(core, server.guild, by.id, c.user_id, "undo cases of");
  if (theirs) return theirs;
  // Whether its timeout (a staff timeout, or a warn's step) is still theirs is read before anything changes: unread, no.
  const now = (c.kind === "timeout" || c.kind === "warn") && timedOut(c) ? await timeoutNow(core, server.guild, c.user_id) : {};
  if (!now) return refuse("discord", REPLY.noAnswer);
  if (!(await handle(ctx, server.guild, [c.case_id], ["right"], "undone", by.id))) return refuse("handled", CARD.already(c.handled_by ? userMention(c.handled_by) : "someone"));
  const who = { id: c.user_id, name: c.user_name };
  const reason = auditReason("Undone", by.name, c.case_id);
  // Only the case's own timeout is lifted: one changed since (by staff above them, say) is theirs to keep.
  const lift = c.kind === "timeout" && timeoutStillOn(c, now);
  const refused = lift ? await timeoutMember(ctx, server.guild, who, 0, reason) : unban ? await removeMember(ctx, server, "unban", who, reason) : null;
  // Discord wouldn't (a member already out is as good): it is still on, so the case stands and Undo works again. A
  // timeout the bot's role isn't above can't be lifted any more than set: said as the lift.
  if (refused && refused.why !== "gone") {
    await handle(ctx, server.guild, [c.case_id], ["undone"], "right", "");
    if (lift && refused.why === "role") return refuse("bot", REPLY.cantLift(c.user_name || "them"));
    return refuse("discord", refusedWords(refused, "Press Undo again in a minute."));
  }
  if (unban) await core.timers.cancel({ guild: server.guild, kind: "unban", key: c.user_id });
  // A strike from staff may have pushed them to a timeout or a ban step: that goes with it.
  const lifted = await liftStepBan(ctx, core, server, c, by, "undone");
  const timeout = c.kind === "warn" ? await liftOwnTimeout(ctx, core, server, c, by, now) : false;
  await markCard(ctx, c, CARD.handled.undone, CARD.handledBy(userMention(by.id), Date.now()));
  const timeoutLine = lift ? "Their timeout is lifted." : c.timed_out_until > Date.now() ? REPLY.timeoutChanged : REPLY.timeoutOver;
  return { ok: true, text: `Undone. ${c.kind === "warn" ? "The strike is gone." : c.kind === "ban" ? "They're unbanned." : timeoutLine}${timeout === true ? " Their timeout is lifted too." : timeout ? ` ${timeout}` : ""}${lifted === true ? " They're unbanned too." : lifted ? ` ${lifted}` : ""}` };
}

/**
 * A timed ban's time is up: the bot unbans them and keeps the case, as /mod unban keeps one, so the ended ban no
 * longer stands (Undo or Accept on it then lifts nothing) and History says it ended. One Discord refused is dropped.
 * Only while the timer's own ban (`ban`, its case) still stands: not undone or accepted, and no newer ban or unban of
 * them since, in Discord too. A ban lifted early and given again is that newer case's, and stays. A timer set before
 * timers carried their case unbans as before.
 */
export async function banTimeUp(ctx: Ctx, server: Server, user: string, name: string, ban = 0): Promise<void> {
  if (ban) {
    const c = await getCase(ctx, server.guild, ban);
    const own = c && c.user_id === user && c.status !== "undone" && c.status !== "accepted" ? (await banStates(ctx, server.guild, [c]))(c) : null;
    if (!own?.standing) return;
  }
  const caseId = await newCase(ctx, server.guild, { user_id: user, user_name: name, kind: "unban", reason: "The ban's time is up", status: "right" });
  const refused = await removeMember(ctx, server, "unban", { id: user, name: name || "them" }, auditReason("The ban's time is up", null, caseId));
  if (refused) await dropCase(ctx, server.guild, caseId);
}

/** Which of the module's cases a camel bot's audit entry can carry the mark of, by what it did. */
const MARKED: Readonly<Record<string, readonly string[]>> = {
  ban: ["ban"], kick: ["kick"], unban: ["ban", "unban"], timeout: ["timeout", "untimeout", "warn", "remove", "urgent"],
};

/** Staff's bans, kicks and timeouts in Discord itself (the audit log): a case each, so History is complete, and no card. */
export async function recordStaffAction(event: AuditEvent, ctx: Ctx, core?: ModCore): Promise<void> {
  const { entry } = event;
  // This bot's own: camel writes "camel bot <name> (<its id>): " before every reason.
  if (!entry.target || entry.reason?.includes(`(${event.bot})`)) return;
  const timeout = entry.action === "memberUpdate" && entry.changes?.some(change => change.key === "communication_disabled_until");
  if (!["ban", "kick", "unban"].includes(entry.action) && !timeout) return;
  // And another camel bot's on this database: camel's own start, then the mark auditReason writes at the end,
  // " [case N]", of this member's case of what it did. A person's reason that cites a case ("see [case 12]") is a
  // person's action, and makes a case.
  const mark = /^camel bot .+ \(\d{15,21}\): .* \[case ([1-9]\d{0,9})\]$/s.exec(entry.reason ?? "");
  const marked = mark ? await getCase(ctx, event.guild, Number(mark[1])) : null;
  if (marked && marked.user_id === entry.target && MARKED[timeout ? "timeout" : entry.action]!.includes(marked.kind)) return;
  await newCase(ctx, event.guild, { user_id: entry.target, kind: `discord-${timeout ? "timeout" : entry.action}`, by_id: entry.user ?? "", reason: entry.reason ?? "", status: "right" }, core);
}

// ── History ──

const KIND_WORDS: Readonly<Record<string, string>> = {
  allowappeals: "Appeals allowed again by",
  warn: "Strike from", timeout: "Timed out by", untimeout: "Timeout lifted by", kick: "Kicked by", ban: "Banned by", unban: "Unbanned by", note: "Note from", purge: "Messages purged by",
  unstrike: "Strike removed by", "discord-ban": "Banned in Discord by", "discord-kick": "Kicked in Discord by", "discord-timeout": "Timed out in Discord by", "discord-unban": "Unbanned in Discord by",
};

function historyLine(c: Case): string {
  const head = `\`#${c.case_id}\` ${timestamp(c.at)}`;
  const undone = c.status === "undone" ? " · undone" : c.cleared ? " · strike removed" : "";
  if (!c.by_id && (c.kind === "remove" || c.kind === "urgent" || c.kind === "unsure")) {
    const what = c.kind === "unsure" ? "Unsure about" : "Removed for";
    return `${head} · ${what} ${ruleNameOf(c)}${c.strikes ? ` · ${plural(c.strikes, "strike")}` : ""} · by the bot${undone}`;
  }
  return `${head} · ${KIND_WORDS[c.kind] ?? c.kind} ${c.by_id ? userMention(c.by_id) : goneKinds.includes(c.kind) || c.kind === "unban" ? "the bot" : "someone"}${c.reason ? ` · '${fitText(c.reason, 80)}'` : ""}${undone}`;
}

/** A member's record: active strikes and the next step, their account, and 10 cases a page, with what staff can do. */
export async function historyCard(ctx: Ctx, server: Server, settings: ModSettings, target: Person, page: number) {
  const guild = server.guild;
  const strikes = await activeStrikes(ctx, guild, target.id, settings.strikesLast);
  const next = nextStep(strikes, parseSteps(settings.steps).steps);
  const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from moderation_cases where guild_id = ? and user_id = ?", guild, target.id);
  const pages = Math.max(1, Math.ceil((count?.n ?? 0) / 10));
  const at = Math.min(page, pages - 1);
  const cases = await ctx.sql.query<Case>("select * from moderation_cases where guild_id = ? and user_id = ? order by case_id desc limit 10 offset ?", guild, target.id, at * 10);
  const active = await ctx.sql.query<Case>(
    "select * from moderation_cases where guild_id = ? and user_id = ? and strikes > 0 and cleared = 0 and status not in ('undone', 'accepted') and at > ? order by case_id desc limit 25",
    guild, target.id, Date.now() - settings.strikesLast);
  const member = await ctx.discord.fetchMember(guild, target.id).catch(() => null);
  const name = escapeMarkdown(cases[0]?.user_name || target.name || member?.name || "Member");
  const rows: Row[] = [];
  if (active.length) rows.push({ type: "row", components: [{ type: "select", customId: `moderation:unstrike:${target.id}`, placeholder: "Remove a strike…", options: active.map(c => ({ value: String(c.case_id), label: fitText(`#${c.case_id} · ${c.by_id ? `from ${c.by_name || "staff"}` : ruleNameOf(c)}`, 100) })) }] });
  rows.push({ type: "row", components: [{ type: "button", customId: `moderation:note:${target.id}`, label: "Add a note", style: "secondary", modal: "moderation-note" }, ...actRow(target.id, 0).components] });
  const more = pager(`moderation:hist:${target.id}`, at, pages);
  if (more) rows.push(more);
  return card({
    title: `${name}'s record`, thumbnail: member?.avatar ?? target.avatar,
    text: [
      `**${plural(strikes, "strike")}** now.${next ? ` Next at ${next.at}, ${next.kind === "timeout" ? timeoutWords(next.ms) : `a ${next.kind}`}.` : ""} Each goes away ${lengthWords(settings.strikesLast)} after it was given.`,
      `Account made ${agoWords(Date.now() - accountMadeAt(target.id))}.${member?.joinedAt ? ` Joined ${agoWords(Date.now() - member.joinedAt)}.` : ""}`,
      cases.length ? cases.map(historyLine).join("\n") : "No cases yet.",
    ],
    color: COLORS.brand, rows,
  });
}

/**
 * Remove a strike (History's select): logged as a case, and the member is told how many they have now (`left`). Only
 * a strike of this member's that still counts, as History's list offers no other: anything else is refused without
 * words (History, drawn again, shows what is true).
 */
export async function removeStrike(ctx: Ctx, core: ModCore, guild: string, actor: Actor, member: string, caseId: number): Promise<Result<{ left: number }>> {
  const stop = await notStaff(ctx, core, guild, actor.id);
  if (stop) return stop;
  const settings = await core.settings(guild);
  const server = await readServer(ctx, guild);
  const c = await getCase(ctx, guild, caseId);
  // Only one that still counts (a stale History's select may offer one undone, accepted or past Strikes last).
  const counts = c && c.strikes > 0 && !c.cleared && c.status !== "undone" && c.status !== "accepted" && c.at > Date.now() - settings.strikesLast;
  if (!c || c.user_id !== member || !counts) return refuse(c ? "nothing" : "gone", "");
  const theirs = await mayTakeBack(core, guild, actor.id, member, "remove strikes of");
  if (theirs) return theirs;
  await ctx.sql.exec("update moderation_cases set cleared = 1 where guild_id = ? and case_id = ?", guild, caseId);
  await newCase(ctx, guild, { user_id: member, user_name: c.user_name, kind: "unstrike", by_id: actor.id, by_name: actor.name, reason: `#${caseId}`, status: "right" }, core);
  const left = await activeStrikes(ctx, guild, member, settings.strikesLast);
  if (settings.dm) await core.queue.add(guild, "dm", [{ user: member, message: DM.strikeRemoved((await serverFacts(ctx, server)).name, left), at: Date.now() }], "dm");
  return { ok: true, text: "", left };
}

/** Add a note to a member's record (History's form): the member isn't told. An empty one is refused without words. */
export async function addNote(ctx: Ctx, core: ModCore, guild: string, actor: Actor, member: string, note: string): Promise<Result> {
  const stop = await notStaff(ctx, core, guild, actor.id);
  if (stop) return stop;
  const text = note.trim();
  if (!text || !isId(member)) return refuse("nothing", "");
  await newCase(ctx, guild, { user_id: member, kind: "note", by_id: actor.id, by_name: actor.name, reason: fitText(text, 500), status: "right" }, core);
  return { ok: true, text: REPLY.noted };
}

// ── Purge ──

async function purge(event: CommandEvent, ctx: Ctx, core: ModCore, server: Server): Promise<void> {
  const count = Math.min(100, Math.max(1, Math.floor(Number(event.options.count ?? 0))));
  const only = typeof event.options.member === "string" ? event.options.member : null;
  const recent = deletesNow(server);
  if (recent >= BREAKER.holdDeletes) return void (await ctx.reply(privately(REPLY.purgeLimit(recent))));
  const fetched = await ctx.discord.fetchMessages(event.channel, { limit: 100 });
  const old = Date.now() - 14 * 86_400_000 + 60_000;
  const ids = fetched.filter(message => !message.author.bot && message.at > old && (!only || message.author.id === only)).slice(-count).map(message => message.id);
  if (!ids.length) return void (await ctx.reply(privately(REPLY.purgeNone)));
  const { deleted, done, refusal } = await deleteMessages(ctx, server, new Map([[event.channel, ids]]), auditReason("Purge", event.user.name));
  if (deleted) {
    // Kept as a case (on the member's record, when it was theirs) and told to the server log, as any bulk delete is.
    await newCase(ctx, server.guild, { user_id: only ?? "", kind: "purge", by_id: event.user.id, by_name: event.user.name, reason: `${plural(deleted, "message")} in ${channelMention(event.channel)}`, status: "right" }, core);
    await core.emit("moderation:deleted", { guild: server.guild, channel: event.channel, messages: fetched.filter(message => done.has(message.id)).map(message => ({ id: message.id, user: message.author.id, name: message.author.name, text: message.content, at: message.at })) });
  }
  await ctx.reply(privately(refusal && !deleted ? refusal.text || REPLY.purgeNone : REPLY.purged(deleted)));
}
