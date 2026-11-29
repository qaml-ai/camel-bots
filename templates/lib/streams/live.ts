// Twitch: a go-live posts one alert per server, pinging its role once per Ping again only after; the alert is
// refreshed once 5 minutes in, turns into "was live" with the replay at the end, and comes back to live (no ping)
// when the stream drops and returns within 10 minutes. Members' streams pass their checks first (members.ts). The
// hourly sweep reads live channels whose end never came. One Twitch read per go-live at most, shared by every server.
import type { Ctx, Message, TwitchEvent } from "camel-bots";
import { errorText, isBusy, type Timer } from "../core/index.ts";
import { REFRESH_AFTER, REUSE_MS, SWEEP_LOGINS, TWITCH_TYPES } from "./config.ts";
import type { StreamsCore, StreamsSettings } from "./settings.ts";
import { deleteRow, followedKeys, getRow, rowsFor, saveRow, staleLive, type Channel } from "./store.ts";
import { fanOut, featuredRows, later, NO_ALERTS_CHANNEL, stopHearing, systemChannel, type Broadcast, type LiveStream, type Streamer } from "./deliver.ts";
import { checkPingRole, joinRole, notifyRole, pingFor } from "./pings.ts";
import { holdBack } from "./members.ts";
import { leftServer } from "./youtube.ts";
import { endedAlert, liveAlert, type AlertView } from "./views.ts";
import { fillLine, safe } from "./links.ts";
import { logEvent, logStamp } from "./history.ts";

export async function onTwitch(event: TwitchEvent, ctx: Ctx, core: StreamsCore): Promise<void> {
  const login = event.streamer.login.toLowerCase();
  let rows = await rowsFor(ctx, "twitch", login, event.streamer.id);
  if (!rows.length) rows = await featuredRows(ctx, "twitch", login);
  if (!rows.length) return stopHearing(ctx, login);
  const streamer: Streamer = { id: event.streamer.id, login, name: event.streamer.name || login, url: event.streamer.url, avatar: event.streamer.avatar ?? null };
  if (event.action === "online") {
    const given = event.stream;
    if (!given || !TWITCH_TYPES.includes(given.type)) return;
    let stream: LiveStream = { id: given.id, startedAt: given.startedAt, thumbnail: given.thumbnail, title: given.title ?? null, game: given.game ?? null, mature: false, tags: [] };
    // One read for every server: a title Twitch was slow to give, and what members' checks need (mature, tags).
    if (!stream.title || !stream.game || rows.some(row => row.source === "member")) stream = await withRead(ctx, login, stream);
    const payload = { action: "online" as const, streamer, stream };
    return fanOut(ctx, core, rows, payload, row => goLive(ctx, core, row, payload));
  }
  const live = rows.filter(row => row.live);
  if (!live.length) return;
  const payload = { action: "offline" as const, streamer, at: event.at, replay: await lastBroadcast(ctx, login) };
  await fanOut(ctx, core, live, payload, row => goOffline(ctx, core, row, payload.at, payload.replay));
}

async function withRead(ctx: Ctx, login: string, stream: LiveStream): Promise<LiveStream> {
  try {
    const read = await ctx.twitch.stream(login);
    // Not live by Twitch's read: whether it's for adults is unknown (members' checks hold it then).
    if (!read) return { ...stream, mature: null };
    return { ...stream, title: stream.title ?? read.title ?? null, game: stream.game ?? read.game ?? null, mature: read.mature, tags: read.tags };
  } catch (error) {
    console.warn(`[streams] couldn't read ${login}'s stream: ${errorText(error)}`);
    return { ...stream, mature: null };
  }
}

/** The channel's newest past broadcast, for the end card; null when it keeps none (or Twitch didn't say). */
async function lastBroadcast(ctx: Ctx, login: string): Promise<Broadcast | null> {
  try {
    const [video] = await ctx.twitch.videos(login, { type: "archive", limit: 1 });
    return video ? { url: video.url, thumbnail: video.thumbnail, seconds: video.seconds, createdAt: video.createdAt } : null;
  } catch {
    return null;
  }
}

/** A row's alert as it shows now (its first line as it was posted). */
export function viewOf(row: Channel, preview: string | null, role: string | null): AlertView {
  return {
    line: row.alert_line ?? "", name: safe(row.name, 60), url: row.url, avatar: row.avatar, title: row.title ? safe(row.title) : null,
    game: row.game ? safe(row.game, 60) : null, preview, startedAt: row.started_at ?? Date.now(), backAt: row.back_at, notifyRole: role,
  };
}

