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
import { ignoreList } from "./store.ts";

/** voice_people.ignored: they asked, or a moderator tuned them out. */
const SELF = 1, MODERATOR = 2;

async function ignoredOf(ctx: Ctx, guild: string, user: string): Promise<number> {
  const [row] = await ctx.sql.query<{ ignored: number }>("select ignored from voice_people where guild_id = ? and user_id = ?", guild, user);
  return row?.ignored ?? 0;
}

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

export async function ignoreMemberCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const target = String(event.options.member ?? "");
  const resolved = event.resolved?.users?.[target];
  if (resolved?.bot) return ctx.reply(privately(IGNORE.bot));
  const name = resolved?.name ?? "That member";
  const was = await ignoredOf(ctx, guild, target);
  if (was === SELF) return ctx.reply(privately(IGNORE.theyAsked(name)));
  await setIgnored(ctx, guild, target, resolved?.name ?? "", was === MODERATOR ? 0 : MODERATOR);
  if (was === MODERATOR) return ctx.reply(privately(IGNORE.memberOff(name)));
  const listed = (await ignoreList(ctx, guild)).includes(target);
  const applied = !listed || await applyIgnore(ctx, core, await callIn(ctx, guild));
  return ctx.reply(privately([IGNORE.member(name), applied ? "" : IGNORE.nextCall, listed ? "" : `-# ${IGNORE.full("theirs")}`].filter(Boolean).join("\n")));
}
