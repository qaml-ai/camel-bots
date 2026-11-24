// YouTube: camel watches the feeds (ctx.feeds) and sends each new video as one `feed` event; the bot fetches nothing.
// One watch per channel for the whole bot: its uploads-only feed (long videos, no Shorts, no lives), its Shorts feed
// while a server following it wants Shorts, or its channel feed as the fallback when the uploads feed fails two days
// running. Which one is in ctx.shared.kv (`streams:yt:<id>`). camel's first poll of a watch is silent and it keeps what it
// sent, so there is no seen list here. The daily sweep reads each feed once, since camel says nothing when one fails.
import type { Ctx, FeedEvent } from "camel-bots";
import { errorText, isBusy } from "../core/index.ts";
import { FEATURED, UNREACHABLE_DAYS, YT_BURST_MS, YT_FRESH, YT_MAX_POSTS } from "./config.ts";
import { SETTINGS, type StreamsCore } from "./settings.ts";
import { anyFollow, anyShorts, CAMEL_FULL_OTHERS, followedKeys, missingServer, rowsFor, saveLeftChecks, saveRow, serversToCheck, type Channel } from "./store.ts";
import { fanOut, featuredRows, later, NO_ALERTS_CHANNEL, stopHearing, systemChannel, type Video } from "./deliver.ts";
import { checkPingRole, joinRole, notifyRole, pingFor } from "./pings.ts";
import { feedUrl, fillLine, readFeedUrl, safe, videoOf, type FeedKind } from "./links.ts";
import { moreVideos, videoPost } from "./views.ts";
import { logEvent } from "./history.ts";

/** The bot's watch of one channel: which feed, whether its Shorts feed too, and daily reads in a row that threw. */
export interface FeedState { feed: "uploads" | "all"; shorts: boolean; fails: number; since?: number }
const stateKey = (id: string) => `streams:yt:${id}`;
const isFeatured = (id: string) => FEATURED.some(entry => entry.platform === "youtube" && entry.id === id);
const SHORT_MESSAGE = "{ping} **{name}** posted a new Short!";
/** A channel's watch before anything else is said about it: its uploads feed. */
const DEFAULT_STATE: FeedState = { feed: "uploads", shorts: false, fails: 0 };

/** The feeds one channel's state wants camel to watch: its feed, and its Shorts feed while a server following it wants them. */
const wantedFeeds = (state: FeedState): FeedKind[] => [state.feed, ...(state.shorts && state.feed === "uploads" ? ["shorts" as const] : [])];

export async function feedState(ctx: Ctx, id: string): Promise<FeedState> {
  // A copy: dailyFeeds changes the state it gets, and the default is every new channel's.
  return (await ctx.shared.kv.get<FeedState>(stateKey(id))) ?? { ...DEFAULT_STATE };
}

/** A new item in one of our feeds (another module's are left alone): posted in every server that follows the channel. */
export async function onFeed(event: FeedEvent, ctx: Ctx, core: StreamsCore): Promise<void> {
  const feed = readFeedUrl(event.feed.url);
  if (!feed) return;
  let rows = (await rowsFor(ctx, "youtube", feed.id)).filter(row => row.state === "on");
  if (!rows.length) rows = await featuredRows(ctx, "youtube", feed.id);
  if (!rows.length) return;
  // While switching between the uploads feed and the channel feed, only the one in use posts.
  if ((feed.kind === "all") !== ((await feedState(ctx, feed.id)).feed === "all")) return;
  const found = videoOf(event.item);
  const video: Video = { ...found, short: found.short || feed.kind === "shorts", title: event.item.title, published: Date.parse(event.item.published ?? "") || null, author: event.item.author };
  const payload = { action: "video" as const, channel: feed.id, video };
  await fanOut(ctx, core, rows, payload, row => postVideo(ctx, core, row, video));
}

