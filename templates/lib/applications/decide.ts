// Deciding: Accept, Deny, Interview and Reopen, each from the review card, and Give role after a refusal. One guarded
// update lets one decision win when two reviewers press at once; then roles, the result in the thread, the card, the
// welcome post, and `applications:decided` (or `:reopened`) on the bus, in that order. A position that gives
// verification's Verified role asks verification to let them in (`verification:grant`), so the pass is its record.
import type { Ctx, InteractionEvent } from "camel-bots";
import { channelMention, errorText, fillTemplate, fitText, userMention } from "../core/index.ts";
import { LOCK_ACCEPTED, LOCK_DENIED } from "./config.ts";
import { COPY } from "./copy.ts";
import { refreshRolesBack } from "./problems.ts";
import { refuse, reviewerCheck, type Actor, type Result } from "./reviewers.ts";
import { refreshCard } from "./send.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { saveApp, type App, type Outcome, type Position } from "./store.ts";
import { say, tell } from "./thread.ts";
import { quote, roleList, safe } from "./views.ts";

const OPEN = ["waiting", "interview"] as const;

/**
 * The result in the thread, pinging the applicant (added back first, in case they left it), then the thread archived
 * (and locked, with `lock`). Whether it was told.
 */
async function tellApplicant(ctx: Ctx, core: AppsCore, app: App, line: string, details: string[], lock: boolean): Promise<boolean> {
  if (!app.thread_id) return false;
  await ctx.discord.addMember(app.thread_id, app.user_id).catch(() => undefined);
  // The Sent message's Withdraw button goes first: a locked thread's buttons are best gone.
  if (app.sent_message_id) await ctx.discord.edit(app.sent_message_id, { content: COPY.sent, components: [] }, app.thread_id).catch(() => undefined);
  // Role mentions go in an embed, which never pings (another module may make role mentions ping).
  const told = await say(ctx, core, app, { content: line, ...(details.length ? { embeds: [{ description: details.join("\n") }] } : {}) });
  try {
    await ctx.discord.editThread(app.thread_id, { archived: true, ...(lock ? { locked: true } : {}) });
  } catch (error) {
    core.log(`application ${app.number}: thread not ${lock ? "locked" : "archived"}: ${errorText(error)}`);
  }
  return told !== null;
}

type RoleResult = { given: string[]; taken: string[]; failed: string[]; outcome: Outcome };

/**
 * Give the position's roles and take away its "takes away" roles. A refusal is kept, shown, and offered again. A
 * promotion takes nothing away unless every role it gives worked: a refused give would otherwise leave the member with
 * neither the role they applied for nor the one they had (Trial to Mod, say). A refused take-away is kept too.
 */
async function changeRoles(ctx: Ctx, core: AppsCore, app: App, position: Position | undefined, reason: string): Promise<RoleResult> {
  const guild = app.guild_id;
  const result: RoleResult = { given: [], taken: [], failed: [], outcome: {} };
  const give = position?.giveRoles ?? [];
  const member = await core.member(guild, app.user_id, { fresh: true });
  if (!member) return { ...result, outcome: { left: true } };
  if (!give.length) result.outcome.noRole = true;
  const verified = give.length ? await core.module("verification")?.verifiedRole(guild) : null;
  for (const role of give) {
    if (role === verified) {
      const [granted] = await core.emit("verification:grant", { guild, user: app.user_id, by: app.decided_by });
      if (granted !== true) result.outcome.grantFailed = true;
    } else if (!member.roles.includes(role)) {
      await ctx.discord.addRole(guild, app.user_id, role, { reason }).then(() => result.given.push(role), () => result.failed.push(role));
    } else if (app.given_roles.includes(role)) {
      // Still held from before a Reopen that couldn't take it back: the bot's, so on record still.
      result.given.push(role);
    }
  }
  // Still held from before a Reopen that couldn't take them back, and not given now (ruling 65): on record still, so a
  // Reopen takes them back, and the roles-back line stays for them.
  const kept = app.given_roles.filter(role => !give.includes(role) && member.roles.includes(role));
  if (kept.length) {
    result.given.push(...kept);
    result.outcome.kept = kept;
  }
  const takeFailed: string[] = [];
  if (!result.failed.length && !result.outcome.grantFailed) {
    for (const role of position?.takeRoles ?? []) {
      if (member.roles.includes(role)) await ctx.discord.removeRole(guild, app.user_id, role, { reason }).then(() => result.taken.push(role), () => takeFailed.push(role));
      else if (app.taken_roles.includes(role)) result.taken.push(role);
    }
  }
  if (takeFailed.length) {
    result.failed.push(...takeFailed);
    result.outcome.takeFailed = takeFailed;
  }
  await core.problem(guild, "roles", result.failed.length ? (takeFailed.length ? COPY.roleTakeProblem(roleList(takeFailed)) : COPY.roleProblem(roleList(result.failed))) : null);
  return result;
}

