// The dashboard reads only this server's rows. Its actions share the setup card's plain functions.
import type { Ctx, JsonSchema } from "camel-bots";
import { fitText, roleMention, type ModuleUi, type PageCaller } from "../core/index.ts";
import { BLOCK_MS, LIMITS, MEMBERS_START_ON, NOTIFY_ME, PING_EVERYONE, TWITCH } from "./config.ts";
import { SETTINGS, type StreamsCore, type StreamsSettings } from "./settings.ts";
import { getRow, newRow, noteOwn, saveRow, serverRows, type Channel, type Platform } from "./store.ts";
import { readLog, readTested, type LogEntry, type LogKind } from "./history.ts";
import type { FeedState } from "./youtube.ts";
import { joinRole, notifyRole } from "./pings.ts";
import { addMany, createPingRole, NOT_LISTED, onSettingsChanged, removeChannel, roleCause, runTest, shortsOverShare } from "./setup.ts";
import { ALERT_FAILED, NO_ALERTS_CHANNEL } from "./deliver.ts";
import { fillLine, safe } from "./links.ts";
import { viewOf } from "./live.ts";
import { endedAlert, liveAlert, PAGE, videoPost, type ChannelPick } from "./views.ts";

const needs = ["manageServer"] as const;
const DAY = 86_400_000;
/** Lines the notice box shows; the rest of the channels' are "And n more in Channels." */
const NOTICES = 6;
/** Why a post failed that a Test alert in the same channel can prove fixed (a deleted channel or a bug it can't). */
const TESTABLE = ["not_added", "no_permission", "no_access", "stopped", "other", "busy"];
type Args = Record<string, unknown>;
type Entry = LogEntry & { id: string };
type SettingKey = keyof typeof SETTINGS;
const cleanText = (text: string) => text.replace(/\n/g, " ").replace(/[\u0000-\u001f\u007f\u061c​-‏‪-‮⁠⁦-⁩﻿]/g, "");
const MARKUP = /<(?:@[!&]?\d+|#\d+|t:-?\d+(?::[a-zA-Z])?|\/[^>\s]{1,64}:\d+|a?:\w{1,32}:\d+)>/g;
function outside(text: string | null | undefined, max: number): string {
  // Until nothing changes: taking out one mention can join two halves into another ("<<#1>t:1700000000:R>").
  let words = cleanText(text ?? ""), before;
  do { before = words; words = words.replace(MARKUP, ""); } while (words !== before);
  return fitText(words.replace(/\d{15,}/g, "…").replace(/\s+/g, " ").trim(), max);
}

/** A whole sentence when one fits, otherwise the last whole word. */
function shortText(text: string): string {
  if (text.length <= 200) return text;
  const start = text.slice(0, 200), ends = [...start.matchAll(/[.!?](?=\s|$)/g)];
  return ends.length ? start.slice(0, ends[ends.length - 1]!.index! + 1) : start.slice(0, Math.max(0, start.lastIndexOf(" "))).trim();
}

/** The card's words (Discord markup) as page words. The page's own sentences (PAGE) never go through it. */
function plain(text: string, channelWord = (_id: string) => "the channel you picked", roleWord = (_id: string) => "the role you picked"): string {
  return shortText(text.split("\n").map(line => {
    // An escaped mark (safe()'s \_ in a name like xx__gamer) is the name's own: it stays, behind \u0001 until the end.
    let words = cleanText(line).replace(/\\([\\*_~`|>#-])/g, "\u0001$1")
      .replace(/<#(\d+)>/g, (_, id: string) => channelWord(id)).replace(/<@&(\d+)>/g, (_, id: string) => roleWord(id))
      .replace(/(?:✅|❌|⚠️?|🧪|🔔|🔕) ?/gu, "").replace(/ → /g, ", ").replace(/\s+/g, " ");
    // Removing one mark can join two more in a stranger's name.
    const mark = /\*\*|__|(?<!\u0001)`|(?<!\u0001)-# /;
    while (mark.test(words)) words = words.replace(new RegExp(mark.source, "g"), "");
    return words.replace(/\u0001/g, "").trim();
  })
    .filter(line => line && !/<@|<#|<t:|\d{15,}/.test(line)).join(" "));
}

const bare = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null && value !== undefined));
function pageOf(args: Args, who: PageCaller, most: number) {
  const page = args.page === undefined ? 1 : args.page, limit = args.limit === undefined ? 25 : args.limit;
  if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > 1_000
    || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > most) who.refuse(PAGE.reload);
  return { limit, offset: (page - 1) * limit };
}
function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.reload);
  return value as T;
}
function search(args: Args, who: PageCaller): string {
  if (args.q === undefined) return "";
  if (typeof args.q !== "string" || args.q.length > 100) who.refuse(PAGE.reload);
  return args.q.trim().toLowerCase();
}
function readId(value: unknown): { platform: Platform; key: string } | null {
  if (typeof value !== "string") return null;
  const twitch = /^twitch:(\w{1,25})$/.exec(value), youtube = /^youtube:(UC[\w-]{22})$/.exec(value);
  return twitch ? { platform: "twitch", key: twitch[1]! } : youtube ? { platform: "youtube", key: youtube[1]! } : null;
}
function idArg(value: unknown, who: PageCaller): { platform: Platform; key: string } {
  return readId(value) ?? who.refuse(PAGE.notListed);
}
function snowflake(value: unknown, who: PageCaller): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d{17,20}$/.test(value)) who.refuse(PAGE.reload);
  return value;
}
function messageArg(value: unknown, who: PageCaller): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string") who.refuse(PAGE.reload);
  const text = value.trim();
  if (text.length > 300) who.refuse(PAGE.messageLong);
  return text || null;
}
const rowId = (row: Pick<Channel, "platform" | "key">) => `${row.platform}:${row.key}`;
const nameOf = (row: Channel) => outside(row.name || row.key, 60);
const matches = (row: Channel, entry: LogEntry) => row.platform === entry.platform && row.key === entry.key;
const latest = (log: Entry[], row: Channel, kinds: readonly LogKind[]) => log.find(entry => matches(row, entry) && kinds.includes(entry.kind));
const last = (log: Entry[], row: Channel) => latest(log, row, ["live", "video", "failed"]);
const lastAt = (log: Entry[], row: Channel) => latest(log, row, ["live", "ended", "video"])?.at
  ?? (row.platform === "twitch" ? row.back_at ?? row.started_at : row.burst_at);
