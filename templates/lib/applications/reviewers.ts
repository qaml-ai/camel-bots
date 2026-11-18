// Who reviews: the server's owner, or a member with one of the position's reviewer roles; when it has none, the
// Reviewer roles setting; when that is empty, the General page's staff roles; when those are empty too, whoever posted
// the panel, while they still manage the server.
import type { Ctx, InteractionEvent } from "camel-bots";
import { hasAnyRole, privately, userMention } from "../core/index.ts";
import { COPY } from "./copy.ts";
import type { AppsCore } from "./settings.ts";
import { getApp, getState, listPositions, type App, type Position } from "./store.ts";

export type Actor = { id: string; name: string };
export type Why = "gone" | "reviewer" | "own" | "timedOut" | "decided" | "state" | "staff" | "invalid" | "full" | "discord" | "nothing" | "rank";
export type Refused = { ok: false; why: Why; text: string };
export type Result<T = unknown> = ({ ok: true; text: string } & T) | Refused;
export const refuse = (why: Why, text: string): Refused => ({ ok: false, why, text });

/** Whether they own the server: core.isStaff with no roles to match is the owner check, read once an event. */
const isOwner = (core: AppsCore, guild: string, user: string) => core.isStaff(guild, user, []);

/** Whether `user` may review applications for a position with these reviewer roles (empty: the usual reviewers). */
export async function canReview(ctx: Ctx, core: AppsCore, guild: string, user: string, positionRoles: readonly string[]): Promise<boolean> {
  const roles = positionRoles.length ? positionRoles : (await core.settings(guild)).reviewerRoles;
  const member = await core.member(guild, user);
  if (roles.length) return hasAnyRole(member?.roles ?? [], roles) || isOwner(core, guild, user);
  // core.isStaff is the staff roles or the owner.
  if ((await core.staffRoles(guild)).length) return core.isStaff(guild, user, member?.roles ?? []);
  if (await isOwner(core, guild, user)) return true;
  if ((await getState(ctx, guild)).setup_by !== user) return false;
  try {
    const permissions = await ctx.discord.memberPermissions(guild, user);
    return permissions?.some(p => p === "manageServer" || p === "administrator") === true;
  } catch {
    return false;
  }
}

/** Whether `user` reviews any position here (the ping list, records). */
export async function canReviewAny(ctx: Ctx, core: AppsCore, guild: string, user: string): Promise<boolean> {
  if (await canReview(ctx, core, guild, user, [])) return true;
  const own = (await listPositions(ctx, guild)).flatMap(position => position.reviewerRoles);
  return own.length > 0 && hasAnyRole((await core.member(guild, user))?.roles ?? [], own);
}

const DECIDED: Record<string, string> = { accepted: "accepted", denied: "denied", withdrawn: "withdrew" };

/** Whether `user` may act on a position's applications now: a reviewer of it, and not timed out. */
export async function reviewState(ctx: Ctx, core: AppsCore, guild: string, user: string, positionRoles: readonly string[]): Promise<"ok" | "reviewer" | "timedOut"> {
  if (!(await canReview(ctx, core, guild, user, positionRoles))) return "reviewer";
  return ((await core.member(guild, user))?.timedOutUntil ?? 0) > Date.now() ? "timedOut" : "ok";
}

export const isSent = (app: App) => app.status !== "drafting" && app.status !== "cancelled" && app.status !== "expired";
export const isOpen = (app: App) => app.status === "waiting" || app.status === "interview";

/**
 * The application a review action names, for its reviewers only (never the applicant, even if staff), checked fresh:
 * in the order gone, not a reviewer, their own, timed out, and (with `open`) still waiting or in interview.
 */
export async function reviewerCheck(ctx: Ctx, core: AppsCore, guild: string, user: string, number: number, open = false):
  Promise<{ ok: true; app: App; position: Position | undefined } | Refused> {
  const app = await getApp(ctx, guild, number);
  if (!app || !isSent(app)) return refuse("gone", COPY.gone);
  const position = (await listPositions(ctx, guild)).find(found => found.id === app.position_id);
  const state = await reviewState(ctx, core, guild, user, position?.reviewerRoles ?? []);
  if (state === "reviewer") return refuse(state, COPY.notReviewer);
  if (app.user_id === user) return refuse("own", COPY.ownApplication);
  if (state === "timedOut") return refuse(state, COPY.timedOut);
  if (open && !isOpen(app)) return refuse("decided", COPY.decidedAlready(userMention(app.decided_by), DECIDED[app.status] ?? app.status, app.decided_at ?? 0));
  return { ok: true, app, position };
}

/** reviewerCheck for a card's button or form: null once it has said why not. */
export async function reviewerApp(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, open = false): Promise<App | null> {
  const result = await reviewerCheck(ctx, core, event.guild!, event.user.id, number, open);
  if (result.ok) return result.app;
  await ctx.reply(privately(result.text));
  return null;
}
