// What a staff action answers, whoever asked for it. Each one is a plain function that takes the server, the person
// acting and ids, with no Discord event: a card's button or command calls it, and so does the dashboard (dashboard.ts).
// It makes every check itself (staff, not timed out, the action's own Discord permission, the roles, the state now)
// and returns done or a refusal, in the card's words (`text`, which may hold mentions) and the page's (`page`, which
// never does). The person's Discord permissions are read fresh on every call and never passed in: being let onto a
// page is no permission to act.
//   approve, deny, denyAll (the review card, /verify pending, the raid alert) · verifyNow, removeVerification,
//   resetRecord, unlinkMinecraft (/verify lookup's record) · raidOn, raidEnd, raidKeep (the alert, /verify raid) ·
//   postPanelAgain (the page; setup's Post it again posts where setup runs)
import type { Ctx } from "camel-bots";
import { errorText, fitText, isBusy, timestamp, userMention } from "../core/index.ts";
import { DAY, DENY_ALL_CHUNK, DENY_ALL_MOST, GAME, KICKS, PAGE, TEXT, denyAllReason } from "./config.ts";
import { changeRoles, grant, log } from "./gate.ts";
import { alertCard, startRaid } from "./raid.ts";
import { refreshCard, tellInVerify } from "./review.ts";
import { postPanel } from "./setup.ts";
import type { VerificationCore } from "./settings.ts";
import { clearMisses, denyAllPending, dropLink, getMember, getServer, pending, saveMember, type Member } from "./store.ts";
import { plain, sentence, span } from "./views.ts";
import { removeNow } from "./join.ts";

/** Who is acting: their Discord id and name (a raid's reason names them). */
export type Actor = { id: string; name: string };

/**
 * Why not. staff: not staff here. timedOut: staff, but timed out now. unchecked: the host won't say what the actor's
 * Discord permissions are (a server reached by a public link that allowed neither roles nor moderation). permission:
 * without the action's own Discord permission (Kick Members to remove someone on Deny). own: their own record. target:
 * the roles keep the actor off this member. gone: no such person, or not in the server. handled: someone did it first,
 * or it is done already. nothing: there is nothing to do. discord: Discord didn't answer.
 */
export type Why = "staff" | "timedOut" | "unchecked" | "permission" | "own" | "target" | "gone" | "handled" | "nothing" | "discord";
/** `text`: what a card answers its presser ("" when it answers by changing the card). `page`: the page's words. */
export type Refused = { ok: false; why: Why; text: string; page: string };
export type Result<T = unknown> = ({ ok: true; text: string; page: string } & T) | Refused;

/** The Discord permissions that make someone staff here, whatever their roles (as moderation's). */
export const STAFF_PERMISSIONS: readonly string[] = ["administrator", "manageServer", "manageMessages", "kick", "ban", "timeout"];

const refuse = (why: Why, text: string, page: string): Refused => ({ ok: false, why, text, page });
const done = (text: string, page: string): Result => ({ ok: true, text, page });

/**
 * Someone's Discord permissions here: null when Discord won't say (not in the server, or a failed read), "unchecked"
 * when the host refuses the read itself (a server reached by a public link that allowed neither roles nor moderation:
 * "This server hasn't allowed …", as core's page door tells it). A busy Discord throws.
 */
async function permissionsOf(ctx: Ctx, guild: string, user: string): Promise<readonly string[] | null | "unchecked"> {
  try { return await ctx.discord.memberPermissions(guild, user); }
  catch (error) {
    if (isBusy(error)) throw error;
    return errorText(error).startsWith("This server hasn't allowed ") ? "unchecked" : null;
  }
}

/**
 * Staff roles need the member read too, so a timeout cannot leave those powers on. Discord leaves a timed-out member
 * View Channel and Read Message History at most, so a moderator by permission reads as no staff while timed out: when
 * that is all they hold, their member is read too, and a timeout is said as one (as core's page door says it).
 */
