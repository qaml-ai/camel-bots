// Getting one Twitch or feed event to every server that follows the channel. The event comes once per bot, with no
// server: its rows say which servers. The first FAN_PER_EVENT servers run in the event while it has time; the rest
// get a `fan` timer due now, so a streamer in 80 servers never holds the bot's other events up. Each server's part
// runs in its own savepoint: an error undoes only that server's writes, shows on its /settings, and the others go on.
import type { Ctx, Json } from "camel-bots";
import { errorText, isBusy } from "../core/index.ts";
import { FAN_PER_EVENT, FEATURED } from "./config.ts";
import type { StreamsCore } from "./settings.ts";
import { anyFollow, getRow, newRow, rowsFor, saveRow, type Channel, type Platform } from "./store.ts";

/** A Twitch channel as an event names it. */
export interface Streamer { id: string; login: string; name: string; url: string; avatar: string | null }
/** A live stream: from the event, with what a stream read added (mature, tags, a late title). */
export interface LiveStream { id: string; startedAt: number; thumbnail: string; title: string | null; game: string | null; mature: boolean | null; tags: string[] }
/** The module's own problem words a page may match (dashboard.ts), so a stored text is never shown. */
export const NO_ALERTS_CHANNEL = "Pick an Alerts channel on this page.";
export const ALERT_FAILED = "An alert failed. The bot's owner can see why in its logs.";
/** The last past broadcast, for the end card (`createdAt` tells whether it is this stream's). */
export interface Broadcast { url: string; thumbnail: string; seconds: number; createdAt: number }
export interface Video { id: string; url: string; short: boolean; title: string; published: number | null; author: string | null }

/** What one server is to do, as a `fan` timer keeps it. */
export type Payload =
  | { action: "online"; streamer: Streamer; stream: LiveStream }
  | { action: "offline"; streamer: Streamer; at: number; replay: Broadcast | null }
  | { action: "video"; channel: string; video: Video };

/** A payload's timer key: one per Twitch channel (the newest event wins), one per YouTube video. */
export const fanKey = (payload: Payload) => (payload.action === "video" ? `youtube:${payload.channel}:${payload.video.id}` : `twitch:${payload.streamer.login}`);

/** Run `part` for each server's row: in this event while it has time, the rest from timers at once. */
export async function fanOut(ctx: Ctx, core: StreamsCore, rows: readonly Channel[], payload: Payload, part: (row: Channel) => Promise<void>): Promise<void> {
  let done = 0;
  for (const row of rows) {
    if (done < FAN_PER_EVENT && core.timeLeft() > 3_000) {
      done++;
      await inServer(ctx, core, row.guild_id, payload, () => part(row));
    } else {
      await later(core, row.guild_id, payload, 0);
    }
  }
}

/** Try a server's part again later (Discord said wait), or the rest of a fan-out. */
export async function later(core: StreamsCore, guild: string, payload: Payload, ms: number): Promise<void> {
  await core.timers.set({ guild, kind: "fan", key: fanKey(payload), when: ms, data: payload as unknown as Json });
}

/** One server's part, alone: its writes undone if it throws, the error shown on that server's /settings. */
export async function inServer(ctx: Ctx, core: StreamsCore, guild: string, payload: Payload, part: () => Promise<void>): Promise<void> {
  try {
    await ctx.shared.sql.transaction(part);
  } catch (error) {
    if (isBusy(error)) return later(core, guild, payload, 30_000);
    core.log(`${payload.action} in ${guild} failed: ${errorText(error)}`);
    // No history entry: the throw may have come after the alert posted (an edit, a save), and its writes, a rename's
    // included, are undone. The problem says it in fixed words, on /settings and the page; the error is in the log.
    await core.problem(guild, payload.action === "video" ? "video" : "live", ALERT_FAILED);
  }
}

/** A `fan` timer: the server's row as it is now, and its part. */
export async function rowNow(ctx: Ctx, guild: string, payload: Payload): Promise<Channel | null> {
  if (payload.action === "video") return getRow(ctx, guild, "youtube", payload.channel);
  const [row] = (await rowsFor(ctx, "twitch", payload.streamer.login, payload.streamer.id)).filter(found => found.guild_id === guild);
  return row ?? null;
}

/** Where a server's alerts go when no channel is set: its system channel (where Discord posts joins), or none. */
export async function systemChannel(ctx: Ctx, guild: string): Promise<string | null> {
  try { return (await ctx.discord.getServer(guild)).systemChannel; } catch { return null; }
}

const featured = (platform: Platform, key: string) => FEATURED.find(entry => entry.platform === platform && (platform === "twitch" ? entry.id.toLowerCase() : entry.id) === key);

/**
 * FEATURED's rows in a server, made the first time the bot hears of it (a command, a button) and for any entry added to
 * FEATURED since. A row staff removed isn't made again.
 */
export async function seedFeatured(ctx: Ctx, guild: string): Promise<void> {
  if (!FEATURED.length) return;
  const seeded = (await ctx.shared.kv.get<string[]>(`streams:seeded:${guild}`)) ?? [];
  const missing = FEATURED.filter(entry => !seeded.includes(`${entry.platform}:${entry.id}`));
  if (!missing.length) return;
  for (const entry of missing) {
    const key = entry.platform === "twitch" ? entry.id.toLowerCase() : entry.id;
    if (await getRow(ctx, guild, entry.platform, key)) continue;
    await saveRow(ctx, newRow(guild, entry.platform, key, { source: "config", message: entry.message ?? null }));
  }
  await ctx.shared.kv.set(`streams:seeded:${guild}`, [...seeded, ...missing.map(entry => `${entry.platform}:${entry.id}`)]);
}

/** A FEATURED channel no server has yet: its rows in the bot's only server (a bot in several can't tell which). */
export async function featuredRows(ctx: Ctx, platform: Platform, key: string): Promise<Channel[]> {
  if (!featured(platform, key)) return [];
  let guild: string;
  try { guild = (await ctx.discord.getServer()).id; } catch { return []; }
  await seedFeatured(ctx, guild);
  return rowsFor(ctx, platform, key);
}

/** What to say when ctx.twitch throws: not set up on this camel-bots server, or busy or down. */
export function twitchTrouble(error: unknown, staff = true): string {
  if (/isn't set up|isn't available/i.test(errorText(error))) return `Twitch alerts aren't available right now.${staff ? " YouTube channels work." : ""}`;
  return "Twitch didn't answer just now. Try again in a minute.";
}

/** Stop hearing a Twitch channel no server follows any more (FEATURED's are the manifest's, heard always). */
export async function stopHearing(ctx: Ctx, login: string): Promise<void> {
  if (featured("twitch", login) || (await anyFollow(ctx, "twitch", login))) return;
  try { await ctx.twitch.unfollow(login); } catch (error) { console.warn(`[streams] couldn't unfollow ${login}: ${errorText(error)}`); }
}
