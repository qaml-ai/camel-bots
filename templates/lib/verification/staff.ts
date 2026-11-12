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
import type { VerificationCore } from "./settings.ts";

/** Who is acting: their Discord id and name (a raid's reason names them). */
export type Actor = { id: string; name: string };

/**
 * Why not. staff: not staff here. timedOut: staff, but timed out now. permission: without the action's own Discord
 * permission (Kick Members to remove someone on Deny). target: the roles keep the actor off this member. gone: no such
 * person, or not in the server. handled: someone did it first, or it is done already. nothing: there is nothing to do.
 * discord: Discord didn't answer.
 */
export type Why = "staff" | "timedOut" | "permission" | "target" | "gone" | "handled" | "nothing" | "discord";
/** `text`: what a card answers its presser ("" when it answers by changing the card). `page`: the page's words. */
export type Refused = { ok: false; why: Why; text: string; page: string };
export type Result<T = unknown> = ({ ok: true; text: string; page: string } & T) | Refused;

/** The Discord permissions that make someone staff here, whatever their roles (as moderation's). */
export const STAFF_PERMISSIONS: readonly string[] = ["administrator", "manageServer", "manageMessages", "kick", "ban", "timeout"];