export async function staffMay(ctx: Ctx, core: VerificationCore, guild: string, user: string): Promise<boolean | "timedOut" | "unchecked"> {
  let member = (await core.staffRoles(guild)).length ? await core.member(guild, user) : null;
  let staff = await core.isStaff(guild, user, member?.roles);
  if (!staff) {
    const held = await permissionsOf(ctx, guild, user);
    if (held === "unchecked") return held;
    staff = !!held?.some(permission => STAFF_PERMISSIONS.includes(permission));
    if (held && !staff && held.every(permission => permission === "view" || permission === "history")) {
      member ??= await core.member(guild, user).catch(error => { if (isBusy(error)) throw error; return null; });
      return (member?.timedOutUntil ?? 0) > Date.now() ? "timedOut" : false;
    }
  }
  return staff && (member?.timedOutUntil ?? 0) > Date.now() ? "timedOut" : staff;
}

export async function notStaff(ctx: Ctx, core: VerificationCore, guild: string, user: string): Promise<Refused | null> {
  const may = await staffMay(ctx, core, guild, user);
  if (may === "unchecked") return refuse("unchecked", TEXT.cantCheck, PAGE.refusal.cantCheck);
  return may === true ? null : may === "timedOut" ? refuse("timedOut", TEXT.timedOut, PAGE.refusal.timedOut) : refuse("staff", TEXT.onlyStaff, PAGE.refusal.staff);
}

/** Staff never decide their own record: a reviewer approving or resetting themselves is a hole. */
const ownRecord = (actor: Actor, member: string) => member === actor.id ? refuse("own", TEXT.ownRecord, PAGE.refusal.own) : null;

/** Whether the actor may remove `member`: the roles' order (moderation's kick rule); a failed read refuses in words. */
async function mayRemove(core: VerificationCore, guild: string, actor: Actor, member: string): Promise<Refused | null> {
  try {
    const why = await core.mayActOn(guild, actor.id, member, "kick");
    return why ? refuse("target", why, plain(why)) : null;
  } catch (error) {
    if (isBusy(error)) throw error;
    return refuse("discord", TEXT.noAnswer, PAGE.refusal.busy);
  }
}

/** A previous decision, with the card's mention and a plain name for the page. */
async function handled(core: VerificationCore, guild: string, actor: Actor, row: Member | null): Promise<Refused> {
  const text = !row ? TEXT.alreadyDone : row.status === "denied" ? TEXT.alreadySaidNo(userMention(row.by)) : TEXT.alreadyLetIn(userMention(row.by));
  if (!row || row.status === "started" || row.status === "removed") return refuse("handled", text, PAGE.refusal.notWaiting);
  let name = sentence(PAGE.staffMember);
  if (row.by === actor.id) name = sentence(PAGE.you);
  else if (row.by) {
    try {
      const found = await core.member(guild, row.by);
      name = fitText(plain(found?.name ?? ""), 100) || name;
    } catch (error) { if (isBusy(error)) throw error; }
  }
  return refuse("handled", text, row.status === "denied" ? PAGE.refusal.saidNo(name) : PAGE.refusal.letIn(name));
}

export async function approve(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor, member: string, also?: string): Promise<Result> {
  const refused = (await notStaff(ctx, core, guild, actor.id)) ?? ownRecord(actor, member);
  if (refused) return refused;
  const row = await getMember(ctx, guild, member);
  if (row?.status !== "pending") return handled(core, guild, actor, row);
  // Someone who left isn't let in for when they come back (Deny still records a decision). grant reads the same member,
  // once an event, so it never finds them gone.
  if (!(await core.member(guild, member))) return refuse("gone", TEXT.notInServer, PAGE.refusal.notIn);
  const result = await grant({ ctx, core, guild, settings: await core.settings(guild), person: { id: member, name: row.name }, now: Date.now() }, "staff", { by: actor.id, newHere: true });
  await refreshCard(ctx, core, guild, (await getMember(ctx, guild, member)) ?? row, also);
  if (result === "ok" || result === "queued") await tellInVerify(ctx, core, guild, TEXT.pingLetIn(userMention(member)));
  return done(result === "refused" ? TEXT.roleRefused : "", result === "ok" ? PAGE.done.approved : result === "queued" ? PAGE.done.queued : PAGE.done.roleRefused);
}

