// Staff's side: the review card in the staff channel (Approve, Deny with a reason, More), `pending` (who waits, oldest
// first, with Deny all), and `lookup` (someone's record, with Verify now or Remove verification, Reset, Unlink
// Minecraft). Every button here checks core.isStaff. People are told what staff decided by a ping in #verify that
// deletes itself (a private reply can't change once its event is over), never by DM.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { idParts, pager, privately, timestamp, userMention, type Job } from "../core/index.ts";
import { DENY_ALL_REASON, GAME, KICKS, TEXT, UNPING_MS } from "./config.ts";
import { isVerified } from "./check.ts";
import { changeRoles, grant, log } from "./gate.ts";
import type { VerificationCore, VerificationSettings } from "./settings.ts";
import { clearMisses, denyAllPending, dropLink, getLink, getMember, getServer, pending, saveMember, signalsOf, type Member } from "./store.ts";
import { buttons, madeAt, privateCard, reviewCard, sentence, span } from "./views.ts";
import { robloxLine } from "./roblox.ts";

const PAGE = 10;

/** Post someone's review card in the staff channel, and keep where it is (to change it when staff decide). */
export async function postReview(ctx: Ctx, core: VerificationCore, guild: string, settings: VerificationSettings, row: Member): Promise<void> {
  const posted = await core.post({ guild, channel: settings.staffChannel, purpose: "review" }, await reviewMessage(core, guild, settings, row, false));
  if (posted.ok) await saveMember(ctx, guild, row.user_id, { review_channel: settings.staffChannel, review_message: posted.id });
}

/** Someone's review card as it is now: their Roblox line (the roblox module's), and what staff decided. */
async function reviewMessage(core: VerificationCore, guild: string, settings: VerificationSettings, row: Member, ephemeral: boolean): Promise<LayoutMessage> {
  const outcome = row.status === "pending" ? undefined
    : row.status === "denied" ? { text: TEXT.saidNo(userMention(row.by), timestamp(row.at), row.deny_reason), good: false }
    : { text: TEXT.letIn(userMention(row.by), timestamp(row.at)), good: true };
  const roblox = await robloxLine(core, guild, row.user_id, TEXT.reviewRoblox);
  return reviewCard(row, { now: Date.now(), question: settings.question, roblox, ...(outcome ? { outcome } : {}), ephemeral });
}

/** Change someone's card in the staff channel (and `also`, the private copy a staff member pressed on). */
async function refreshCard(ctx: Ctx, core: VerificationCore, guild: string, row: Member, also?: string): Promise<void> {
  const message = await reviewMessage(core, guild, await core.settings(guild), row, false);
  if (row.review_message && row.review_channel) await ctx.discord.edit(row.review_message, message, row.review_channel).catch(error => core.log("review card not changed:", String(error)));
  if (also && also !== row.review_message) await ctx.discord.edit(also, message);
}

/** When someone waiting leaves (with joins): their card says so. */
export async function leftWhileWaiting(ctx: Ctx, core: VerificationCore, guild: string, row: Member): Promise<void> {
  if (row.status === "pending" && row.review_message) await refreshCard(ctx, core, guild, row);
}

/** Tell someone in #verify (the mention pings only them), deleted after 5 minutes. */
async function tellInVerify(ctx: Ctx, core: VerificationCore, guild: string, text: string): Promise<void> {
  const channel = (await getServer(ctx, guild))?.panel_channel ?? null;
  const posted = await core.post({ guild, channel, purpose: "ping" }, text);
  if (posted.ok) await core.timers.set({ guild, kind: "unping", key: posted.id, when: UNPING_MS, data: { channel } });
}

/** Discord permissions that make someone staff to verification, whatever their roles (an admin whose role was never
 * added to /settings' staff roles). As moderation's `STAFF_PERMISSIONS`. */
const STAFF_PERMISSIONS: readonly string[] = ["administrator", "manageServer", "manageMessages", "kick", "ban", "timeout"];

/**
 * Whether the presser may act as staff here: their Discord permissions as this click carries them (`event.permissions`,
 * which is free), or the server's staff roles (General) or its owner. When not, they're told.
 */
export async function staffOnly(event: InteractionEvent, ctx: Ctx, core: VerificationCore): Promise<boolean> {
  if (event.permissions?.some(permission => STAFF_PERMISSIONS.includes(permission))) return true;
  if (await core.isStaff(event.guild!, event.user.id)) return true;
  await ctx.reply(privately(TEXT.onlyStaff));
  return false;
}

const answer = (ctx: Ctx, event: InteractionEvent, message: LayoutMessage) => (event.message ? ctx.discord.edit(event.message.id, message) : ctx.reply(message).then(() => undefined));