/** One server's new video: fresh, not a Short unless it wants them, and 3 from a channel in 10 minutes at most. */
export async function postVideo(ctx: Ctx, core: StreamsCore, row: Channel, video: Video): Promise<void> {
  const guild = row.guild_id, now = Date.now();
  const settings = await core.settings(guild);
  if (video.short && !settings.shorts) return;
  const published = video.published ?? now;
  // Old videos made public, and ones from before this server followed the channel, stay out.
  if (published < now - YT_FRESH || published < row.added_at) return;
  if (video.author) row.name = video.author;
  const name = safe(row.name, 60);
  const channel = row.post_channel ?? settings.channel ?? await systemChannel(ctx, guild);
  if (row.burst_at !== null && now - row.burst_at < YT_BURST_MS) row.burst_n++;
  else Object.assign(row, { burst_at: now, burst_n: 1, burst_message: null });
  if (row.burst_n > YT_MAX_POSTS) return moreLine(ctx, core, row, channel, name, video);
  const { role, mention } = pingFor(row, settings, now);
  if (mention && role) await checkPingRole(ctx, core, guild, role);
  const made = await joinRole(ctx, guild);
  const template = row.message ?? (video.short && settings.videoMessage === SETTINGS.videoMessage.default ? SHORT_MESSAGE : settings.videoMessage);
  const line = fillLine(template, { ping: mention, name, title: safe(video.title), url: video.url });
  const posted = await core.post({ guild, channel, purpose: "video" }, videoPost(line, video.url, notifyRole(row, settings, made), mention && role ? [role] : []));
  if (!posted.ok && posted.problem === "busy") return later(core, guild, { action: "video", channel: row.key, video }, 30_000);
  // When camel no longer lists this server, leftServer deletes its rows. Saving this one would bring it back.
  if (!posted.ok && await leftServer(ctx, core, guild, posted.problem)) return;
  if (!posted.ok && posted.problem === "no_channel") await core.problem(guild, "video", NO_ALERTS_CHANNEL);
  if (posted.ok && mention) row.last_ping_at = now;
  await saveRow(ctx, row);
  await logEvent(ctx, guild, { platform: "youtube", key: row.key, name: row.name, channel: channel ?? undefined,
    ...(posted.ok ? { kind: "video", title: video.title, url: video.url, short: video.short, alert: posted.id }
      : { kind: "failed", why: posted.problem }) });
  if (posted.ok) {
    await core.emit("streams:video", { guild, channel: channel ?? "", message: posted.id, streamer: { key: row.key, name: row.name, url: row.url }, title: video.title, url: video.url, short: video.short });
  }
}

/** Past 3 in 10 minutes: one "…and n more" line, edited as more come. It pings nobody. */
async function moreLine(ctx: Ctx, core: StreamsCore, row: Channel, channel: string | null, name: string, video: Video): Promise<void> {
  const text = moreVideos(row.burst_n - YT_MAX_POSTS, name, row.key);
  if (row.burst_message) {
    try {
      await ctx.discord.edit(row.burst_message, text, channel ?? undefined);
      return saveRow(ctx, row);
    } catch (error) {
      if (isBusy(error)) throw error;
    }
  }
  const posted = await core.post({ guild: row.guild_id, channel, purpose: "video" }, text);
  if (!posted.ok && posted.problem === "busy") return later(core, row.guild_id, { action: "video", channel: row.key, video }, 30_000);
  if (!posted.ok && await leftServer(ctx, core, row.guild_id, posted.problem)) return;
  row.burst_message = posted.ok ? posted.id : null;
  await saveRow(ctx, row);
}

/**
 * The bot starts watching a channel (Add channels): one read of its uploads feed shows it exists and gives its name,
 * the channel feed when that 404s, then a watch. For an existing watch, skip the lookup and claim the feeds this
 * server wants if it's one of the owner's. Its name, or what to say instead.
 */