/** The server's own line for a channel's alerts: what its Message field starts with. */
const serverLine = (row: Channel, settings: StreamsSettings) => (row.platform === "twitch" ? settings.liveMessage : settings.videoMessage);

/** What needs a look about one channel: Twitch lost it, its feed is quiet, or its last alert didn't post. */
type Trouble = { kind: "gone" } | { kind: "feed"; days: number } | { kind: "failed"; why: string; channel: string | null };
function troubleOf(row: Channel, log: Entry[], feeds: ReadonlyMap<string, FeedState>, settings: StreamsSettings, tested: Readonly<Record<string, number>>, now: number): Trouble | null {
  if (row.state === "blocked") return null;
  if (row.state === "gone") return { kind: "gone" };
  const feed = row.platform === "youtube" ? feeds.get(row.key) : undefined;
  if (feed && feed.fails >= 2) return { kind: "feed", days: feed.since ? Math.max(1, Math.floor((now - feed.since) / DAY)) : feed.fails };
  const attempt = last(log, row);
  if (attempt?.kind !== "failed") return null;
  const channel = attempt.channel ?? null;
  // A Test alert that posted there since proves it fixed. A channel it doesn't post in any more isn't its problem now
  // (postAlert's choice; without any, the system channel, which only a Discord read could name).
  if (channel && (tested[channel] ?? 0) > attempt.at) return null;
  const posts = row.post_channel ?? (row.source === "member" ? settings.memberChannel : null) ?? settings.channel;
  if (posts && posts !== channel) return null;
  return { kind: "failed", why: attempt.why ?? "other", channel };
}
/** Where a channel's alerts go when its own channel is deleted: where staff pick another. */
const pickFor = (row: Channel, settings: StreamsSettings): ChannelPick =>
  row.post_channel ? "own" : row.source === "member" && settings.memberChannel ? "members" : "alerts";

async function stateOf(ctx: Ctx, core: StreamsCore, guild: string) {
  const settings = await core.settings(guild), rows = await serverRows(ctx, guild), log = await readLog(ctx, guild);
  // These feed states are bot-wide; only this server's YouTube keys are looked up in them.
  const feeds = new Map((await ctx.shared.kv.list<FeedState>("streams:yt:")).map(({ key, value }) => [key.slice("streams:yt:".length), value]));
  const tested = await readTested(ctx, guild), now = Date.now();
  // Each row's trouble once: lists filter, sort and show by it.
  const seen = new Map<Channel, Trouble | null>();
  const trouble = (row: Channel) => {
    if (!seen.has(row)) seen.set(row, troubleOf(row, log, feeds, settings, tested, now));
    return seen.get(row) ?? null;
  };
  // Where Test alert posts (runTest's testChannels): the alerts channel, and the members' own. Without an alerts channel
  // it posts in the system channel, which only a Discord read could name, and data handlers make none: no Test alert
  // is offered beside a line then (Settings still has one).
  const targets = [settings.channel, TWITCH && settings.memberAdds && settings.memberChannel !== settings.channel ? settings.memberChannel : null];
  const testsIn = (channel: string | null) => Boolean(channel) && targets.includes(channel);
  const canTest = (found: Trouble) => found.kind === "failed" && TESTABLE.includes(found.why) && testsIn(found.channel);
  /** A row's trouble in words, for its window and its notice. */
  const line = (row: Channel): string | null => {
    const found = trouble(row);
    if (!found) return null;
    if (found.kind === "gone") return PAGE.gone(nameOf(row));
    if (found.kind === "feed") return PAGE.feedQuiet(nameOf(row), found.days);
    return PAGE.failed([nameOf(row)], 0, found.why, { test: canTest(found), pick: pickFor(row, settings) });
  };
  return { settings, rows, log, now, trouble, testsIn, canTest, line };
}
type State = Awaited<ReturnType<typeof stateOf>>;

/**
 * What needs a look, one line each, with the channel it's about when there is one and a Test alert beside the ones a
 * test can prove fixed: the server's own problems (core keeps one per purpose), then the channels'. Channels whose
 * last alert didn't post in one channel for one reason share a line.
 */