/** The card's buttons: Approve, Deny (its form's submit, with the reason), More. */
export async function reviewClick(event: InteractionEvent, ctx: Ctx, core: VerificationCore, action: string, user: string): Promise<void> {
  const guild = event.guild!;
  if (!(await staffOnly(event, ctx, core))) return;
  if (action === "more") {
    await ctx.reply(await recordCard(ctx, core, guild, user, null));
    return;
  }
  const row = await getMember(ctx, guild, user);
  if (row?.status !== "pending") {
    await ctx.reply(privately(!row ? TEXT.alreadyDone : row.status === "denied" ? TEXT.alreadySaidNo(userMention(row.by)) : TEXT.alreadyLetIn(userMention(row.by))));
    return;
  }
  const settings = await core.settings(guild);
  if (action === "ok") {
    const result = await grant({ ctx, core, guild, settings, person: { id: user, name: row.name }, now: Date.now() }, "staff", { by: event.user.id, newHere: true });
    await refreshCard(ctx, core, guild, (await getMember(ctx, guild, user)) ?? row, event.message?.id);
    if (result === "ok" || result === "queued") await tellInVerify(ctx, core, guild, TEXT.pingLetIn(userMention(user)));
    else await ctx.reply(privately(result === "left" ? TEXT.leftServer : TEXT.roleRefused));
    return;
  }
  const reason = event.fields?.reason?.trim() || null;
  const denied = await saveMember(ctx, guild, user, { status: "denied", by: event.user.id, at: Date.now(), deny_reason: reason, denials: row.denials + 1 });
  // A claimed name isn't kept for someone turned away, so it can't hold the real owner up.
  if (GAME === "minecraft") await dropLink(ctx, guild, user);
  await refreshCard(ctx, core, guild, denied, event.message?.id);
  await tellInVerify(ctx, core, guild, TEXT.pingLooked(userMention(user)));
  await log(core, guild, settings, TEXT.log.denied(userMention(event.user.id), userMention(user), reason), false);
  if (KICKS && event.checked?.remove) await core.queue.add(guild, "kick", [{ user, reason: reason ?? TEXT.auditTurnedAway }], "moderation");
}

/** `/verify pending`, and its page buttons. */
export async function pendingCommand(event: CommandEvent, ctx: Ctx): Promise<void> {
  await ctx.reply(await pendingCard(ctx, event.guild!, 0));
}

async function pendingCard(ctx: Ctx, guild: string, page: number): Promise<LayoutMessage> {
  const { rows, total } = await pending(ctx, guild, page, PAGE);
  if (!total) return privateCard(null, [TEXT.pendingNone]);
  const now = Date.now();
  const lines = rows.map(row => TEXT.pendingLine(userMention(row.user_id), span(now - row.at), span(now - row.account_at), sentence(row.reason)));
  return privateCard(TEXT.pendingTitle(total), lines, [
    rows.length ? { type: "row", components: [{ type: "select", customId: "verification:pend:pick", placeholder: TEXT.reviewSomeone, options: rows.map(row => ({ label: row.name || row.user_id, value: row.user_id })) }] } : null,
    pager("verification:pend", page, Math.ceil(total / PAGE)),
    total >= 2 ? buttons({ type: "button", customId: "verification:pend:all", label: TEXT.denyAll(total), style: "danger" }) : null,
  ]);
}

/** The pending list's pages, Review someone, Deny all (asked first: yes, no). */
export async function pendingClick(event: InteractionEvent, ctx: Ctx, core: VerificationCore): Promise<void> {
  const guild = event.guild!;
  if (!(await staffOnly(event, ctx, core))) return;
  const what = idParts(event.customId)[1] ?? "";
  if (what === "pick") {
    const row = await getMember(ctx, guild, event.values?.[0] ?? "");
    await ctx.reply(row ? await reviewMessage(core, guild, await core.settings(guild), row, true) : privately(TEXT.alreadyDone));
  } else if (what === "all") {
    await ctx.reply(await denyAllAsk(ctx, guild));
  } else if (what === "no") {
    await answer(ctx, event, privateCard(null, [TEXT.cancelled]));
  } else if (what === "yes") {
    // No pings: the cards change through the queue.
    const denied = await denyAllPending(ctx, guild, event.user.id, DENY_ALL_REASON);
    const cards = denied.filter(row => row.review_message).map(row => ({ user: row.user_id }));
    if (cards.length) await core.queue.add(guild, "card", cards, "other");
    await answer(ctx, event, privateCard(null, [TEXT.deniedAll(denied.length)]));
  } else {
    await answer(ctx, event, await pendingCard(ctx, guild, Number(what) || 0));
  }
}

/** "Deny all 14?" with Deny all and Cancel (the raid alert's Deny everyone waiting asks the same). */
export async function denyAllAsk(ctx: Ctx, guild: string): Promise<LayoutMessage> {
  return privateCard(null, [TEXT.denyAllAsk((await pending(ctx, guild)).total)], [buttons(
    { type: "button", customId: "verification:pend:yes", label: TEXT.denyAllYes, style: "danger" },
    { type: "button", customId: "verification:pend:no", label: TEXT.cancel, style: "secondary" },
  )]);
}