export async function decideApp(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, number: number, outcome: "accepted" | "denied", text: string, again: string): Promise<Result<RoleResult & { told: boolean }>> {
  const checked = await reviewerCheck(ctx, core, guild, actor.id, number, true);
  if (!checked.ok) return checked;
  const { app, position } = checked;
  const now = Date.now();
  const reason = fitText(text.trim(), 1_000);
  const reapply = outcome === "accepted" || again === "wait" ? null : again === "now" ? 0 : -1;
  // Write first: of two reviewers pressing at once, one wins and the other is told.
  if (!(await saveApp(ctx, app, { status: outcome, decided_at: now, decided_by: actor.id, reason, reapply_at: reapply }, OPEN))) {
    const latest = await reviewerCheck(ctx, core, guild, actor.id, number, true);
    return latest.ok ? refuse("decided", COPY.gone) : latest;
  }
  const settings = await core.settings(guild);
  const user = userMention(app.user_id);
  const words = reason ? [quote(safe(reason))] : [];
  const roles = outcome === "accepted" ? await changeRoles(ctx, core, app, position, `Accepted as ${app.position_name} by ${actor.name}`) : null;
  const givenNow = roles?.given.filter(role => !roles.outcome.kept?.includes(role)) ?? [];
  const told = roles
    ? await tellApplicant(ctx, core, app, COPY.accepted(user, app.position_name), [...(givenNow.length ? [COPY.youHave(roleList(givenNow))] : []), ...words], LOCK_ACCEPTED)
    : await tellApplicant(ctx, core, app, COPY.denied(user, app.position_name), [...words, againLine(app, settings)], LOCK_DENIED);
  // A Deny keeps what an earlier Reopen couldn't change back on record, so a Reopen of it tries again.
  await saveApp(ctx, app, {
    given_roles: roles?.given ?? app.given_roles, taken_roles: roles?.taken ?? app.taken_roles, failed_roles: roles?.failed ?? [],
    outcome: { ...roles?.outcome, ...(told ? {} : { threadGone: true }) },
  });
  // Accepted again, the kept roles the position gives are theirs by right; the others stay on the line (outcome.kept).
  if (roles) await refreshRolesBack(ctx, core, guild);
  await refreshCard(ctx, core, app);
  await core.timers.cancel({ guild, kind: "remind", key: String(number) });
  if (outcome === "accepted") await welcome(ctx, core, app, settings);
  await core.emit("applications:decided", {
    guild, number, user: app.user_id, name: app.user_name, position: { id: app.position_id, name: app.position_name },
    outcome, by: actor.id, gaveRoles: roles?.given ?? [], tookRoles: roles?.taken ?? [],
  });
  return { ok: true, text: outcome === "accepted" ? COPY.acceptedDone(user) : COPY.deniedDone(user), told,
    given: app.given_roles, taken: app.taken_roles, failed: app.failed_roles, outcome: app.outcome ?? {} };
}