export async function startWatching(ctx: Ctx, id: string, shorts: boolean, spend?: () => Promise<string | null>): Promise<{ name: string | null } | { refused: string }> {
  const state = await ctx.shared.kv.get<FeedState>(stateKey(id));
  if (state) {
    await claimWatches(ctx, id, { feed: true, shorts }, state);
    return { name: null };
  }
  // The reads below are a lookup of the server's (Add channels counts them): the words when they're used up.
  const wait = spend ? await spend() : null;
  if (wait) return { refused: wait };
  let feed: FeedState["feed"] = "uploads";
  let items;
  try {
    items = await ctx.feeds.read(feedUrl(id, "uploads"));
  } catch (error) {
    if (!/HTTP 404|last fetch failed/.test(errorText(error))) return { refused: youtubeDown(error) };
    // The channel feed is a second read: counted too.
    const again = spend ? await spend() : null;
    if (again) return { refused: again };
    try {
      items = await ctx.feeds.read(feedUrl(id, "all"));
      feed = "all";
    } catch (again) {
      return { refused: /HTTP 4\d\d/.test(errorText(again)) ? "I can't find that YouTube channel. Paste its link, like youtube.com/channel/UC…" : youtubeDown(again) };
    }
  }
  try {
    await ctx.feeds.watch(feedUrl(id, feed));
  } catch (error) {
    return { refused: await feedCapText(ctx, error) };
  }
  await ctx.shared.kv.set(stateKey(id), { feed, shorts: false, fails: 0 });
  return { name: items[0]?.author ?? null };
}

/**
 * Re-watch the feeds this server wants so camel counts them as the owner's. Only events in one of the owner's
 * servers may claim (Add channels, the setup card, the page or /settings). The daily sweep and other events without
 * a server also see ctx.othersServer === false. A claim there would hand a stranger's watch to the owner.
 * Only a recorded watch can be claimed. Without a kv state, the uploads default would start a new watch.
 */
export async function claimWatches(ctx: Ctx, id: string, kinds: { feed: boolean; shorts: boolean }, state?: FeedState): Promise<void> {
  if (ctx.othersServer !== false) return;
  state ??= await ctx.shared.kv.get<FeedState>(stateKey(id));
  if (!state) return;
  if (kinds.feed && (state.feed !== "uploads" || !isFeatured(id))) await setWatch(ctx, feedUrl(id, state.feed), true);
  if (kinds.shorts && wantedFeeds(state).includes("shorts")) await setWatch(ctx, feedUrl(id, "shorts"), true);
}

function youtubeDown(error: unknown): string {
  console.warn(`[streams] a YouTube feed read failed: ${errorText(error)}`);
  return "YouTube didn't answer just now. Try again in a minute.";
}

/** Why a watch was refused: camel's 20 feeds a bot, its owner's 100, or YouTube being down. */
async function feedCapText(ctx: Ctx, error: unknown): Promise<string> {
  if (!/Feed limit/i.test(errorText(error))) return youtubeDown(error);
  // In a server the owner doesn't run, without the owner's counts.
  if (ctx.othersServer === true) return CAMEL_FULL_OTHERS;
  const watched = await ctx.feeds.list().catch(() => []);
  return watched.length >= 20 ? "This bot follows 20 YouTube feeds, the most camel allows. Remove a YouTube channel first."
    : "Your bots follow 100 feeds together, the most camel allows.";
}

/** Watch or unwatch a feed, saying so in the logs when camel refuses. */
async function setWatch(ctx: Ctx, url: string, on: boolean): Promise<boolean> {
  try {
    if (on) await ctx.feeds.watch(url);
    else await ctx.feeds.unwatch(url);
    return true;
  } catch (error) {
    console.warn(`[streams] couldn't ${on ? "watch" : "unwatch"} ${url}: ${errorText(error)}`);
    return false;
  }
}

/**
 * The bot's watches of one channel made right after rows changed (an add, a removal, Shorts turned on or off): the
 * Shorts feed while a server wants Shorts, and nothing once no server follows it. Return the previous state so a
 * server turning Shorts on can claim an existing watch without repeating one it just made.
 */
export async function syncWatch(ctx: Ctx, id: string): Promise<FeedState | null> {
  const state = await ctx.shared.kv.get<FeedState>(stateKey(id));
  if (!state) return null;
  if (!(await anyFollow(ctx, "youtube", id)) && !isFeatured(id)) {
    // The state goes only once camel has let go of every URL: a failed unwatch is tried again (the daily sweep, by URL).
    const feed = await setWatch(ctx, feedUrl(id, state.feed), false);
    const shorts = !state.shorts || await setWatch(ctx, feedUrl(id, "shorts"), false);
    if (feed && shorts) await ctx.shared.kv.delete(stateKey(id));
    return null;
  }
  const shorts = state.feed === "uploads" && await anyShorts(ctx, id);
  if (shorts !== state.shorts && await setWatch(ctx, feedUrl(id, "shorts"), shorts)) await ctx.shared.kv.set(stateKey(id), { ...state, shorts });
  return state;
}