/** The queue's card changes (after Deny all). */
export async function cardJob(job: Job, ctx: Ctx, core: VerificationCore): Promise<void> {
  const row = await getMember(ctx, job.guild, (job.data as { user: string }).user);
  if (row) await refreshCard(ctx, core, job.guild, row);
}

/** `/verify lookup member`. */
export async function lookupCommand(event: CommandEvent, ctx: Ctx, core: VerificationCore): Promise<void> {
  await ctx.reply(await recordCard(ctx, core, event.guild!, String(event.options.member), null));
}

/** Someone's record: how they got in (or why not), their account, misses today, the rules, their game accounts. */
async function recordCard(ctx: Ctx, core: VerificationCore, guild: string, user: string, notice: string | null): Promise<LayoutMessage> {
  const now = Date.now();
  const row = await getMember(ctx, guild, user);
  const member = await core.member(guild, user, { fresh: true });
  const settings = await core.settings(guild);
  const status = !row || row.status === "started" ? TEXT.recordNone
    : row.status === "pending" ? TEXT.recordWaiting(timestamp(row.at))
    : row.status === "denied" ? TEXT.recordTurnedAway(userMention(row.by), row.deny_reason)
    : row.status === "removed" ? TEXT.recordRemoved
    : row.by ? TEXT.recordLetIn(userMention(row.by))
    : TEXT.recordVerified(span(now - row.at), TEXT.how[row.via] ?? "");
  const misses = (await signalsOf(ctx, guild, user, 0)).today;
  const minecraft = GAME === "minecraft" ? await getLink(ctx, guild, user) : null;
  const id = (action: string) => `verification:rec:${action}:${user}`;
  return privateCard(member?.name || row?.name || user, [
    notice && `> ${notice}`, status,
    TEXT.reviewWho(userMention(user), span(now - madeAt(user)), member ? span(now - member.joinedAt) : null),
    misses > 0 && TEXT.recordMisses(misses),
    row?.rules_at ? TEXT.recordRules(timestamp(row.rules_at)) : null,
    minecraft && TEXT.recordMinecraft(minecraft.account_name, minecraft.edition),
    await robloxLine(core, guild, user, TEXT.recordRoblox),
  ], [buttons(
    member && (isVerified(member, settings)
      ? { type: "button", customId: id("r"), label: TEXT.removeVerification, style: "danger" }
      : { type: "button", customId: id("v"), label: TEXT.verifyNow, style: "success" }),
    { type: "button", customId: id("x"), label: TEXT.reset, style: "secondary" },
    minecraft && { type: "button", customId: id("u"), label: TEXT.unlinkMinecraft, style: "secondary" },
  )]);
}

/** The record's buttons: v (Verify now), r (Remove verification), x (Reset), u (Unlink Minecraft). */
export async function recordClick(event: InteractionEvent, ctx: Ctx, core: VerificationCore, action: string, user: string): Promise<void> {
  const guild = event.guild!;
  if (!(await staffOnly(event, ctx, core))) return;
  await answer(ctx, event, await recordCard(ctx, core, guild, user, await recordAction(event, ctx, core, action, user)));
}

/** What a record's button did, said for the card. */
async function recordAction(event: InteractionEvent, ctx: Ctx, core: VerificationCore, action: string, user: string): Promise<string> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const who = userMention(user);
  const member = await core.member(guild, user);
  if (action === "x") {
    const row = await getMember(ctx, guild, user);
    await saveMember(ctx, guild, user, { break_until: 0, deny_reason: null, ...(row?.status === "denied" ? { status: "started" as const } : {}) });
    await clearMisses(ctx, guild, user);
    return TEXT.resetDone(who);
  }
  if (action === "u") {
    await dropLink(ctx, guild, user);
    return TEXT.unlinked(who);
  }
  if (!member) return TEXT.notInServer;
  if (action === "v") {
    const result = await grant({ ctx, core, guild, settings, person: { id: user, name: member.name }, now: Date.now() }, "manual", { by: event.user.id, newHere: true });
    return result === "refused" ? TEXT.roleRefused : TEXT.verifiedNow(who);
  }
  // Remove verification: the roles go, and they verify again from the start. Role order first, as moderation's actions do.
  const refused = await core.mayActOn(guild, event.user.id, user, "take roles from");
  if (refused) return refused;
  await saveMember(ctx, guild, user, { status: "removed", by: event.user.id, at: Date.now() });
  const held = [settings.verifiedRole, ...settings.alsoGive].filter((role): role is string => !!role && member.roles.includes(role));
  await changeRoles(ctx, core, guild, user, settings.unverifiedRole ? [settings.unverifiedRole] : [], held);
  return TEXT.removedNow(who);
}