/** When a denied applicant may apply again, in words. */
function againLine(app: App, settings: AppsSettings): string {
  if (app.reapply_at === -1) return COPY.againNever(app.position_name);
  if (app.reapply_at === 0 || settings.reapplyWait === 0) return COPY.againNow;
  return COPY.againOn((app.decided_at ?? Date.now()) + settings.reapplyWait);
}

/** The public welcome (Welcome accepted members in), when one is set. */
async function welcome(ctx: Ctx, core: AppsCore, app: App, settings: AppsSettings): Promise<void> {
  if (!settings.announceChannel) return;
  const text = fillTemplate(settings.announceText, { user: userMention(app.user_id), name: safe(app.user_name), position: app.position_name });
  const posted = await core.post({ guild: app.guild_id, channel: settings.announceChannel, purpose: "announce" }, text);
  if (posted.ok) await saveApp(ctx, app, { announce_channel: settings.announceChannel, announce_message_id: posted.id });
}

/** Interview (`applications:interview:{n}`, the `applications-message` form): the reviewer joins the thread and asks. */
export async function interviewApp(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, number: number, message: string): Promise<Result> {
  const checked = await reviewerCheck(ctx, core, guild, actor.id, number, true);
  if (!checked.ok) return checked;
  const { app } = checked;
  if (!(await saveApp(ctx, app, { status: "interview" }, ["waiting"]))) return refuse("state", COPY.gone);
  await core.timers.cancel({ guild: app.guild_id, kind: "remind", key: String(number) });
  for (const user of [app.user_id, actor.id]) await ctx.discord.addMember(app.thread_id, user).catch(() => undefined);
  await ctx.discord.editThread(app.thread_id, { archived: false }).catch(() => undefined);
  message = fitText(message.trim(), 1_000);
  await say(ctx, core, app, [COPY.interview(userMention(app.user_id), userMention(actor.id)), ...(message ? [quote(safe(message))] : [])].join("\n"));
  await refreshCard(ctx, core, app);
  return { ok: true, text: COPY.interviewDone(userMention(app.user_id), channelMention(app.thread_id)) };
}

/** Reopen (`applications:reopen:{n}`): a decision undone while its answers are kept, roles included. */
export async function reopenApp(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, number: number): Promise<Result<{ kept: string[]; notBack: string[] }>> {
  const checked = await reviewerCheck(ctx, core, guild, actor.id, number, false);
  if (!checked.ok) return checked;
  const { app } = checked;
  const was = app.status;
  if ((was !== "accepted" && was !== "denied") || app.answers_deleted_at) return refuse("state", COPY.cantReopen);
  // Reopening takes back the roles it gave and gives back the ones it took: role order, as acting on a member.
  if (app.given_roles.length || app.taken_roles.length) {
    const rank = await core.mayActOn(guild, actor.id, app.user_id, "change the roles of");
    if (rank) return refuse("rank", rank);
  }
  const now = Date.now();
  const undo = { given: app.given_roles, taken: app.taken_roles, announce: [app.announce_message_id, app.announce_channel] as const };
  // The roles stay on record until Discord changed each one back (below).
  const changes = {
    status: "waiting" as const, reopened_by: actor.id, reopened_at: now, decided_at: null, decided_by: "", reason: "", reapply_at: null,
    failed_roles: [], outcome: null, announce_channel: "", announce_message_id: "",
  };
  if (!(await saveApp(ctx, app, changes, [was]))) return refuse("gone", COPY.gone);
  const reason = `Reopened by ${actor.name}`;
  // Any failure, a busy Discord's too, keeps the role on record and says so: a thrown busy would undo the reopen while
  // Discord kept the roles it did change.
  const kept: string[] = [], notBack: string[] = [];
  for (const role of undo.given) await ctx.discord.removeRole(guild, app.user_id, role, { reason }).catch(() => { kept.push(role); });
  for (const role of undo.taken) await ctx.discord.addRole(guild, app.user_id, role, { reason }).catch(() => { notBack.push(role); });
  await saveApp(ctx, app, { given_roles: kept, taken_roles: notBack });
  const problem = kept.length || notBack.length ? COPY.reopenRolesProblem(userMention(app.user_id), roleList(kept), roleList(notBack), roleList([...kept, ...notBack])) : null;
  await refreshRolesBack(ctx, core, guild);
  if (undo.announce[0]) await ctx.discord.delete(undo.announce[0], undo.announce[1]).catch(() => undefined);
  await ctx.discord.editThread(app.thread_id, { locked: false, archived: false }).catch(() => undefined);
  await ctx.discord.addMember(app.thread_id, app.user_id).catch(() => undefined);
  await say(ctx, core, app, COPY.reopened(userMention(app.user_id)));
  await refreshCard(ctx, core, app);
  const settings = await core.settings(guild);
  if (!app.reminded && settings.remindAfter > 0) await core.timers.set({ guild, kind: "remind", key: String(number), when: settings.remindAfter });
  await core.emit("applications:reopened", { guild, number, user: app.user_id, name: app.user_name, position: { id: app.position_id, name: app.position_name }, by: actor.id, was });
  return { ok: true, text: problem ? `${COPY.reopenedDone} ${problem}` : COPY.reopenedDone, kept, notBack };
}


