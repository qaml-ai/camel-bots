// Starting a conversation: every few hours a timer looks at the server's first chat channel. When it has been quiet
// for hours, it's daytime in the server's time zone, people are around, and its last starter got an answer (and none
// went out today), the character says something there to get people talking. A refusal to post shows on /settings.
import type { Ctx } from "camel-bots";
import type { Timer } from "../core/index.ts";
import { localDate, zonedParts } from "../core/index.ts";
import { STARTER } from "./config.ts";
import { BOT } from "./copy.ts";
import type { CharacterCore } from "./settings.ts";
import { HOUR, MINUTE, findConvo, setStarterNext } from "./store.ts";
import { say } from "./say.ts";

export async function starterTimer(timer: Timer, ctx: Ctx, core: CharacterCore): Promise<void> {
  const guild = timer.guild;
  // A preview fires timers early: judge by when it was due.
  const now = Math.max(Date.now(), timer.due);
  const settings = await core.settings(guild);
  const channel = settings.chatChannels[0];
  if (!settings.starter || !channel) {
    await setStarterNext(ctx, guild, null);
    return;
  }
  // The next check first, so a failure below (caught) leaves the timer going.
  const next = now + STARTER.everyHours * HOUR;
  await core.timers.set({ guild, kind: "starter", key: guild, when: new Date(next) });
  await setStarterNext(ctx, guild, next);
  try {
    await maybeStart(ctx, core, guild, channel, now);
  } catch (error) {
    core.log(`the starter couldn't run in ${guild}: ${String(error)}`);
  }
}

async function maybeStart(ctx: Ctx, core: CharacterCore, guild: string, channel: string, now: number): Promise<void> {
  const convo = await findConvo(ctx, guild, `c:${channel}`);
  if (convo && ((convo.quiet_until ?? 0) > now || (convo.hush_until ?? 0) > now)) return;
  if ((convo?.last_human_at ?? 0) > now - STARTER.quietHours * HOUR) return;
  const zone = await core.timezone(guild);
  const hour = zonedParts(now, zone).hour;
  if (hour < STARTER.dayFrom || hour >= STARTER.dayTo) return;
  if (convo?.starter_at && (!convo.starter_answered || localDate(convo.starter_at, zone) === localDate(now, zone))) return;
  if (await core.raid.get(guild)) return;
  if (!(await peopleAround(ctx, guild, now))) return;
  const said = await say(ctx, core, { guild, channel, prompt: BOT.starter, kind: "starter" });
  if (said.result === "sent" || said.result === "queued") {
    await ctx.sql.exec("update character_convos set starter_at = ?, starter_answered = 0 where guild_id = ? and key = ?", now, guild, `c:${channel}`);
    await core.problem(guild, "starter", null);
  } else if (said.result === "refused") {
    await core.problem(guild, "starter", `It couldn't start a conversation in <#${channel}>: ${said.text ?? "camel refused it"}`);
  }
}

/** Someone wrote in one of its channels here in the last hour, or enough members are online (read only here). */
async function peopleAround(ctx: Ctx, guild: string, now: number): Promise<boolean> {
  const [row] = await ctx.sql.query<{ at: number | null }>("select max(last_human_at) as at from character_convos where guild_id = ?", guild);
  if ((row?.at ?? 0) > now - STARTER.recentMinutes * MINUTE) return true;
  return (await ctx.discord.getServer(guild)).online >= STARTER.online;
}