/** Edit the row's alert: false when it was deleted (its id is cleared). A busy Discord throws, to try again. */
async function editAlert(ctx: Ctx, row: Channel, message: Message): Promise<boolean> {
  if (!row.alert_id) return false;
  try {
    await ctx.discord.edit(row.alert_id, message, row.alert_channel ?? undefined);
    return true;
  } catch (error) {
    if (isBusy(error)) throw error;
    console.warn(`[streams] the alert ${row.alert_id} can't be edited (deleted?): ${errorText(error)}`);
    row.alert_id = null;
    return false;
  }
}

/** One server's go-live. */
export async function goLive(ctx: Ctx, core: StreamsCore, row: Channel, payload: { streamer: Streamer; stream: LiveStream }): Promise<void> {
  const { streamer, stream } = payload;
  const guild = row.guild_id;
  if (row.key !== streamer.login) {
    // Renamed on Twitch (matched by its id): the row takes the new login.
    await deleteRow(ctx, guild, "twitch", row.key);
    if (await getRow(ctx, guild, "twitch", streamer.login)) return;
    const from = row.key;
    row.key = streamer.login;
    await logEvent(ctx, guild, { kind: "renamed", platform: "twitch", key: row.key, name: streamer.name, from, ...(row.source === "member" ? { member: true } : {}) });
  }
  Object.assign(row, { ext_id: streamer.id, name: streamer.name, url: streamer.url, avatar: streamer.avatar ?? row.avatar, state: "on" });
  if (row.stream_id === stream.id && (row.live || row.skipped)) return;
  const settings = await core.settings(guild);
  const made = await joinRole(ctx, guild);
  let titled = true;
  if (row.source === "member") {
    const held = await holdBack(ctx, core, row, stream, settings);
    if (held === "gone" || held === "off") return;
    if (held && held !== "untitled") {
      Object.assign(row, { skipped: held, stream_id: stream.id });
      await saveRow(ctx, row);
      // The stream's game, and its title only when the AI checked it and found it safe (held for the topic), so staff
      // can judge the call. A role or 18+ hold comes before that check.
      return logEvent(ctx, guild, { kind: "held", platform: "twitch", key: row.key, name: row.name, why: held, member: true,
        ...(held === "topic" ? { title: stream.title ?? undefined } : {}), game: stream.game ?? undefined });
    }
    titled = held !== "untitled";
    row.skipped = null;
  }
  const now = Date.now();
  Object.assign(row, { title: titled ? stream.title : null, game: stream.game });
  // Back within 10 minutes of its end (or a new stream id while still live): the same alert, live again, no ping.
  const resumed = row.live || (row.ended_at !== null && now - row.ended_at <= REUSE_MS);
  if (resumed && row.alert_id) {
    Object.assign(row, { live: 1, stream_id: stream.id, back_at: stream.startedAt, ended_at: null, checked_at: now });
    if (await editAlert(ctx, row, liveAlert(viewOf(row, stream.thumbnail, notifyRole(row, settings, made))))) {
      await saveRow(ctx, row);
      await core.timers.set({ guild, kind: "refresh", key: row.key, when: REFRESH_AFTER });
      return;
    }
  }
  await postAlert(ctx, core, row, settings, made, payload, now);
}