/** Give role (`applications:role:{n}`): the roles Discord refused, tried again (a take-away it refused is taken again). */
export async function retryRoles(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, number: number): Promise<Result<{ failed: string[] }>> {
  const checked = await reviewerCheck(ctx, core, guild, actor.id, number, false);
  if (!checked.ok) return checked;
  const { app } = checked;
  // Silent on a card, as before; with nothing failed it still clears the problem and redraws the card.
  if (app.status !== "accepted") return refuse("nothing", "");
  const given = [...app.given_roles], taken = [...app.taken_roles], failed: string[] = [];
  const refusedTake = new Set(app.outcome?.takeFailed ?? []);
  for (const role of app.failed_roles) {
    if (refusedTake.has(role)) await ctx.discord.removeRole(app.guild_id, app.user_id, role, { reason: `Accepted as ${app.position_name}` }).then(() => taken.push(role), () => failed.push(role));
    else await ctx.discord.addRole(app.guild_id, app.user_id, role, { reason: `Accepted as ${app.position_name}` }).then(() => given.push(role), () => failed.push(role));
  }
  const takeFailed = failed.filter(role => refusedTake.has(role));
  const allTakes = failed.length > 0 && takeFailed.length === failed.length;
  await core.problem(app.guild_id, "roles", failed.length ? (allTakes ? COPY.roleTakeProblem(roleList(failed)) : COPY.roleProblem(roleList(failed))) : null);
  await saveApp(ctx, app, { given_roles: given, taken_roles: taken, failed_roles: failed, outcome: { ...(app.outcome ?? {}), takeFailed: takeFailed.length ? takeFailed : undefined } });
  await refreshCard(ctx, core, app);
  return { ok: true, text: "", failed };
}

export async function decide(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, outcome: "accepted" | "denied"): Promise<void> {
  const text = event.fields?.[outcome === "accepted" ? "message" : "reason"] ?? "";
  const result = await decideApp(ctx, core, event.guild!, event.user, number, outcome, text, event.fields?.again ?? "wait");
  await tell(ctx, result.text);
}

export async function interview(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const result = await interviewApp(ctx, core, event.guild!, event.user, number, event.fields?.message ?? "");
  await tell(ctx, result.text);
}

export async function reopen(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const result = await reopenApp(ctx, core, event.guild!, event.user, number);
  await tell(ctx, result.text);
}

export async function giveRoleAgain(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const result = await retryRoles(ctx, core, event.guild!, event.user, number);
  if (result.text) await tell(ctx, result.text);
}