export async function deny(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor, member: string, reason: string | null, remove: boolean, also?: string): Promise<Result> {
  const refused = (await notStaff(ctx, core, guild, actor.id)) ?? ownRecord(actor, member);
  if (refused) return refused;
  const row = await getMember(ctx, guild, member);
  if (row?.status !== "pending") return handled(core, guild, actor, row);
  // "Also remove them": the presser's Kick Members and the roles' order, before anything is written.
  const kick = KICKS && remove;
  if (kick) {
    const held = await permissionsOf(ctx, guild, actor.id);
    if (held === "unchecked") return refuse("unchecked", TEXT.cantCheck, PAGE.refusal.cantCheck);
    if (!held?.some(permission => permission === "kick" || permission === "administrator")) return refuse("permission", TEXT.needKick, PAGE.refusal.kick);
    const target = await mayRemove(core, guild, actor, member);
    if (target) return target;
  }
  const settings = await core.settings(guild);
  const denied = await saveMember(ctx, guild, member, { status: "denied", by: actor.id, at: Date.now(), deny_reason: reason, denials: row.denials + 1 });
  // A claimed name must not hold the real owner up after a denial.
  if (GAME === "minecraft") await dropLink(ctx, guild, member);
  await refreshCard(ctx, core, guild, denied, also);
  await log(core, guild, settings, TEXT.log.denied(userMention(actor.id), userMention(member), reason), false);
  // The removal comes after the denial, which stands whatever Camel's app's kick limit says. The ping tells them to
  // press Verify, so it goes only to someone who stays in the server for now.
  const removed = kick ? await removeNow(ctx, core, guild, member, reason ?? TEXT.auditTurnedAway) : "none";
  if (removed !== "removed") await tellInVerify(ctx, core, guild, TEXT.pingLooked(userMention(member)));
  if (typeof removed === "object") return done(TEXT.deniedNotRemoved(removed.limit), PAGE.done.deniedNotRemoved(removed.limit));
  return done("", removed === "removed" ? PAGE.done.deniedRemoved : removed === "queued" ? PAGE.done.deniedQueued : PAGE.done.denied);
}

export async function denyAll(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor, before: number): Promise<Result<{ count: number }>> {
  const refused = await notStaff(ctx, core, guild, actor.id);
  if (refused) return refused;
  // What they're told follows raid mode at the press: a raid's words only while there is one.
  const { denied, more } = await denyAllPending(ctx, guild, actor.id, denyAllReason(!!(await core.raid.get(guild))), before, DENY_ALL_CHUNK, DENY_ALL_MOST);
  // No pings: the cards change through the queue.
  const cards = denied.filter(row => row.review_message).map(row => ({ user: row.user_id }));
  if (cards.length) await core.queue.add(guild, "card", cards, "other");
  const count = denied.length, left = (await pending(ctx, guild)).total - more;
  return { ok: true, text: TEXT.deniedAll(count, more), page: PAGE.done.deniedAll(count, more, left), count };
}

export async function verifyNow(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor, member: string): Promise<Result> {
  const refused = (await notStaff(ctx, core, guild, actor.id)) ?? ownRecord(actor, member);
  if (refused) return refused;
  const found = await core.member(guild, member);
  if (!found) return refuse("gone", TEXT.notInServer, PAGE.refusal.notIn);
  const result = await grant({ ctx, core, guild, settings: await core.settings(guild), person: { id: member, name: found.name }, now: Date.now() }, "manual", { by: actor.id, newHere: true });
  return done(result === "refused" ? TEXT.roleRefused : TEXT.verifiedNow(userMention(member)), result === "refused" ? PAGE.done.verifyRefused : PAGE.done.verified);
}

export async function removeVerification(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor, member: string): Promise<Result> {
  const refused = (await notStaff(ctx, core, guild, actor.id)) ?? ownRecord(actor, member);
  if (refused) return refused;
  const found = await core.member(guild, member);
  if (!found) return refuse("gone", TEXT.notInServer, PAGE.refusal.notIn);
  try {
    const why = await core.mayActOn(guild, actor.id, member, "take roles from");
    if (why) return refuse("target", why, why);
  } catch (error) {
    if (isBusy(error)) throw error;
    return refuse("discord", TEXT.noAnswer, PAGE.refusal.busy);
  }
  const settings = await core.settings(guild);
  await saveMember(ctx, guild, member, { status: "removed", by: actor.id, at: Date.now() });
  const held = [settings.verifiedRole, ...settings.alsoGive].filter((role): role is string => !!role && found.roles.includes(role));
  // Said as it went: the roles taken, on their way (queued), or refused (the bot's role is below one of them).
  const roles = await changeRoles(ctx, core, guild, member, settings.unverifiedRole ? [settings.unverifiedRole] : [], held);
  if (roles === "refused") return done(TEXT.removedRefused(userMention(member)), PAGE.done.removedRefused);
  return done(TEXT.removedNow(userMention(member)), roles === "queued" ? PAGE.done.removedQueued : PAGE.done.removed);
}

