// What a staff action answers, whoever asked for it. Each one is a plain function that takes the server, the person
// acting and ids, with no Discord event: a card's button calls it, and so can anything else of the bot's (a page).
// It makes every check itself (who may, the action's own Discord permission, the roles, camel's caps, "someone already
// did") and returns done, or a refusal in the words a card gives. The person's Discord permissions are read fresh on
// every call and never passed in: being let onto a page is no permission to moderate.
//   answerFlag, removeFlagged, undoCase, actOnMember (buttons.ts) · removeStrike, addNote (commands.ts)
//   answerAppeal, stopAppeals, allowAppeals (appeals.ts) · endRaid, banRaiders (raid.ts)
import type { Ctx } from "camel-bots";
import { fitText, isBusy } from "../core/index.ts";
import { CARD, REPLY } from "./copy.ts";
import { slash } from "./cases.ts";
import { mayPress } from "./exempt.ts";
import type { ModCore } from "./settings.ts";

/** Who is acting: their Discord id, and their name as cases and the audit log keep it. */
export type Actor = { id: string; name: string };

/**
 * Why not. staff: not staff here. permission: without the action's own Discord permission. gone: no such case, appeal
 * or raid in this server. handled: someone did it first. target: the roles keep the actor off this member. bot: they
 * keep the bot off them. limit: camel's cap on kicks and bans. discord: Discord refused. nothing: there is nothing to
 * do (no card offers this for that case), and no words, as Discord never had to say any.
 */
export type Why = "staff" | "permission" | "gone" | "handled" | "target" | "bot" | "limit" | "discord" | "nothing";
export type Refused = { ok: false; why: Why; text: string };
/** Done (`text`: what a card's button answers its presser), or refused. */
export type Result<T = unknown> = ({ ok: true; text: string } & T) | Refused;

export const refuse = (why: Why, text: string): Refused => ({ ok: false, why, text });

/** Digits, as every Discord id is (a button carries the bot's own; a page's is checked before anything is kept under it). */
export const isId = (id: string) => /^\d{1,20}$/.test(id);

/**
 * Words someone typed, held to `max` characters as the card's form holds them. A form's own text is never cut, whether
 * its limit counted an emoji as one character or as two: only longer text is (a form has a limit, another caller may not).
 */
export function formText(text: string, max: number): string {
  const words = text.trim();
  return [...words].length <= max ? words : fitText(words, max);
}

/**
 * Whether the actor may `verb` the member by role order (core's mayActOn), for a press: null when they may. A read of
 * theirs or the roles that Discord didn't answer refuses in words, for every moderator ("Discord didn't answer. Try
 * again in a minute."), never an error; a wait throws, as orNull's does.
 */
export async function mayActOnNow(core: ModCore, guild: string, actor: string, member: string, verb: string): Promise<Refused | null> {
  try {
    const refused = await core.mayActOn(guild, actor, member, verb);
    return refused ? refuse("target", refused) : null;
  } catch (error) {
    if (isBusy(error)) throw error;
    return refuse("discord", REPLY.noAnswer);
  }
}

/**
 * Taking something back (Undo, Accept, Remove strike, Allow appeals) is about the member the case is about: never the
 * person's own case, and only below their highest role, as giving it was (mayActOn, Discord's own rule). Null: they may.
 */
export async function mayTakeBack(core: ModCore, guild: string, actor: string, member: string, verb: string): Promise<Refused | null> {
  if (actor === member) return refuse("target", REPLY.ownCase);
  return mayActOnNow(core, guild, actor, member, verb);
}

/** Every action's first check, as a card's button makes it: null when the person is staff here (and not timed out), else the refusal. */
export async function notStaff(ctx: Ctx, core: ModCore, guild: string, user: string): Promise<Refused | null> {
  const may = await mayPress(ctx, core, guild, user);
  return may === true ? null : refuse("staff", may === "timedOut" ? REPLY.youreTimedOut : CARD.notStaff(slash(core, "setup")));
}
