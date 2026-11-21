// Staff's side: the review card in the staff channel (Approve, Deny with a reason, More), `pending` (who waits, oldest
// first, with Deny all), and `lookup` (someone's record, with Verify now or Remove verification, Reset, Unlink
// Minecraft). Every action checks staff permissions fresh. People are told what staff decided by a ping in #verify that
// deletes itself (a private reply can't change once its event is over), never by DM.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { idParts, pager, privately, timestamp, userMention, type Job } from "../core/index.ts";
import { GAME, TEXT, UNPING_MS, denyAllReason } from "./config.ts";
import { isVerified } from "./check.ts";
import type { VerificationCore, VerificationSettings } from "./settings.ts";
import { getLink, getMember, getServer, pending, saveMember, signalsOf, type Member } from "./store.ts";
import { buttons, madeAt, privateCard, reviewCard, sentence, span } from "./views.ts";
import { robloxLine } from "./roblox.ts";
import { STAFF_PERMISSIONS, approve, deny, denyAll, notStaff, removeVerification, resetRecord, unlinkMinecraft, verifyNow } from "./staff.ts";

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
export async function refreshCard(ctx: Ctx, core: VerificationCore, guild: string, row: Member, also?: string): Promise<void> {
  const message = await reviewMessage(core, guild, await core.settings(guild), row, false);
  if (row.review_message && row.review_channel) await ctx.discord.edit(row.review_message, message, row.review_channel).catch(error => core.log("review card not changed:", String(error)));
  if (also && also !== row.review_message) await ctx.discord.edit(also, message);
}

/** When someone waiting leaves (with joins): their card says so. */
export async function leftWhileWaiting(ctx: Ctx, core: VerificationCore, guild: string, row: Member): Promise<void> {
  if (row.status === "pending" && row.review_message) await refreshCard(ctx, core, guild, row);
}

/** Tell someone in #verify (the mention pings only them), deleted after 5 minutes. */
export async function tellInVerify(ctx: Ctx, core: VerificationCore, guild: string, text: string): Promise<void> {
  const channel = (await getServer(ctx, guild))?.panel_channel ?? null;
  const posted = await core.post({ guild, channel, purpose: "ping" }, text);
  if (posted.ok) await core.timers.set({ guild, kind: "unping", key: posted.id, when: UNPING_MS, data: { channel } });
}

/**
 * Whether the presser may view staff cards: their Discord permissions as this click carries them (`event.permissions`,
 * which is free), or the server's staff roles (General) or its owner. When not, they're told.
 */
export async function staffOnly(event: InteractionEvent, ctx: Ctx, core: VerificationCore): Promise<boolean> {
  if (event.permissions?.some(permission => STAFF_PERMISSIONS.includes(permission))) return true;
  const refusal = await notStaff(ctx, core, event.guild!, event.user.id);
  if (!refusal) return true;
  await ctx.reply(privately(refusal.text));
  return false;
}

const answer = (ctx: Ctx, event: InteractionEvent, message: LayoutMessage) => (event.message ? ctx.discord.edit(event.message.id, message) : ctx.reply(message).then(() => undefined));

/** The card's buttons: Approve, Deny (its form's submit, with the reason), More. */
export async function reviewClick(event: InteractionEvent, ctx: Ctx, core: VerificationCore, action: string, user: string): Promise<void> {
  const guild = event.guild!;
  if (action === "more") {
    if (!(await staffOnly(event, ctx, core))) return;
    await ctx.reply(await recordCard(ctx, core, guild, user, null));
    return;
  }
  const result = action === "ok"
    ? await approve(ctx, core, guild, event.user, user, event.message?.id)
    : await deny(ctx, core, guild, event.user, user, event.fields?.reason?.trim() || null, event.checked?.remove === true, event.message?.id);
  if (result.text) await ctx.reply(privately(result.text));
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
    await ctx.reply(await denyAllAsk(ctx, core, guild));
  } else if (what === "no") {
    await answer(ctx, event, privateCard(null, [TEXT.cancelled]));
  } else if (what === "yes") {
    const before = Number(idParts(event.customId)[2]);
    const result = await denyAll(ctx, core, guild, event.user, Number.isFinite(before) ? before : Date.now());
    await answer(ctx, event, privateCard(null, [result.text]));
  } else {
    await answer(ctx, event, await pendingCard(ctx, guild, Number(what) || 0));
  }
}

/** "Deny all 14?" with Deny all and Cancel (the raid alert's Deny everyone waiting asks the same), in raid mode's words or a calm day's. */
export async function denyAllAsk(ctx: Ctx, core: VerificationCore, guild: string): Promise<LayoutMessage> {
  const before = Date.now();
  return privateCard(null, [TEXT.denyAllAsk((await pending(ctx, guild)).total, denyAllReason(!!(await core.raid.get(guild))))], [buttons(
    { type: "button", customId: `verification:pend:yes:${before}`, label: TEXT.denyAllYes, style: "danger" },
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
  const act = action === "v" ? verifyNow : action === "x" ? resetRecord : action === "u" ? unlinkMinecraft : removeVerification;
  const result = await act(ctx, core, guild, event.user, user);
  if (!result.ok && (result.why === "staff" || result.why === "timedOut" || result.why === "unchecked")) {
    await ctx.reply(privately(result.text));
    return;
  }
  await answer(ctx, event, await recordCard(ctx, core, guild, user, result.text));
}