type Notice = { id: string; line: string; channel_id?: string; can_test?: boolean };
async function noticesOf(state: State, problems: Awaited<ReturnType<StreamsCore["problems"]>>): Promise<{ server: Notice[]; channels: Notice[] }> {
  const { settings, rows } = state, channels: Notice[] = [];
  const groups = new Map<string, { names: string[]; row: Channel; found: Trouble & { kind: "failed" } }>();
  for (const row of rows) {
    const found = state.trouble(row);
    if (!found) continue;
    if (found.kind !== "failed") { channels.push({ id: `row:${rowId(row)}`, line: state.line(row)! }); continue; }
    const id = `failed:${found.channel ?? "none"}:${found.why}`, group = groups.get(id);
    if (group) group.names.push(nameOf(row));
    else { groups.set(id, { names: [nameOf(row)], row, found }); channels.push({ id, line: "" }); }
  }
  for (const notice of channels) {
    const group = groups.get(notice.id);
    if (!group) continue;
    const test = state.canTest(group.found), shown = group.names.slice(0, 2);
    notice.line = PAGE.failed(shown, group.names.length - shown.length, group.found.why, { test, pick: pickFor(group.row, settings) });
    if (group.found.channel) notice.channel_id = group.found.channel;
    if (test) notice.can_test = true;
  }
  const failing = (platform: Platform) => rows.some(row => row.platform === platform && state.trouble(row)?.kind === "failed");
  const server: Notice[] = [];
  for (const { purpose, kind, text, channel } of problems) {
    if (purpose.startsWith("youtube ")) continue;
    // A kind of alert that failed is said by the channels whose last alert did: they name the streamers.
    if (((purpose === "live" || purpose === "member-live") && failing("twitch")) || (purpose === "video" && failing("youtube"))) continue;
    // Fixed words by purpose and kind, never the stored text: for kind other, the module's own two sentences are known
    // (deliver.ts), and anything else is Discord's or a host's words.
    const why = kind !== "other" ? kind : text === NO_ALERTS_CHANNEL ? "no_channel" : text === ALERT_FAILED ? "error" : "other";
    // A test clears these (runTest), when it posts in their channel.
    const test = ["live", "member-live", "test", "member-test"].includes(purpose) && TESTABLE.includes(why) && (channel ? state.testsIn(channel) : Boolean(settings.channel));
    const pick: ChannelPick = channel && channel === settings.memberChannel ? "members" : !channel || channel === settings.channel ? "alerts" : "any";
    const line = ["live", "member-live", "video", "test", "member-test", "panel"].includes(purpose) ? PAGE.postProblem(purpose, why, { test, pick })
      : purpose === "ping-role" ? PAGE.pingRole : purpose === "notify-role" ? PAGE.notifyRole : purpose === "shorts" ? PAGE.shortsOver : PAGE.otherProblem;
    if (!server.some(found => found.line === line)) server.push({ id: `problem:${purpose}`, line, ...(channel ? { channel_id: channel } : {}), ...(test ? { can_test: true } : {}) });
  }
  return { server, channels };
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const guild = who.guild.id, state = await stateOf(ctx, core, guild), { settings, rows, now } = state;
  const made = await joinRole(ctx, guild), { server, channels } = await noticesOf(state, await core.problems(guild));
  const own = rows.filter(row => row.source !== "member" && row.state !== "blocked"), members = rows.filter(row => row.source === "member");
  const room = Math.max(0, NOTICES - server.length), shown = [...server, ...channels.slice(0, room)];
  if (channels.length > room) shown.push({ id: "more", line: PAGE.more(channels.length - room) });
  const live = rows.filter(row => row.live && row.state === "on"), left = LIMITS.server - own.length, ownPings = own.filter(row => row.ping_role).length;
  return {
    own: own.length, own_max: LIMITS.server, members: members.filter(row => row.state === "on").length, members_max: LIMITS.members,
    // The server's own channels with a problem: the Channels tab's count and the tile's (two that share a notice line
    // count two, as their rows do). The notice box shows while it has any line, a server-wide problem's too.
    live: live.length, own_trouble: own.filter(row => state.trouble(row)).length,
    held: members.filter(row => row.state === "on" && row.skipped).length,
    own_hint: PAGE.of(LIMITS.server), members_hint: PAGE.of(LIMITS.members), twitch_on: TWITCH, member_adds: settings.memberAdds,
    // Who may link their own, shown, not changed, while members link their own.
    ...(TWITCH && settings.memberAdds ? settings.memberRole ? { member_role: settings.memberRole } : { member_role_anyone: true } : {}),
    can_make_role: NOTIFY_ME && (!settings.pingRole || settings.pingRole !== made), notices: shown,
    full: left <= 0, ...(left <= 0 ? { room_line: PAGE.full } : left < LIMITS.perForm ? { room_line: PAGE.room(left) } : {}),
    ...(TWITCH ? { members_line: settings.memberAdds ? PAGE.membersOn : PAGE.membersOff } : {}),
    ping_mode: settings.pingRole ? "role" : "none",
    ...(!settings.pingRole ? { role_line: PAGE.noPing(PING_EVERYONE, NOTIFY_ME) } : NOTIFY_ME && settings.pingRole !== made ? { role_line: PAGE.pickedRole } : {}),
    ...(ownPings ? { own_ping_line: PAGE.ownPing(ownPings) } : {}),
    // /setup shows Post the panel only while members link their own.
    ...(TWITCH && settings.memberAdds ? { panel_line: PAGE.panel(core.command("setup")) } : {}),
    live_now: live.sort((a, b) => (b.back_at ?? b.started_at ?? now) - (a.back_at ?? a.started_at ?? now)).slice(0, 50).map(row => {
      const started = row.back_at ?? row.started_at ?? now;
      return bare({ id: rowId(row), name: nameOf(row), detail: row.source === "member" ? PAGE.memberDetail : PAGE.platform[row.platform],
        title: row.title ? outside(row.title, 140) : undefined, game: row.game ? outside(row.game, 60) : undefined,
        started_at: started, live_line: PAGE.liveFor(PAGE.length(now - started)), ...alertLink(row) });
    }), settings: bare(settings),
  };
}