async function postAlert(ctx: Ctx, core: StreamsCore, row: Channel, settings: StreamsSettings, made: string | null, payload: { streamer: Streamer; stream: LiveStream }, now: number): Promise<void> {
  const guild = row.guild_id, member = row.source === "member";
  const { role, mention } = pingFor(row, settings, now);
  if (mention && role) await checkPingRole(ctx, core, guild, role);
  const line = fillLine(row.message ?? settings.liveMessage, { ping: mention, name: safe(row.name, 60), platform: "Twitch", title: safe(row.title), game: safe(row.game, 60) });
  Object.assign(row, { started_at: payload.stream.startedAt, back_at: null, ended_at: null, alert_line: line });
  const channel = row.post_channel ?? (member ? settings.memberChannel : null) ?? settings.channel ?? await systemChannel(ctx, guild);
  // `pingRoles` pings the role in the line (personas included); the line is kept, so an edit there never pings.
  const alert = { ...viewOf(row, payload.stream.thumbnail, notifyRole(row, settings, made)), ...(mention && role ? { pingRoles: [role] } : {}) };
  const posted = await core.post({ guild, channel, purpose: member ? "member-live" : "live" }, liveAlert(alert));
  if (!posted.ok && posted.problem === "busy") return later(core, guild, { action: "online", ...payload }, 30_000);
  // When camel no longer lists this server, leftServer deletes its rows. Saving this one would bring it back.
  if (!posted.ok && await leftServer(ctx, core, guild, posted.problem)) return;
  if (!posted.ok && posted.problem === "no_channel") await core.problem(guild, "live", NO_ALERTS_CHANNEL);
  Object.assign(row, { live: 1, stream_id: payload.stream.id, checked_at: now, alert_id: posted.ok ? posted.id : null, alert_channel: channel });
  if (posted.ok && mention) row.last_ping_at = now;
  await saveRow(ctx, row);
  await logEvent(ctx, guild, { platform: "twitch", key: row.key, name: row.name, channel: channel ?? undefined,
    ...(member ? { member: true } : {}), ...(posted.ok
      ? { kind: "live", title: row.title ?? undefined, game: row.game ?? undefined, alert: posted.id }
      : { kind: "failed", why: posted.problem }) });
  if (!posted.ok) return;
  await core.timers.set({ guild, kind: "refresh", key: row.key, when: REFRESH_AFTER });
  await core.emit("streams:live", {
    guild, channel: channel ?? "", message: posted.id, platform: "twitch", streamer: { key: row.key, name: row.name, url: row.url },
    member: member ? row.member_id : null, title: row.title, game: row.game, list: member ? "members" : "server",
  });
}

/** One server's end of a stream: "was live" with the replay, deleted, or left, as the server chose. */
export async function goOffline(ctx: Ctx, core: StreamsCore, row: Channel, at: number, replay: Broadcast | null): Promise<void> {
  if (!row.live) return;
  const guild = row.guild_id;
  const settings = await core.settings(guild);
  const made = await joinRole(ctx, guild);
  Object.assign(row, { live: 0, ended_at: at });
  await core.timers.cancel({ guild, kind: "refresh", key: row.key });
  if (row.alert_id && settings.ended === "delete") {
    try { await ctx.discord.delete(row.alert_id, row.alert_channel ?? undefined); } catch (error) { if (isBusy(error)) throw error; }
    row.alert_id = null;
  } else if (row.alert_id && settings.ended === "edit") {
    // The replay is this stream's when Twitch made it as the stream (or its last part) started.
    const start = row.back_at ?? row.started_at ?? 0;
    const own = replay && Math.abs(replay.createdAt - start) <= 15 * 60_000 ? replay : null;
    await editAlert(ctx, row, endedAlert(viewOf(row, null, notifyRole(row, settings, made)), at, own));
  }
  await saveRow(ctx, row);
  await logEvent(ctx, guild, { kind: "ended", platform: "twitch", key: row.key, name: row.name, ms: at - (row.started_at ?? at),
    title: row.title ?? undefined, game: row.game ?? undefined, ...(row.source === "member" ? { member: true } : {}) });
  await core.emit("streams:ended", {
    guild, platform: "twitch", streamer: { key: row.key, name: row.name, url: row.url }, member: row.source === "member" ? row.member_id : null,
    ms: at - (row.started_at ?? at),
  });
}

/** The `refresh` timer, 5 minutes in: the title, game and a fresh preview picture (a new stream id: saved, no ping). */
export async function refreshAlert(timer: Timer, ctx: Ctx, core: StreamsCore): Promise<void> {
  const row = await getRow(ctx, timer.guild, "twitch", timer.key);
  if (!row?.live || !row.alert_id) return;
  const stream = await ctx.twitch.stream(row.key);
  if (stream) await applyRead(ctx, row, stream, notifyRole(row, await core.settings(row.guild_id), await joinRole(ctx, row.guild_id)));
}

/** A live row brought up to date from a stream read: the refresh's, and the safety net's. */
async function applyRead(ctx: Ctx, row: Channel, stream: { id: string; startedAt: number; title: string; game: string; thumbnail: string }, role: string | null): Promise<void> {
  row.checked_at = Date.now();
  if (stream.id !== row.stream_id) Object.assign(row, { stream_id: stream.id, back_at: stream.startedAt });
  // A member's title was checked at the go-live (or left out): it stays as it was.
  if (row.source !== "member") Object.assign(row, { title: stream.title || row.title, game: stream.game || row.game });
  await editAlert(ctx, row, liveAlert(viewOf(row, stream.thumbnail || null, role)));
  await saveRow(ctx, row);
}