/**
 * The daily check of every channel followed: one read of its feed (cached; it throws for one camel is backing off).
 * After two failing days, each server following the channel gets the notice while the sweep has room (past it, some
 * miss this outage's notice, or keep it after a recovery).
 * An uploads feed falls back to the channel feed.
 * A channel on the fallback goes back to its uploads feed as soon as that reads again. Then camel's list is set right.
 */
export async function dailyFeeds(ctx: Ctx, core: StreamsCore): Promise<void> {
  const ids = [...new Set([...await followedKeys(ctx, "youtube"), ...FEATURED.filter(entry => entry.platform === "youtube").map(entry => entry.id)])];
  for (const id of ids) {
    // One channel's check is a read, two queries, a kv get and set and its watch: no room left, the rest waits a day.
    if (core.timeLeft() < 4_000 || core.callsLeft() < 150) return;
    const state = await feedState(ctx, id);
    const rows = await rowsFor(ctx, "youtube", id);
    const name = safe(rows[0]?.name ?? id, 60);
    try {
      await ctx.feeds.read(feedUrl(id, state.feed));
      if (state.fails >= 2) for (const row of rows) {
        if (core.callsLeft() < 50) break;
        await core.problem(row.guild_id, `youtube ${id}`, null);
      }
      state.fails = 0;
      delete state.since;
      if (state.feed === "all" && await reads(ctx, feedUrl(id, "uploads"))) await switchFeed(ctx, id, state, "uploads");
    } catch (error) {
      // The owner's 30 reads a minute: it waits a day, uncounted.
      if (/per owner per minute/.test(errorText(error))) continue;
      if (state.fails === 0) state.since = Date.now();
      state.fails++;
      if (state.fails >= 2) {
        // Said once, on the second day: saying it daily would date it newest and crowd out a server's other problems
        // (core keeps a module's newest 10).
        if (state.fails === 2) for (const row of rows) {
          if (core.callsLeft() < 50) break;
          await core.problem(row.guild_id, `youtube ${id}`,
            `YouTube hasn't answered about **${name}** for a day. I'll keep trying.`);
        }
        if (state.feed === "uploads" && await reads(ctx, feedUrl(id, "all"))) await switchFeed(ctx, id, state, "all");
      }
    }
    await ctx.shared.kv.set(stateKey(id), { ...state });
    await syncWatch(ctx, id);
  }
  await reconcile(ctx, core, ids);
}

async function reads(ctx: Ctx, url: string): Promise<boolean> {
  try { await ctx.feeds.read(url); return true; } catch { return false; }
}

/** Move a channel's watch to the other feed (camel's first poll of it is silent). */
async function switchFeed(ctx: Ctx, id: string, state: FeedState, to: FeedState["feed"]): Promise<void> {
  if (!(await setWatch(ctx, feedUrl(id, to), true))) return;
  // FEATURED's uploads feed is the manifest's: it stays.
  if (!(isFeatured(id) && state.feed === "uploads")) await setWatch(ctx, feedUrl(id, state.feed), false);
  if (to === "all" && state.shorts) await setWatch(ctx, feedUrl(id, "shorts"), false);
  Object.assign(state, { feed: to, shorts: to === "all" ? false : state.shorts, fails: to === "uploads" ? 0 : state.fails });
  if (to === "uploads") delete state.since;
}

/**
 * camel's feeds against the channels followed, both ways: a feed a row wants and camel doesn't watch is watched again, and a
 * URL of ours nothing wants any more is unwatched — a removal or a feed switch whose unwatch failed, or an add that rolled
 * back after its watch. camel allows 20 feeds a bot, so a watch left behind holds a channel's slot for ever. A channel's
 * kv state goes once none of its URLs is watched, so a failed unwatch is tried again tomorrow rather than forgotten.
 */
