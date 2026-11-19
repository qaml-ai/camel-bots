// Tuning people out: `voice ignore-me` (anyone, for themselves) and `voice ignore member` (Moderate Members). Nothing a
// tuned-out person says reaches the call's voice or this code, and none of it is billed. Both are toggles. camel only
// ever adds to a running call's ignore list, so turning one on applies now and turning it off from the next call.
import type { CommandEvent, Ctx } from "camel-bots";
import { privately } from "../core/index.ts";
import { commandWords } from "./commands.ts";
import { IGNORE } from "./copy.ts";
import { applyIgnore, callIn } from "./calls.ts";
import { dropLinesOf } from "./notes.ts";
import type { VoiceCore } from "./settings.ts";
import { ignoreList, ignoredOf, MODERATOR, SELF } from "./store.ts";

async function setIgnored(ctx: Ctx, guild: string, user: string, name: string, ignored: number): Promise<void> {
  await ctx.sql.exec("insert into voice_people (guild_id, user_id, name, ignored, ignored_at) values (?, ?, ?, ?, ?) on conflict (guild_id, user_id) do update set ignored = excluded.ignored, ignored_at = excluded.ignored_at, name = coalesce(nullif(excluded.name, ''), voice_people.name)", guild, user, name, ignored, Date.now());
}

export async function ignoreMeCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const { id, name } = event.user;
  const was = await ignoredOf(ctx, guild, id);
  if (was === MODERATOR) return ctx.reply(privately(IGNORE.byModerator));
  const here = await callIn(ctx, guild);
  await setIgnored(ctx, guild, id, name, was === SELF ? 0 : SELF);
  if (was === SELF) return ctx.reply(privately(here ? `${IGNORE.off}\n${IGNORE.nextCall}` : IGNORE.off));
  // Tuned out: what they said before, kept for call notes, goes too.
  const lines = await dropLinesOf(ctx, guild, id);
  const listed = (await ignoreList(ctx, guild)).includes(id);
  // The call it is in may not take the list just now (camel said wait): then it starts with the next call.
  const applied = !listed || await applyIgnore(ctx, core, here);
  return ctx.reply(privately([IGNORE.on(commandWords(core)), IGNORE.firstWords, lines ? IGNORE.linesGone(lines) : "", applied ? "" : IGNORE.nextCall, listed ? "" : `-# ${IGNORE.full("yours")}`].filter(Boolean).join("\n")));
}

/** Set whether it hears a member, or toggle when `on` is omitted. Only a moderator's tune-out can be undone. */
export async function setListening(ctx: Ctx, core: VoiceCore, guild: string, member: string, who: { name: string; stored: string; bot: boolean }, on?: boolean): Promise<{ words: string; refused: boolean; changed: boolean }> {
  if (who.bot) return { words: IGNORE.bot, refused: true, changed: false };
  const { name } = who;
  const was = await ignoredOf(ctx, guild, member);
  if (was === SELF) return { words: IGNORE.theyAsked(name), refused: true, changed: false };
  if (on === false && was === MODERATOR) return { words: IGNORE.alreadyOff(name), refused: false, changed: false };
  if (on === true && was !== MODERATOR) return { words: IGNORE.alreadyOn(name), refused: false, changed: false };
  await setIgnored(ctx, guild, member, who.stored, was === MODERATOR ? 0 : MODERATOR);
  if (was === MODERATOR) return { words: IGNORE.memberOff(name), refused: false, changed: true };
  const listed = (await ignoreList(ctx, guild)).includes(member);
  const applied = !listed || await applyIgnore(ctx, core, await callIn(ctx, guild));
  return { words: [IGNORE.member(name), applied ? "" : IGNORE.nextCall, listed ? "" : `-# ${IGNORE.full("theirs")}`].filter(Boolean).join("\n"), refused: false, changed: true };
}

export async function ignoreMemberCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const target = String(event.options.member ?? "");
  const resolved = event.resolved?.users?.[target];
  const r = await setListening(ctx, core, guild, target, { name: resolved?.name ?? "That member", stored: resolved?.name ?? "", bot: resolved?.bot ?? false });
  return ctx.reply(privately(r.words));
}
