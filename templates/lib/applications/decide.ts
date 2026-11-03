// Deciding: Accept, Deny, Interview and Reopen, each from the review card, and Give role after a refusal. One guarded
// update lets one decision win when two reviewers press at once; then roles, the result in the thread, the card, the
// welcome post, and `applications:decided` (or `:reopened`) on the bus, in that order. A position that gives
// verification's Verified role asks verification to let them in (`verification:grant`), so the pass is its record.
import type { Ctx, InteractionEvent } from "camel-bots";
import { channelMention, errorText, fillTemplate, fitText, privately, userMention } from "../core/index.ts";
import { LOCK_ACCEPTED, LOCK_DENIED } from "./config.ts";
import { COPY } from "./copy.ts";
import { reviewerApp } from "./reviewers.ts";
import { refreshCard } from "./send.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { listPositions, saveApp, type App, type Outcome, type Position } from "./store.ts";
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
    }
  }
  const takeFailed: string[] = [];
  if (!result.failed.length && !result.outcome.grantFailed) {
    for (const role of position?.takeRoles ?? []) {
      if (member.roles.includes(role)) await ctx.discord.removeRole(guild, app.user_id, role, { reason }).then(() => result.taken.push(role), () => takeFailed.push(role));
    }
  }
  if (takeFailed.length) {
    result.failed.push(...takeFailed);
    result.outcome.takeFailed = takeFailed;
  }
  await core.problem(guild, "roles", result.failed.length ? (takeFailed.length ? COPY.roleTakeProblem(roleList(takeFailed)) : COPY.roleProblem(roleList(result.failed))) : null);
  return result;
}

/** What the reviewer typed in the form, or "" (the usual words). */
const typed = (event: InteractionEvent, field: string) => fitText((event.fields?.[field] ?? "").trim(), 1_000);

/** Accept and Deny (the forms `applications-message` and `applications-deny`, from `applications:accept|deny:{n}`). */
export async function decide(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, outcome: "accepted" | "denied"): Promise<void> {
  const app = await reviewerApp(event, ctx, core, number, true);
  if (!app) return;
  const guild = app.guild_id;
  const now = Date.now();
  const reason = typed(event, outcome === "accepted" ? "message" : "reason");
  const again = event.fields?.again ?? "wait";
  const reapply = outcome === "accepted" || again === "wait" ? null : again === "now" ? 0 : -1;
  // Write first: of two reviewers pressing at once, one wins and the other is told.
  if (!(await saveApp(ctx, app, { status: outcome, decided_at: now, decided_by: event.user.id, reason, reapply_at: reapply }, OPEN))) {
    await reviewerApp(event, ctx, core, number, true); // says who decided first
    return;
  }
  const settings = await core.settings(guild);
  const position = (await listPositions(ctx, guild)).find(found => found.id === app.position_id);
  const user = userMention(app.user_id);
  const words = reason ? [quote(safe(reason))] : [];
  const roles = outcome === "accepted" ? await changeRoles(ctx, core, app, position, `Accepted as ${app.position_name} by ${event.user.name}`) : null;
  const told = roles
    ? await tellApplicant(ctx, core, app, COPY.accepted(user, app.position_name), [...(roles.given.length ? [COPY.youHave(roleList(roles.given))] : []), ...words], LOCK_ACCEPTED)
    : await tellApplicant(ctx, core, app, COPY.denied(user, app.position_name), [...words, againLine(app, settings)], LOCK_DENIED);
  await saveApp(ctx, app, {
    given_roles: roles?.given ?? [], taken_roles: roles?.taken ?? [], failed_roles: roles?.failed ?? [],
    outcome: { ...roles?.outcome, ...(told ? {} : { threadGone: true }) },
  });
  await refreshCard(ctx, core, app);
  await core.timers.cancel({ guild, kind: "remind", key: String(number) });
  if (outcome === "accepted") await welcome(ctx, core, app, settings);
  await core.emit("applications:decided", {
    guild, number, user: app.user_id, name: app.user_name, position: { id: app.position_id, name: app.position_name },
    outcome, by: event.user.id, gaveRoles: app.given_roles, tookRoles: app.taken_roles,
  });
  await ctx.reply(privately(outcome === "accepted" ? COPY.acceptedDone(user) : COPY.deniedDone(user)));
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
export async function interview(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await reviewerApp(event, ctx, core, number, true);
  if (!app) return;
  if (!(await saveApp(ctx, app, { status: "interview" }, ["waiting"]))) return tell(ctx, COPY.gone);
  await core.timers.cancel({ guild: app.guild_id, kind: "remind", key: String(number) });
  for (const user of [app.user_id, event.user.id]) await ctx.discord.addMember(app.thread_id, user).catch(() => undefined);
  await ctx.discord.editThread(app.thread_id, { archived: false }).catch(() => undefined);
  const message = typed(event, "message");
  await say(ctx, core, app, [COPY.interview(userMention(app.user_id), userMention(event.user.id)), ...(message ? [quote(safe(message))] : [])].join("\n"));
  await refreshCard(ctx, core, app);
  await tell(ctx, COPY.interviewDone(userMention(app.user_id), channelMention(app.thread_id)));
}

/** Reopen (`applications:reopen:{n}`): a decision undone while its answers are kept, roles included. */
export async function reopen(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await reviewerApp(event, ctx, core, number);
  if (!app) return;
  const was = app.status;
  if ((was !== "accepted" && was !== "denied") || app.answers_deleted_at) return tell(ctx, COPY.cantReopen);
  const guild = app.guild_id, now = Date.now();
  const undo = { given: app.given_roles, taken: app.taken_roles, announce: [app.announce_message_id, app.announce_channel] as const };
  const changes = {
    status: "waiting" as const, reopened_by: event.user.id, reopened_at: now, decided_at: null, decided_by: "", reason: "", reapply_at: null,
    given_roles: [], taken_roles: [], failed_roles: [], outcome: null, announce_channel: "", announce_message_id: "",
  };
  if (!(await saveApp(ctx, app, changes, [was]))) return tell(ctx, COPY.gone);
  const reason = `Reopened by ${event.user.name}`;
  for (const role of undo.given) await ctx.discord.removeRole(guild, app.user_id, role, { reason }).catch(() => undefined);
  for (const role of undo.taken) await ctx.discord.addRole(guild, app.user_id, role, { reason }).catch(() => undefined);
  if (undo.announce[0]) await ctx.discord.delete(undo.announce[0], undo.announce[1]).catch(() => undefined);
  await ctx.discord.editThread(app.thread_id, { locked: false, archived: false }).catch(() => undefined);
  await ctx.discord.addMember(app.thread_id, app.user_id).catch(() => undefined);
  await say(ctx, core, app, COPY.reopened(userMention(app.user_id)));
  await refreshCard(ctx, core, app);
  const settings = await core.settings(guild);
  if (!app.reminded && settings.remindAfter > 0) await core.timers.set({ guild, kind: "remind", key: String(number), when: settings.remindAfter });
  await core.emit("applications:reopened", { guild, number, user: app.user_id, name: app.user_name, position: { id: app.position_id, name: app.position_name }, by: event.user.id, was });
  await tell(ctx, COPY.reopenedDone);
}

/** Give role (`applications:role:{n}`): the roles Discord refused, tried again (a take-away it refused is taken again). */
export async function giveRoleAgain(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number): Promise<void> {
  const app = await reviewerApp(event, ctx, core, number);
  if (!app || app.status !== "accepted") return;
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
}