async function reconcile(ctx: Ctx, core: StreamsCore, ids: readonly string[]): Promise<void> {
  let urls: string[];
  try { urls = (await ctx.feeds.list()).map(feed => feed.url); } catch { return; }
  const watching = new Set(urls), followed = new Set(ids);
  // A feed a followed channel wants and camel lacks: watched again (a watch that failed, another module's unwatch).
  for (const id of ids) {
    if (core.callsLeft() < 150 || core.timeLeft() < 4_000) return;
    if (isFeatured(id)) continue;
    for (const kind of wantedFeeds(await feedState(ctx, id))) {
      const url = feedUrl(id, kind);
      if (!watching.has(url) && await setWatch(ctx, url, true)) watching.add(url);
    }
  }
  // A URL of ours nothing wants any more: unwatched (a shape of ours is this module's). FEATURED's are the manifest's, and stay.
  for (const url of urls) {
    if (core.callsLeft() < 150 || core.timeLeft() < 4_000) return;
    const feed = readFeedUrl(url);
    if (!feed || isFeatured(feed.id) || !watching.has(url)) continue;
    const state = followed.has(feed.id) ? await feedState(ctx, feed.id) : null;
    if (state && wantedFeeds(state).includes(feed.kind)) continue;
    if (await setWatch(ctx, url, false)) watching.delete(url);
  }
  // A channel nobody follows whose URLs are all gone: its state goes too (a removal's unwatch, done at last).
  for (const { key } of await ctx.shared.kv.list<FeedState>("streams:yt:")) {
    if (core.callsLeft() < 150 || core.timeLeft() < 4_000) return;
    const id = key.slice("streams:yt:".length);
    const left = urls.some(url => readFeedUrl(url)?.id === id && watching.has(url));
    if (!followed.has(id) && !isFeatured(id) && !left) await ctx.shared.kv.delete(key);
  }
}

function serverWait(text: string): "held" | "busy" | null {
  // camel refused these requests before they reached Discord.
  if (/Discord actions per event|request queue is full|not sent:|slow down: a bot can make/i.test(text)) return "held";
  // A Discord 5xx counts as an unclear check even though core would retry it as busy.
  return isBusy(text) && !/failed: 5\d\d\b/i.test(text) ? "busy" : null;
}

/**
 * camel stops listing a link-added server when Discord removes camelBot from it. It also stops listing any server
 * removed through camel. On a bot's own app, removing the app keeps every binding, including strangers' servers.
 * camel also keeps listing an owner's server when camelBot is removed from it. If Discord answers Unknown Guild
 * or Missing Access, servers not noted as the owner's get 14 days for the app to return.
 */
async function goneFrom(ctx: Ctx, guild: string, onWait?: (wait: "held" | "busy", guild: string, reason: string) => void):
  Promise<"present" | "unlisted" | "unreachable" | "held" | "busy" | "unclear"> {
  try {
    await ctx.discord.getServer(guild);
    return "present";
  } catch (error) {
    const text = errorText(error);
    const missing = missingServer(text);
    if (missing) return missing;
    const wait = serverWait(text);
    if (wait) onWait?.(wait, guild, text);
    return wait ?? "unclear";
  }
}

/** Delete all rows. Only active follows need releasing. This or a later daily sweep picks up the rest. */
async function dropServer(ctx: Ctx, core: StreamsCore, guild: string, reason: "unlisted" | "unreachable", floor = 300): Promise<void> {
  const rows = await ctx.shared.sql.query<Pick<Channel, "platform" | "key">>(
    "select platform, key from streams_channels where guild_id = ? and state <> 'blocked'", guild);
  const { changes } = await ctx.shared.sql.exec("delete from streams_channels where guild_id = ?", guild);
  await ctx.shared.kv.delete(`streams:seeded:${guild}`);
  for (const row of rows) {
    if (core.callsLeft() < floor) break;
    if (row.platform === "twitch") await stopHearing(ctx, row.key);
    else await syncWatch(ctx, row.key);
  }
  const why = reason === "unlisted" ? "camel no longer lists the server"
    : `the bot's app has been missing for ${UNREACHABLE_DAYS} days or more`;
  console.warn(`[streams] removed ${changes} channel rows from ${guild}: ${why}`);
}