const alertLink = (row: Channel) => row.alert_channel && row.alert_id ? { alert_channel: row.alert_channel, alert_id: row.alert_id } : {};
function status(row: Channel, problem: Trouble | null) {
  const member = row.source === "member";
  if (member && row.state !== "blocked" && row.skipped) return { status: PAGE.heldTag[row.skipped] ?? PAGE.heldTag.unsafe!, status_tone: "warning" };
  const kind = member && row.state === "blocked" ? "blocked" : row.live && row.state === "on" ? "live" : problem ? "trouble" : member ? "posting" : "on";
  const tones = { blocked: "muted", live: "danger", trouble: "warning", posting: "success", on: "success" };
  return { status: PAGE.status[kind], status_tone: tones[kind] };
}
/** A list's order: what needs a look first (a problem, a member's held stream), then who is live, then the rest; blocked last. */
const rank = (row: Channel, problem: Trouble | null) =>
  row.state === "blocked" ? 3 : problem || (row.source === "member" && row.skipped) ? 0 : row.live && row.state === "on" ? 1 : 2;
async function channels(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const scope = choice(args.scope, ["server", "members"] as const, who), q = search(args, who), { limit, offset } = pageOf(args, who, 50);
  const show = choice(args.show, scope === "server" ? ["all", "twitch", "youtube", "trouble"] : ["all", "held", "blocked"], who, "all");
  const state = await stateOf(ctx, core, who.guild.id), { settings, log, now } = state;
  const rows = state.rows.filter(row => (row.source === "member") === (scope === "members") && (scope === "members" || row.state !== "blocked")
    && (!q || `${row.name}\n${row.key}`.toLowerCase().includes(q))
    && (show === "all" || show === row.platform || (show === "trouble" && state.trouble(row))
      || (show === "held" && row.state === "on" && row.skipped) || (show === "blocked" && row.state === "blocked")))
    // By name within each rank, Twitch and YouTube together.
    .sort((a, b) => rank(a, state.trouble(a)) - rank(b, state.trouble(b)) || nameOf(a).localeCompare(nameOf(b), "en", { sensitivity: "base" }));
  const page = [];
  for (const row of rows.slice(offset, offset + limit)) {
    const problem = state.trouble(row), member = row.source === "member";
    const result = bare({ id: rowId(row), key: row.key, name: nameOf(row), platform: row.platform,
      platform_name: PAGE.platform[row.platform], handle_line: PAGE.handle(row.platform, outside(row.key, 25)),
      ...status(row, problem), last_at: lastAt(log, row), trouble_line: state.line(row),
      post_channel: row.post_channel ?? (member ? settings.memberChannel : null) ?? settings.channel,
    });
    if (member) {
      // The held stream's title, so staff can judge the call: never one held as against the rules (live.ts keeps none).
      const held = row.state === "on" && row.skipped ? latest(log, row, ["held"]) : undefined;
      page.push({ ...result, ...bare({ member: row.member_id, member_id: row.member_id,
        held_line: row.state === "on" && row.skipped ? PAGE.heldLine(row.skipped) : undefined,
        // Only a title the AI checked (a topic hold); a role or 18+ hold says it isn't shown.
        held_title: held?.title && row.skipped === "topic" ? outside(held.title, 140) : undefined,
        held_title_line: row.state === "on" && row.skipped ? PAGE.titleHidden(row.skipped) || undefined : undefined }),
        ...(row.state === "blocked" ? { blocked: true, blocked_line: PAGE.blockedLine(Math.max(1, Math.ceil((row.added_at + BLOCK_MS - now) / DAY))) } : {}) });
      continue;
    }
    const video = latest(log, row, ["video"]);
    page.push({ ...result, ...bare({ ping_role: row.ping_role ?? settings.pingRole, live: Boolean(row.live), ...alertLink(row),
      title: row.live && row.title ? outside(row.title, 140) : undefined, game: row.live && row.game ? outside(row.game, 60) : undefined,
      last_title: row.platform === "youtube" && video?.title ? outside(video.title, 140) : undefined,
      message_hint: PAGE.messageHint[row.platform] }) });
  }
  return { total: rows.length, rows: page };
}

