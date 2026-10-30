// The channel check: before a post, an event or a reminder is saved to a channel, can the bot post there later? There
// is no "can I post there?" call, so it reads one message back (fetchMessages, `history: true`), which refuses as a
// later send would when the bot isn't added there, can't see it, or it's gone. Any list back, even an empty one,
// passes. Send Messages and Embed Links can't be seen this way: those show on the first real post (deliver.ts). The
// result is kept 10 minutes in announce_checks; Check again and Resume read it fresh.
import type { Ctx } from "camel-bots";
import { channelMention, errorText, isBusy, fillTemplate } from "../core/index.ts";
import { classifyRefusal } from "../core/post.ts";
import type { AnnounceCore } from "./settings.ts";
import { TEXT } from "./config.ts";

export type Check = "ok" | "busy" | "not_added" | "no_access" | "gone";
const TRUSTED_MS = 10 * 60_000;

export async function checkChannel(ctx: Ctx, core: AnnounceCore, guild: string, channel: string, fresh = false): Promise<Check> {
  if (!fresh) {
    const [kept] = await ctx.sql.query<{ result: Check; at: number }>("select result, at from announce_checks where guild_id = ? and channel_id = ?", guild, channel);
    if (kept && kept.at > Date.now() - TRUSTED_MS) return kept.result;
  }
  let result: Check = "ok", busy = false;
  try {
    await ctx.discord.fetchMessages(channel, { limit: 1 });
  } catch (error) {
    const said = errorText(error);
    busy = isBusy(error) || classifyRefusal(said) === "busy";
    const kind = busy ? "busy" : classifyRefusal(said);
    // An unfinished check grants nothing: a timer checks again, and the form stays open.
    result = kind === "not_added" || kind === "no_access" || kind === "gone" ? kind : "busy";
  }
  // A busy answer proves nothing either way: it isn't kept, and an older answer it replaces goes.
  if (result === "busy") {
    if (busy) await core.timers.set({ guild, kind: "check", key: channel, when: 60_000 });
    await ctx.sql.exec("delete from announce_checks where guild_id = ? and channel_id = ?", guild, channel);
  } else await ctx.sql.exec(
    "insert into announce_checks (guild_id, channel_id, result, at) values (?, ?, ?, ?) on conflict (guild_id, channel_id) do update set result = excluded.result, at = excluded.at",
    guild, channel, result, Date.now(),
  );
  return result;
}

/** The line a preview shows for a check: what's wrong and how to fix it, or that it's fine. */
export function checkLine(check: Check, channel: string, busyText: string = TEXT.checkBusy): string {
  const values = { channel: channelMention(channel) };
  if (check === "ok") return fillTemplate(TEXT.canPost, values);
  if (check === "busy") return fillTemplate(busyText, values);
  return fillTemplate(check === "not_added" ? TEXT.notAdded : check === "no_access" ? TEXT.noAccess : TEXT.channelGone, values);
}

/** Whether a check lets something be saved there. */
export const passes = (check: Check) => check === "ok";