/** After a refused post, only camel's own list can confirm removal. */
export async function leftServer(ctx: Ctx, core: StreamsCore, guild: string, problem: string): Promise<boolean> {
  if (problem !== "not_added" && problem !== "no_access" && problem !== "gone") return false;
  if (await goneFrom(ctx, guild) !== "unlisted") return false;
  await dropServer(ctx, core, guild, "unlisted");
  return true;
}

/**
 * Even a server that never posts gets checked. Stop starting reads 10 seconds into the 30-second event, when core
 * has under 14 seconds left. That leaves time for one slow read and the rest of the sweep.
 * A Discord wait (or a database timeout) on a read or removal stops the batch. A held read or any other removal
 * failure skips only that server. In each case the server keeps its turn for tomorrow.
 */
export async function sweepLeftServers(ctx: Ctx, core: StreamsCore): Promise<void> {
  const warnWait = (wait: "held" | "busy", guild: string, reason: string) => {
    const action = wait === "busy" ? "the server check stopped for today" : "skipped the server check";
    console.warn(`[streams] ${action}: ${guild}: ${reason}`);
  };
  const floor = Math.max(300, core.callsLeft() - 300);
  const checks: Record<string, number> = {};
  const unreachable: Record<string, number | null> = {};
  for (const { guild_id, unreachable_since, own } of await serversToCheck(ctx)) {
    if (core.callsLeft() < floor || core.timeLeft() < 14_000) break;
    const status = await goneFrom(ctx, guild_id, warnWait);
    if (status === "busy") break;
    if (status === "held") continue;
    const now = Date.now();
    checks[guild_id] = now;
    if (status === "unclear") continue;
    if (status === "present" || (own && status === "unreachable")) {
      if (unreachable_since !== null) unreachable[guild_id] = null;
      continue;
    }
    if (status === "unreachable") {
      if (unreachable_since === null) {
        unreachable[guild_id] = now;
        continue;
      }
      if (now - unreachable_since < UNREACHABLE_DAYS * 86_400_000) continue;
    }
    try {
      await ctx.shared.sql.transaction(() => dropServer(ctx, core, guild_id, status, floor));
    } catch (error) {
      delete checks[guild_id];
      const reason = errorText(error);
      if (serverWait(reason) === "busy") {
        warnWait("busy", guild_id, reason);
        break;
      }
      console.warn(`[streams] couldn't remove channels from ${guild_id}: ${reason}`);
    }
  }
  await saveLeftChecks(ctx, checks, unreachable);
}

/**
 * A YouTube @name's channel, with the owner's YOUTUBE_KEY secret (a free YouTube Data API key; 1 unit of its 10,000 a
 * day): its id and name, or null when there is no such channel. Without the key, undefined. A refused key throws a
 * message naming it (the owner replaces it); everything else is YouTube not answering.
 */
export async function channelOfHandle(ctx: Ctx, handle: string): Promise<{ id: string; name: string } | null | undefined> {
  const key = ctx.secrets.YOUTUBE_KEY;
  if (!key) return undefined;
  const response = await ctx.fetch(`https://www.googleapis.com/youtube/v3/channels?part=snippet&forHandle=${encodeURIComponent(`@${handle}`)}&key=${key}`);
  if (response.status === 403) {
    // A day's quota spent is a 403 too: it isn't the key's fault, and it comes back tomorrow.
    const said = await response.json<{ error?: { errors?: Array<{ reason?: string }> } }>().catch(() => null);
    if (said?.error?.errors?.some(one => one.reason === "quotaExceeded" || one.reason === "dailyLimitExceeded")) throw new Error("the YouTube key's quota for today is used up");
  }
  if (response.status === 400 || response.status === 401 || response.status === 403) throw new Error(`YouTube refused the YOUTUBE_KEY (${response.status}): its owner can save a new one, or paste the channel's ID`);
  if (!response.ok) throw new Error(`YouTube answered ${response.status}`);
  const found = (await response.json<{ items?: Array<{ id: string; snippet?: { title?: string } }> }>()).items?.[0];
  return found ? { id: found.id, name: found.snippet?.title ?? found.id } : null;
}