function historyLine(entry: LogEntry): string {
  switch (entry.kind) {
    case "live": return PAGE.wentLive(outside(entry.game, 60));
    case "ended": return PAGE.ended(PAGE.length(entry.ms ?? 0));
    case "video": return PAGE.video(Boolean(entry.short));
    case "held": return PAGE.heldEntry(entry.why ?? "", outside(entry.game, 60));
    case "failed": return PAGE.failedEntry(entry.why ?? "other");
    case "gone": return PAGE.goneEntry;
    case "back": return PAGE.backEntry;
    case "renamed": return PAGE.renamed(outside(entry.from, 25));
  }
}
/** A History row's title: an alert's or video's, and a held stream's only when the AI checked it (a topic hold). */
const shownTitle = (entry: LogEntry) => (["live", "ended", "video"].includes(entry.kind) || (entry.kind === "held" && entry.why === "topic")) ? entry.title : undefined;
async function history(args: Args, who: PageCaller, ctx: Ctx) {
  const show = choice(args.show, ["all", "lives", "videos", "held", "problems"] as const, who, "all"), q = search(args, who);
  const { limit, offset } = pageOf(args, who, 50);
  // A search finds only what a row shows: a held title only for a topic hold.
  const log = (await readLog(ctx, who.guild.id)).filter(entry => (!q || `${entry.name}\n${entry.key}\n${shownTitle(entry) ?? ""}`.toLowerCase().includes(q))
    && (show === "all" || (show === "lives" && ["live", "ended"].includes(entry.kind)) || (show === "videos" && entry.kind === "video")
      || (show === "held" && entry.kind === "held") || (show === "problems" && ["failed", "gone"].includes(entry.kind))));
  const tone: Record<LogKind, string> = { live: "success", ended: "muted", video: "success", held: "warning", failed: "danger", gone: "warning", back: "success", renamed: "default" };
  return { total: log.length, rows: log.slice(offset, offset + limit).map(entry => bare({
    id: entry.id, at: entry.at, kind: entry.kind, tag: PAGE.tag[entry.kind === "video" && entry.short ? "short" : entry.kind], tone: tone[entry.kind],
    name: outside(entry.name || entry.key, 60), detail: entry.member ? PAGE.memberDetail : PAGE.platform[entry.platform], line: historyLine(entry),
    // A held stream's title shows too, so staff can judge the call, but not one held as against the rules.
    title: shownTitle(entry) ? outside(shownTitle(entry), 140) : undefined,
    channel_id: entry.kind === "failed" ? entry.channel : undefined,
    ...(["live", "video"].includes(entry.kind) && entry.channel && entry.alert ? { alert_channel: entry.channel, alert_id: entry.alert } : {}),
  })) };
}

async function preview(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const guild = who.guild.id;
  // A bad or foreign id has the same answer as a row that is no longer followed.
  const id = args.id === undefined ? null : readId(args.id);
  if (args.id !== undefined && !id) return { found: false };
  if (!id) {
    const settings = await core.settings(guild), made = await joinRole(ctx, guild), now = Date.now();
    const first = (await serverRows(ctx, guild)).find(row => row.platform === "twitch" && row.source !== "member" && row.state === "on");
    const form = ["part", "pingMode", "streams_channel", "streams_ping_role", "liveMessage", "videoMessage", "ended", "streams_quiet_for", "shorts"].some(key => key in args);
    const role = !form ? settings.pingRole : args.pingMode === "none" ? null : snowflake(args.streams_ping_role, who) ?? null;
    const message = form ? messageArg(args.liveMessage, who) ?? SETTINGS.liveMessage.default : settings.liveMessage;
    const sample = { ...(first ?? newRow(guild, "twitch", "", { name: "Your channel", url: "https://www.twitch.tv" })), ping_role: role };
    const name = safe(outside(sample.name, 60), 60), title = "Your stream title", game = "Just Chatting";
    return { found: true, preview: liveAlert({ line: fillLine(message, { ping: ping(role), name, platform: "Twitch", title, game }),
      name, url: sample.url, avatar: sample.avatar, title, game, preview: null, startedAt: now, backAt: null,
      notifyRole: notifyRole(sample, { ...settings, pingRole: role }, made) }) };
  }
  const state = await stateOf(ctx, core, guild), { settings, log, now } = state;
  const row = state.rows.find(found => found.platform === id.platform && found.key === id.key);
  if (!row || row.state === "blocked" || row.source === "member") return { found: false };
  const made = await joinRole(ctx, guild);
  // The window's live preview sends the form's fields: an emptied one there is the server's choice, not the saved one.
  // With all three emptied it can't tell (the Message field starts filled, so that's rare).
  const form = ["streams_where", "streams_ping", "message"].some(key => key in args);
  const post_channel = form ? snowflake(args.streams_where, who) ?? null : row.post_channel;
  const ping_role = form ? snowflake(args.streams_ping, who) ?? null : row.ping_role;
  const message = form ? messageArg(args.message, who) : row.message;
  const effective = { ...row, post_channel, ping_role, message }, role = ping_role ?? settings.pingRole;
  const notify = notifyRole(effective, settings, made), name = safe(outside(row.name, 60), 60), video = latest(log, row, ["video"]);
  const title = safe(outside(row.title || "Your stream title", 140)), game = safe(outside(row.game || "Just Chatting", 60), 60);
  const sample = row.platform === "twitch" ? liveAlert({
    line: fillLine(message ?? settings.liveMessage, { ping: ping(role), name, platform: "Twitch", title, game }),
    name, url: row.url, avatar: row.avatar, title, game, preview: null, startedAt: now, backAt: null, notifyRole: notify,
  }) : videoPost(fillLine(message ?? settings.videoMessage, { ping: ping(role), name,
    title: safe(outside(video?.title || "Your video title", 140)), url: row.url }), row.url, notify);
  const view = viewOf({ ...row, name: outside(row.name, 60), title: row.title ? outside(row.title, 140) : null,
    game: row.game ? outside(row.game, 60) : null }, null, notifyRole(row, settings, made));
  // The Message field starts with the line its alerts use: its own, or the server's.
  return bare({ found: true, id: rowId(row), post_channel: row.post_channel, ping_role: row.ping_role, message: row.message ?? serverLine(row, settings),
    message_hint: PAGE.messageHint[row.platform], trouble_line: state.line(row), preview: sample,
    // As Discord shows it: an ended stream's alert says so unless the server leaves alerts as they were.
    last: row.platform === "twitch" && row.alert_id ? row.live || settings.ended === "keep" ? liveAlert(view) : endedAlert(view, row.ended_at ?? now, null) : undefined,
    last_line: row.platform === "youtube" && video ? PAGE.lastVideo(outside(video.title, 140)) : undefined,
  });
}
const ping = (role: string | null) => role ? roleMention(role) : PING_EVERYONE ? "@everyone" : "";