/**
 * The hourly safety net: live rows not read for an hour get one stream read per channel (SWEEP_LOGINS at most; the rest
 * next hour). Offline: ended as the offline event would have. So a lost end leaves "live" up an hour at most.
 */
export async function liveSafetyNet(ctx: Ctx, core: StreamsCore, floor = { calls: 150, ms: 3_000 }): Promise<void> {
  const rows = await staleLive(ctx, Date.now() - 3_600_000);
  const logins = [...new Set(rows.map(row => row.key))].slice(0, SWEEP_LOGINS);
  for (const login of logins) {
    // A login is a read or two and its servers' settings, edits and saves: past the room left, the rest go next hour.
    if (core.timeLeft() < floor.ms || core.callsLeft() < floor.calls) return;
    let stream;
    try { stream = await ctx.twitch.stream(login); } catch (error) { console.warn(`[streams] safety net: ${login}: ${errorText(error)}`); continue; }
    const replay = stream ? null : await lastBroadcast(ctx, login);
    for (const row of rows.filter(found => found.key === login)) {
      if (core.timeLeft() < floor.ms || core.callsLeft() < floor.calls) return;
      // Each server alone; one Discord asked to wait with is read again next hour.
      try {
        await ctx.shared.sql.transaction(async () => {
          if (!stream) return goOffline(ctx, core, row, Date.now(), replay);
          return applyRead(ctx, row, stream, notifyRole(row, await core.settings(row.guild_id), await joinRole(ctx, row.guild_id)));
        });
      } catch (error) {
        core.log(`safety net in ${row.guild_id}: ${errorText(error)}`);
      }
    }
  }
}

/**
 * The daily check against camel's list of what the bot hears: a channel Twitch can't find is `gone` (the setup card
 * says so) and back `on` when heard again; a row's channel camel lacks is followed again; one nobody follows any more
 * is unfollowed (FEATURED's are the manifest's, and stay).
 */
export async function dailyTwitch(ctx: Ctx, core: StreamsCore): Promise<void> {
  let following;
  try { following = await ctx.twitch.following(); } catch (error) { console.warn(`[streams] couldn't list the Twitch channels heard: ${errorText(error)}`); return; }
  const keys = new Set(await followedKeys(ctx, "twitch"));
  const gone = new Set((await ctx.shared.sql.query<{ key: string }>("select distinct key from streams_channels where platform = 'twitch' and state = 'gone'")).map(row => row.key));
  // Up to 100 channels heard, an exec and maybe an unfollow each: past the room left, the rest wait for the next sweep.
  for (const heard of following) {
    if (core.callsLeft() < 300) return;
    if (heard.status === "not_found" || (heard.status === "listening" && gone.has(heard.login))) {
      const missing = heard.status === "not_found", before = missing ? "on" : "gone", kind = missing ? "gone" : "back", at = Date.now();
      // Each server's history entry (logEvent's key and fields), all in one statement however many servers follow it.
      await ctx.shared.sql.exec(`insert into kv (key, value)
        select ? || guild_id || ':' || ? || ':' || ? || ':twitch:' || key, json_patch(json_object('at', ?, 'kind', ?, 'platform', 'twitch',
          'key', key, 'name', substr(name, 1, 100)), case when source = 'member' then '{"member":true}' else '{}' end)
        from streams_channels where platform = 'twitch' and key = ? and state = ?
        on conflict (key) do update set value = excluded.value`, "streams:log:", logStamp(at), kind, at, kind, heard.login, before);
      await ctx.shared.sql.exec("update streams_channels set state = ? where platform = ? and key = ? and state = ?", missing ? "gone" : "on", "twitch", heard.login, before);
    }
    if (heard.from === "follow" && !keys.has(heard.login)) await stopHearing(ctx, heard.login);
  }
  const heard = new Set(following.map(entry => entry.login));
  for (const key of keys) {
    if (heard.has(key)) continue;
    if (core.callsLeft() < 150) return;
    try { await ctx.twitch.follow(key); } catch (error) { console.warn(`[streams] couldn't follow ${key} again: ${errorText(error)}`); }
  }
}
