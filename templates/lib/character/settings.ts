// The character's settings, as /settings shows them (in this order). Change a default here; staff change the values per
// server. DMs use these defaults.
import type { Ctx } from "camel-bots";
import type { Core, Settings, SettingValues } from "../core/index.ts";
import { CONTENT_LEVELS, DAILY_REPLIES, JOIN_IN_DEFAULT } from "./config.ts";
import { utcDay } from "./store.ts";
import { armStarter } from "./listen.ts";

export const SETTINGS = {
  chatChannels: {
    kind: "channels", label: "Chat channels", max: 10, channelTypes: ["text", "thread", "voice"],
    help: "Here it answers every message, not only the ones for it. Pick a channel made for talking with it. (With the help desk in this bot, its help channels stay the help desk's.)",
  },
  quietChannels: { kind: "channels", label: "Quiet channels", max: 25, help: "It never talks here, even when someone talks to it." },
  joinIn: {
    kind: "choice", label: "Joining in", default: JOIN_IN_DEFAULT,
    choices: {
      off: "Never. It only answers when someone talks to it.",
      rarely: "Rarely. A few times a day, at most once an hour in a channel.",
      sometimes: "Sometimes. Up to 20 times a day, at most every 20 minutes in a channel.",
    },
    help: "When it may join a conversation by itself. Only in channels where someone talked to it today. Anyone can tell it to stop.",
  },
  starter: {
    kind: "toggle", label: "Starts conversations", default: true,
    help: "When its first chat channel has been quiet for hours in the daytime and people are around, it starts a conversation there. Once a day at most.",
  },
  content: { kind: "choice", label: "Content", default: "teen", choices: CONTENT_LEVELS, help: "What it may talk about here." },
  pictures: { kind: "toggle", label: "Pictures", default: true, help: "It makes a picture when someone asks for one. A few a day per person." },
  memory: { kind: "toggle", label: "Memory", default: true, help: "It remembers what people tell it about themselves. Each person can see and clear theirs." },
  serverNotes: {
    kind: "text", label: "What it should know", default: "", max: 1000,
    help: "Facts about this server it can use, like its theme, inside jokes and events. Anyone may hear them.",
  },
  dailyReplies: {
    kind: "number", label: "Replies a day", default: DAILY_REPLIES, min: 20, max: 20_000, integer: true,
    help: "The most it answers in this server each day. Then it rests until midnight UTC. This saves the bot's AI budget.",
  },
} as const satisfies Settings;

export type CharacterCore = Core<typeof SETTINGS>;
export type CharacterSettings = SettingValues<typeof SETTINGS>;

/** What changing settings does besides storing them, for /settings (index.ts) and the dashboard's character_set alike. */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: CharacterCore): Promise<void> {
  const settings = await core.settings(guild);
  if (changed.includes("memory")) {
    // Off: notes stop being saved and used now, and the sweep deletes them 30 days later (unless it's on again).
    await ctx.sql.exec(
      `insert into character_servers (guild_id, day, memory_off_at) values (?, ?, ?)
         on conflict (guild_id) do update set memory_off_at = case when excluded.memory_off_at is null then null else coalesce(character_servers.memory_off_at, excluded.memory_off_at) end`,
      guild, utcDay(Date.now()), settings.memory ? null : Date.now(),
    );
    // A DM conversation uses the notes of every place that has Memory on: told again, for those with notes here.
    await ctx.sql.exec("update character_people set notes_rev = notes_rev + 1 where guild_id = '' and user_id in (select user_id from character_notes where guild_id = ?)", guild);
  }
  if (changed.includes("chatChannels") || changed.includes("starter")) await armStarter(core, ctx, guild, settings, null, Date.now());
}