// Every channel and role a method takes is checked here, to be this server's: the page API checks a picker Field's
// value only where the bot's page declares that Field, and a bot can have these methods without the page (an owner can
// delete it). core.checkSettingIn against the setting of that kind: an id it holds costs no read, a new one one listing.
async function serverIds(who: PageCaller, core: StreamsCore, channel: string | null, role: string | null, held: { channel?: string | null; role?: string | null } = {}) {
  if (channel && channel !== held.channel && !(await core.checkSettingIn(who.guild.id, "channel", channel)).ok) who.refuse(PAGE.pickChannel);
  if (role && role !== held.role && !(await core.checkSettingIn(who.guild.id, "pingRole", role)).ok) who.refuse(PAGE.pickRole);
}
async function add(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  if (typeof args.links !== "string" || args.links.length > 1_500) who.refuse(PAGE.reload);
  const links = args.links.split("\n").map(line => line.trim()).filter(Boolean);
  if (!links.length) who.refuse(PAGE.noLinks);
  const where = snowflake(args.streams_where, who) ?? null, role = snowflake(args.streams_ping, who) ?? null;
  await serverIds(who, core, where, role);
  const settings = await core.settings(who.guild.id);
  const result = await addMany(ctx, core, { guild: who.guild.id, user: who.user.id, links, where, ping: role, here: null });
  const words = plain(result.text, id => (id === settings.channel ? "the alerts channel" : "the channel you picked"));
  // Nothing added is a refusal, unless a YouTube @name was looked up: a refusal would undo the server's wait after it.
  if (!result.saved && !result.looked) who.refuse(words || PAGE.noLinks);
  return { done: words || PAGE.noLinks };
}
async function edit(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const { platform, key } = idArg(args.id, who), guild = who.guild.id, row = await getRow(ctx, guild, platform, key);
  if (!row || row.state === "blocked") who.refuse(PAGE.notListed);
  if (row.source === "member") who.refuse(PAGE.memberRow);
  const channel = snowflake(args.streams_where, who) ?? null, role = snowflake(args.streams_ping, who) ?? null, given = messageArg(args.message, who);
  // The row's own, saved before, were checked then.
  await serverIds(who, core, channel, role, { channel: row.post_channel, role: row.ping_role });
  // The field starts with the server's line: left as it is, the channel keeps following the server's.
  const message = given === serverLine(row, await core.settings(guild)).trim() ? null : given;
  await saveRow(ctx, { ...row, post_channel: channel, ping_role: role, message });
  return { done: PAGE.savedChannel(nameOf(row)) };
}
async function remove(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const id = idArg(args.id, who), text = await removeChannel(ctx, core, who.guild.id, rowId(id));
  if (text === NOT_LISTED) who.refuse(PAGE.notListed);
  return { done: plain(text) };
}
/** The notices a Test alert can clear, and all of them: the test's words count what it cleared. */
async function noticeIds(ctx: Ctx, core: StreamsCore, guild: string) {
  const { server, channels } = await noticesOf(await stateOf(ctx, core, guild), await core.problems(guild));
  const all = [...server, ...channels];
  return { testable: all.filter(notice => notice.can_test).map(notice => notice.id), all: new Set(all.map(notice => notice.id)) };
}
async function run(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const action = choice(args.action, ["test", "make_role"] as const, who), guild = who.guild.id;
  if (action === "make_role") {
    if (!NOTIFY_ME) who.refuse(PAGE.noMakeRole);
    // Whether the role it made is still there: when the roles can't be read, no second one (it fails closed).
    const made = await joinRole(ctx, guild);
    if (made) {
      let roles;
      try { roles = await ctx.discord.listRoles(guild); } catch (error) { who.refuse(PAGE.roleFailed[roleCause(error)]!); }
      const role = roles.find(found => found.id === made);
      if (role) who.refuse(PAGE.roleThere(outside(role.name, 60)));
    }
    const result = await createPingRole(ctx, core, guild);
    if (!result.ok) who.refuse(PAGE.roleFailed[result.cause]!);
    return { done: PAGE.roleMade };
  }
  // The only refusal: a refusal undoes the method's writes, and a test that ran keeps its own (the wait, core's count
  // of refusals and its problem, what a good post cleared), so a failed post is answered in words too.
  if (await core.cooldown(guild, who.user.id, "test", 10_000)) who.refuse(PAGE.testWait);
  const before = await noticeIds(ctx, core, guild);
  const result = await runTest(ctx, core, guild);
  const after = await noticeIds(ctx, core, guild), fixed = before.testable.filter(id => !after.all.has(id)).length;
  const alerts = result.posts.find(post => post.to === "alerts")!, members = result.posts.find(post => post.to === "members"), role = result.role;
  return { done: shortText([
    alerts.ok ? PAGE.tested(Boolean(members?.ok)) : PAGE.testFailed(alerts.channel === null ? "no_channel" : alerts.problem ?? "other", Boolean(members?.ok)),
    members && !members.ok ? PAGE.membersTestFailed(members.problem ?? "other") : "",
    fixed ? PAGE.fixed(fixed) : "",
    !role ? PING_EVERYONE ? "" : PAGE.testedRole.none : role.deleted ? PAGE.testedRole.deleted : role.warning ? PAGE.testedRole.unpingable : PAGE.testedRole.ok,
  ].filter(Boolean).join(" ")) };
}

