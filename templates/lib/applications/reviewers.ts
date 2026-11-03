// Who reviews: the server's owner, or a member with one of the position's reviewer roles; when it has none, the
// Reviewer roles setting; when that is empty, the General page's staff roles; when those are empty too, whoever posted
// the panel (so an admin who isn't the owner can try it at once). One fetchMember and one getServer an event.
import type { Ctx, InteractionEvent } from "camel-bots";
import { hasAnyRole, privately, userMention } from "../core/index.ts";
import { COPY } from "./copy.ts";
import type { AppsCore } from "./settings.ts";
import { getApp, getState, listPositions, type App } from "./store.ts";

/** Whether they own the server: core.isStaff with no roles to match is the owner check, read once an event. */
const isOwner = (core: AppsCore, guild: string, user: string) => core.isStaff(guild, user, []);

/** Whether `user` may review applications for a position with these reviewer roles (empty: the usual reviewers). */
export async function canReview(ctx: Ctx, core: AppsCore, guild: string, user: string, positionRoles: readonly string[]): Promise<boolean> {
  const roles = positionRoles.length ? positionRoles : (await core.settings(guild)).reviewerRoles;
  const member = await core.member(guild, user);
  if (roles.length) return hasAnyRole(member?.roles ?? [], roles) || isOwner(core, guild, user);
  // core.isStaff is the staff roles or the owner.
  if ((await core.staffRoles(guild)).length) return core.isStaff(guild, user, member?.roles ?? []);
  return (await getState(ctx, guild)).setup_by === user || isOwner(core, guild, user);
}

/** Whether `user` reviews any position here (the ping list, records). */
export async function canReviewAny(ctx: Ctx, core: AppsCore, guild: string, user: string): Promise<boolean> {
  if (await canReview(ctx, core, guild, user, [])) return true;
  const own = (await listPositions(ctx, guild)).flatMap(position => position.reviewerRoles);
  return own.length > 0 && hasAnyRole((await core.member(guild, user))?.roles ?? [], own);
}

const DECIDED: Record<string, string> = { accepted: "accepted", denied: "denied", withdrawn: "withdrew" };

/**
 * The application a review button or form names, for its reviewers only (never the applicant, even if staff): null
 * once it has said why not. `open`: it must still be waiting or in interview.
 */
export async function reviewerApp(event: InteractionEvent, ctx: Ctx, core: AppsCore, number: number, open = false): Promise<App | null> {
  const guild = event.guild!;
  const app = await getApp(ctx, guild, number);
  const position = app && (await listPositions(ctx, guild)).find(found => found.id === app.position_id);
  let refusal: string | null = null;
  if (!app || app.status === "drafting" || app.status === "cancelled" || app.status === "expired") refusal = COPY.gone;
  else if (!(await canReview(ctx, core, guild, event.user.id, position?.reviewerRoles ?? []))) refusal = COPY.notReviewer;
  else if (app.user_id === event.user.id) refusal = COPY.ownApplication;
  else if (open && app.status !== "waiting" && app.status !== "interview") refusal = COPY.decidedAlready(userMention(app.decided_by), DECIDED[app.status] ?? app.status, app.decided_at ?? 0);
  if (refusal) await ctx.reply(privately(refusal));
  return refusal ? null : app;
}