export async function resetRecord(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor, member: string): Promise<Result> {
  const refused = (await notStaff(ctx, core, guild, actor.id)) ?? ownRecord(actor, member);
  if (refused) return refused;
  const row = await getMember(ctx, guild, member);
  await saveMember(ctx, guild, member, { break_until: 0, deny_reason: null, ...(row?.status === "denied" ? { status: "started" as const } : {}) });
  await clearMisses(ctx, guild, member);
  return done(TEXT.resetDone(userMention(member)), PAGE.done.reset);
}

export async function unlinkMinecraft(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor, member: string): Promise<Result> {
  const refused = (await notStaff(ctx, core, guild, actor.id)) ?? ownRecord(actor, member);
  if (refused) return refused;
  await dropLink(ctx, guild, member);
  return done(TEXT.unlinked(userMention(member)), PAGE.done.unlinked);
}

export async function raidOn(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor, ms: number): Promise<Result> {
  const refused = await notStaff(ctx, core, guild, actor.id);
  if (refused) return refused;
  if (!Number.isFinite(ms) || ms < 5 * 60_000 || ms > DAY) return refuse("nothing", TEXT.raidBadLength, PAGE.refusal.length);
  await startRaid(ctx, core, guild, await core.settings(guild), TEXT.raidByStaff(actor.name), true, ms);
  const raid = await core.raid.get(guild);
  return done(raid ? TEXT.raidOnUntil(timestamp(raid.until)) : TEXT.raidIsOff, raid ? PAGE.done.raidOn(span(raid.until - Date.now())) : PAGE.done.raidOff);
}

export async function raidEnd(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor): Promise<Result> {
  const refused = await notStaff(ctx, core, guild, actor.id);
  if (refused) return refused;
  await core.raid.end(guild, actor.id);
  return done(TEXT.raidIsOff, PAGE.done.raidOff);
}

export async function raidKeep(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor): Promise<Result> {
  const refused = await notStaff(ctx, core, guild, actor.id);
  if (refused) return refused;
  const raid = await core.raid.get(guild);
  // Raid mode can end between the alert's or the page's look and the press: there's nothing to keep, and they're told so.
  if (!raid) return refuse("nothing", TEXT.raidIsOff, PAGE.refusal.raidOff);
  await core.raid.start(guild, { by: "verification", reason: raid.reason, ms: 120 * 60_000, force: true });
  const now = await core.raid.get(guild), server = await getServer(ctx, guild);
  if (now && server?.alert_message && server.alert_channel) {
    await ctx.discord.edit(server.alert_message, await alertCard(ctx, guild, await core.settings(guild), now), server.alert_channel).catch(error => core.log("raid alert not changed:", String(error)));
  }
  return done(now ? TEXT.raidOnUntil(timestamp(now.until)) : TEXT.raidIsOff, PAGE.done.raidKept);
}

export async function postPanelAgain(ctx: Ctx, core: VerificationCore, guild: string, actor: Actor): Promise<Result> {
  const refused = await notStaff(ctx, core, guild, actor.id);
  if (refused) return refused;
  const settings = await core.settings(guild), server = await getServer(ctx, guild);
  if (!settings.verifiedRole || !server?.panel_channel) return refuse("nothing", TEXT.pageNotSetUp(core.command("setup")), PAGE.refusal.notSetUp(core.command("setup")));
  let text: string;
  try { text = await postPanel(ctx, core, guild, server.panel_channel); }
  catch (error) { if (isBusy(error)) throw error; return refuse("discord", TEXT.noAnswer, PAGE.refusal.busy); }
  return text === TEXT.panelRefused ? refuse("discord", text, PAGE.refusal.panel) : done(text, PAGE.done.posted);
}