const settingFields: Record<SettingKey, string> = { channel: "streams_channel", pingRole: "streams_ping_role", quietFor: "streams_quiet_for",
  memberRole: "streams_member_role", memberChannel: "streams_member_channel", liveMessage: "liveMessage", videoMessage: "videoMessage",
  ended: "ended", shorts: "shorts", memberAdds: "memberAdds", memberTopic: "memberTopic", memberMature: "memberMature" };
async function settings(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const part = choice(args.part, ["alerts", "members"] as const, who), guild = who.guild.id;
  if (part === "members" && !TWITCH) who.refuse(PAGE.reload);
  const current = await core.settings(guild);
  if (args.memberAdds !== undefined && typeof args.memberAdds !== "boolean") who.refuse(PAGE.reload);
  // Who gets pinged: Nobody, or A role, which then needs one.
  const mode = args.pingMode === undefined ? undefined : choice(args.pingMode, ["role", "none"] as const, who);
  if (mode === "role" && args.streams_ping_role === undefined) who.refuse(PAGE.pickPingRole);
  const keys: SettingKey[] = part === "alerts" ? ["channel", "pingRole", "liveMessage", "videoMessage", "ended", "quietFor", "shorts"]
    : (args.memberAdds ?? current.memberAdds) ? ["memberAdds", "memberChannel", "memberTopic", "memberMature"] : ["memberAdds"];
  const values: Partial<Record<SettingKey, unknown>> = {}, changed: SettingKey[] = [];
  for (const key of keys) {
    // The form leaves out an emptied field: a channel or role is then none and a text its default ("" reads so), while a
    // switch, choice or time (never emptied) stays as it is. /settings' own checks decide the rest.
    const setting = SETTINGS[key], given = key === "pingRole" && mode === "none" ? null : args[settingFields[key]];
    const value = given !== undefined ? given : setting.kind === "channel" || setting.kind === "role" ? null : setting.kind === "text" ? "" : current[key];
    const checked = setting.kind === "channel" || setting.kind === "role" ? await core.checkSettingIn(guild, key, value) : core.checkSetting(key, value);
    if (!checked.ok) who.refuse(plain(checked.words) || PAGE.settingBad(setting.label));
    if (JSON.stringify(checked.value) !== JSON.stringify(current[key])) { values[key] = checked.value; changed.push(key); }
  }
  // In an others' server, Shorts count against others' half (setup.ts shortsOverShare): refused past it, before a save.
  // The owner note first (taken back in an others' server): a Shorts no then answers in words, so a note it changed stays.
  const noted = await noteOwn(ctx, guild);
  if (changed.includes("shorts") && values.shorts === true && await shortsOverShare(ctx, guild)) {
    if (noted) return { done: PAGE.shortsOver };
    who.refuse(PAGE.shortsOver);
  }
  // Each Shorts change watches or lets go of a feed per YouTube channel: a presser waits between them.
  if (changed.includes("shorts") && await core.cooldown(guild, who.user.id, "shorts", 30_000)) who.refuse(PAGE.shortsWait);
  await noteOwn(ctx, guild);
  for (const key of changed) {
    try { await core.setSetting(guild, key, values[key] as StreamsSettings[SettingKey]); }
    catch { who.refuse(PAGE.settingBad(SETTINGS[key].label)); }
  }
  if (changed.length) await onSettingsChanged(guild, changed, ctx, core);
  return { done: PAGE.saved };
}

// Closed schemas keep ids as data and list every optional field the page uses.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const array = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const id: JsonSchema = { type: "string", maxLength: 40 }, snow: JsonSchema = { type: "string", maxLength: 20 };
const text300: JsonSchema = { type: "string", maxLength: 300 }, text200: JsonSchema = { type: "string", maxLength: 200 };
const paging: Record<string, JsonSchema> = { page: { type: "integer", minimum: 1, maximum: 1_000 }, limit: { type: "integer", minimum: 1, maximum: 50 }, q: { type: "string", maxLength: 100 } };
const listOutput = (row: JsonSchema) => object({ rows: array(row), total: integer });
const emptyList = { rows: [], total: 0 };
const channelRow: JsonSchema = object({ ...fields(string, "id key name platform platform_name handle_line status status_tone post_channel ping_role trouble_line alert_channel alert_id title game last_title message_hint member member_id held_line held_title held_title_line blocked_line"),
  last_at: integer, live: boolean, blocked: boolean }, ["id", "key", "name", "platform", "platform_name", "handle_line", "status", "status_tone"]);
const historyRow: JsonSchema = object({ ...fields(string, "id kind tag tone name detail line title channel_id alert_channel alert_id"), at: integer },
  ["id", "at", "kind", "tag", "tone", "name", "detail", "line"]);
const liveRow: JsonSchema = object({ ...fields(string, "id name detail title game live_line alert_channel alert_id"), started_at: integer }, ["id", "name", "detail", "started_at", "live_line"]);
const noticeRow: JsonSchema = object({ ...fields(string, "id line channel_id"), can_test: boolean }, ["id", "line"]);
const settingsSchema: JsonSchema = object({ ...fields(string, "channel pingRole liveMessage videoMessage ended memberRole memberChannel memberTopic"),
  quietFor: integer, ...fields(boolean, "shorts memberAdds memberMature") }, ["liveMessage", "videoMessage", "ended", "quietFor", "shorts", "memberAdds", "memberTopic", "memberMature"]);
const defaultSettings: Record<string, string | number | boolean> = Object.fromEntries(Object.entries(SETTINGS)
  .flatMap(([key, setting]) => "default" in setting ? [[key, setting.default]] : []));
const overviewCounts = fields(integer, "own own_max members members_max live own_trouble held");
const overviewFlags = fields(boolean, "twitch_on member_adds can_make_role full");
const overviewMaybe: Record<string, JsonSchema> = { ...fields(string, "own_hint members_hint role_line own_ping_line panel_line room_line members_line member_role"),
  member_role_anyone: boolean };
const overviewOutput: JsonSchema = object({ ...overviewCounts, ...overviewFlags,
  ...overviewMaybe, ping_mode: oneOf("role", "none"),
  notices: array(noticeRow), live_now: array(liveRow), settings: settingsSchema },
  [...Object.keys(overviewCounts), ...Object.keys(overviewFlags), "own_hint", "members_hint", "ping_mode", "notices", "live_now", "settings"]);

// Alert layouts have at most a container, its children, and a row's buttons. Gallery items have no type field.
const accessory: JsonSchema = object({ type: oneOf("button", "thumbnail"), ...fields(string, "style label url customId emoji") }, ["type"]);
const buttonRow: JsonSchema = object({ type: oneOf("row"), components: array(accessory) }, ["type"]);
const partFields: Record<string, JsonSchema> = { type: oneOf("text", "section", "gallery", "row"), content: string, text: array(string), accessory,
  items: array(object({ url: string, description: string }, ["url"])), components: array(accessory) };
const childPart: JsonSchema = object(partFields, ["type"]);
const layoutPart: JsonSchema = object({ ...partFields, type: oneOf("text", "container"), accentColor: integer, components: array(childPart) }, ["type"]);
const message: JsonSchema = object({ layout: array(layoutPart), content: string, components: array(buttonRow), pingRoles: array(string) }, []);
const previewOutput: JsonSchema = object({ found: boolean, ...fields(string, "id post_channel ping_role message message_hint trouble_line last_line"), preview: message, last: message }, ["found"]);
const alertsInput: Record<string, JsonSchema> = { pingMode: oneOf("role", "none"), streams_channel: snow, streams_ping_role: snow, liveMessage: text300,
  videoMessage: text300, ended: oneOf("edit", "delete", "keep"), streams_quiet_for: { type: "integer", minimum: 0, maximum: DAY }, shorts: boolean };
const channelInput: Record<string, JsonSchema> = { streams_where: snow, streams_ping: snow, message: text300 };
const method = (input: JsonSchema, run: typeof add) => ({ needs, input, output: object({ done: string }), run });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview, input: object({}), output: overviewOutput,
      empty: { own: 0, own_max: LIMITS.server, members: 0, members_max: LIMITS.members, live: 0, own_trouble: 0, held: 0,
        own_hint: PAGE.of(LIMITS.server), members_hint: PAGE.of(LIMITS.members), twitch_on: TWITCH, member_adds: MEMBERS_START_ON,
        can_make_role: NOTIFY_ME, full: false, ping_mode: "none", notices: [], live_now: [],
        settings: defaultSettings, role_line: PAGE.noPing(PING_EVERYONE, NOTIFY_ME) } },
    channels: { needs, run: channels, empty: emptyList, output: listOutput(channelRow),
      input: object({ scope: oneOf("server", "members"), ...paging, show: oneOf("all", "twitch", "youtube", "trouble", "held", "blocked") }, ["scope"]) },
    history: { needs, run: history, empty: emptyList, output: listOutput(historyRow),
      input: object({ ...paging, show: oneOf("all", "lives", "videos", "held", "problems") }, []) },
    preview: { needs, run: preview, empty: { found: false }, output: previewOutput,
      input: object({ id, ...channelInput, part: oneOf("alerts", "members"), ...alertsInput }, []) },
  },
  methods: {
    add: method(object({ links: { type: "string", maxLength: 1_500 }, streams_where: snow, streams_ping: snow }, ["links"]), add),
    edit: method(object({ id, ...channelInput }, ["id"]), edit), remove: method(object({ id }), remove),
    run: method(object({ action: oneOf("test", "make_role") }), run),
    // No Who may link their own: it's only checked, never given, so a role Discord manages (Twitch Subscriber, Server
    // Booster) is a right pick there, which the page's role picker never offers: it changes in Discord (/settings), and
    // the closed input refuses it.
    settings: method(object({ part: oneOf("alerts", "members"), ...alertsInput, memberAdds: boolean,
      streams_member_channel: snow, memberTopic: text200, memberMature: boolean }, ["part"]), settings),
  },
};
