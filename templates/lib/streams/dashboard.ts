// The dashboard reads only this server's rows. Its actions share the setup card's plain functions.
import type { ChannelInfo, Ctx, GuildRole, JsonSchema } from "camel-bots";
import { fitText, roleMention, type ModuleUi, type PageCaller } from "../core/index.ts";
import { LIMITS, MEMBERS_START_ON, NOTIFY_ME, PING_EVERYONE, TWITCH } from "./config.ts";
import { SETTINGS, type StreamsCore, type StreamsSettings } from "./settings.ts";
import { getRow, newRow, saveRow, serverRows, type Channel, type Platform } from "./store.ts";
import { readLog, type LogEntry, type LogKind } from "./history.ts";
import type { FeedState } from "./youtube.ts";
import { joinRole, notifyRole, readRoles } from "./pings.ts";
import { addMany, createPingRole, onSettingsChanged, removeChannel, runTest } from "./setup.ts";
import { fillLine, lengthText, safe } from "./links.ts";
import { viewOf } from "./live.ts";
import { endedAlert, liveAlert, PAGE, videoPost } from "./views.ts";

const needs = ["manageServer"] as const;
const DAY = 86_400_000;
/** Lines the notice box shows; the rest of the channels' are "And n more in Channels." */
const NOTICES = 6;
type Args = Record<string, unknown>;
type Entry = LogEntry & { id: string };
type SettingKey = keyof typeof SETTINGS;
const cleanText = (text: string) => text.replace(/\n/g, " ").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
function outside(text: string | null | undefined, max: number): string {
  return fitText(cleanText(text ?? "").replace(/<(?:@[!&]?\d+|#\d+|t:-?\d+(?::[a-zA-Z])?|\/[^>\s]{1,64}:\d+|a?:\w{1,32}:\d+)>/g, "")
    .replace(/\d{15,}/g, "…").replace(/\s+/g, " ").trim(), max);
}

/** A whole sentence when one fits, otherwise the last whole word. */
function shortText(text: string): string {
  if (text.length <= 200) return text;
  const start = text.slice(0, 200), ends = [...start.matchAll(/[.!?](?=\s|$)/g)];
  return ends.length ? start.slice(0, ends[ends.length - 1]!.index! + 1) : start.slice(0, Math.max(0, start.lastIndexOf(" "))).trim();
}

function plain(text: string, channelWord = (_id: string) => "the channel you picked", roleWord = (_id: string) => "the role you picked"): string {
  return shortText(text.split("\n").map(line => {
    let words = cleanText(line).replace(/\\([\\*_~`|>#-])/g, "$1")
      .replace(/<#(\d+)>/g, (_, id: string) => channelWord(id)).replace(/<@&(\d+)>/g, (_, id: string) => roleWord(id))
      .replace(/(?:✅|❌|⚠️?|🧪|🔔|🔕) ?/gu, "").replace(/ → /g, ", ").replace(/\s+/g, " ");
    // Removing one mark can join two more in a stranger's name.
    while (/\*\*|__|`|-# /.test(words)) words = words.replace(/\*\*|__|`|-# /g, "");
    return words.trim();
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
const matches = (row: Channel, entry: LogEntry) => row.platform === entry.platform && row.key === entry.key;
const latest = (log: Entry[], row: Channel, kinds: readonly LogKind[]) => log.find(entry => matches(row, entry) && kinds.includes(entry.kind));
const last = (log: Entry[], row: Channel) => latest(log, row, ["live", "video", "failed"]);
const lastAt = (log: Entry[], row: Channel) => latest(log, row, ["live", "ended", "video"])?.at
  ?? (row.platform === "twitch" ? row.back_at ?? row.started_at : row.burst_at);

function trouble(row: Channel, log: Entry[], feeds: ReadonlyMap<string, FeedState>, now: number): string | null {
  if (row.state === "blocked") return null;
  const name = outside(row.name || row.key, 60), feed = row.platform === "youtube" ? feeds.get(row.key) : undefined;
  if (row.state === "gone") return plain(PAGE.gone(name));
  if (feed && feed.fails >= 2) return plain(PAGE.feedQuiet(name, feed.since ? Math.max(1, Math.floor((now - feed.since) / DAY)) : feed.fails));
  const attempt = last(log, row);
  return attempt?.kind === "failed" ? plain(PAGE.failed(name, attempt.why ?? "other")) : null;
}
async function stateOf(ctx: Ctx, core: StreamsCore, guild: string) {
  const settings = await core.settings(guild), rows = await serverRows(ctx, guild), log = await readLog(ctx, guild);
  // These feed states are bot-wide; only this server's YouTube keys are looked up in them.
  const feeds = new Map((await ctx.shared.kv.list<FeedState>("streams:yt:")).map(({ key, value }) => [key.slice("streams:yt:".length), value]));
  return { settings, rows, log, trouble: (row: Channel) => trouble(row, log, feeds, Date.now()) };
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const guild = who.guild.id, state = await stateOf(ctx, core, guild), { settings, rows, log } = state;
  const made = await joinRole(ctx, guild), problems = await core.problems(guild), now = Date.now();
  const own = rows.filter(row => row.source !== "member" && row.state !== "blocked"), members = rows.filter(row => row.source === "member");
  // What needs a look, one row each with the channel it is about when there is one: the server's own problems (core
  // keeps one per purpose) first, then each channel's, so a long list's cut says "more in Channels" truly.
  type Notice = { id: string; line: string; channel_id?: string };
  const server: Notice[] = [], channels: Notice[] = [];
  for (const row of [...own, ...members]) {
    const line = state.trouble(row), attempt = last(log, row);
    if (line) channels.push({ id: `row:${rowId(row)}`, line, ...(attempt?.kind === "failed" && attempt.channel ? { channel_id: attempt.channel } : {}) });
  }
  // Test alert beside the notices only when one of them is about posting, which a test can prove fixed.
  const posts = ["live", "member-live", "video", "test", "panel"];
  const canTest = rows.some(row => row.state !== "blocked" && last(log, row)?.kind === "failed") || problems.some(problem => posts.includes(problem.purpose));
  for (const { purpose, kind, text, channel } of problems) {
    if (purpose.startsWith("youtube ")) continue;
    // A kind of alert that failed is said by the channel whose last alert did, when one does.
    if (["live", "member-live", "video"].includes(purpose) && rows.some(row => row.state !== "blocked" && last(log, row)?.kind === "failed"
      && (purpose === "video" ? row.platform === "youtube" : row.platform === "twitch" && (row.source === "member") === (purpose === "member-live")))) continue;
    const line = posts.includes(purpose) ? PAGE.postProblem(purpose, kind)
      : plain(text) || (purpose === "ping-role" ? PAGE.pingRole : purpose === "notify-role" ? PAGE.notifyRole : PAGE.otherProblem);
    if (!server.some(found => found.line === line)) server.push({ id: `problem:${purpose}`, line, ...(channel ? { channel_id: channel } : {}) });
  }
  const room = Math.max(0, NOTICES - server.length), shown = [...server, ...channels.slice(0, room)];
  if (channels.length > room) shown.push({ id: "more", line: PAGE.more(channels.length - room) });
  const live = rows.filter(row => row.live && row.state === "on");
  return {
    own: own.length, own_max: LIMITS.server, members: members.filter(row => row.state === "on").length, members_max: LIMITS.members,
    // Needs a look counts everything that does; the Channels tab its own channels with a problem.
    live: live.length, trouble: server.length + channels.length, own_trouble: own.filter(row => state.trouble(row)).length,
    held: members.filter(row => row.state === "on" && row.skipped).length,
    own_hint: PAGE.of(LIMITS.server), members_hint: PAGE.of(LIMITS.members), twitch_on: TWITCH, member_adds: settings.memberAdds,
    can_make_role: NOTIFY_ME && (!settings.pingRole || settings.pingRole !== made), notices: shown, can_test: canTest,
    full: own.length >= LIMITS.server, ...(own.length >= LIMITS.server ? { full_line: PAGE.full } : {}),
    ...(NOTIFY_ME ? { role_line: !settings.pingRole ? PAGE.noPing : settings.pingRole === made ? PAGE.madeRole : PAGE.pickedRole } : {}),
    ...(TWITCH ? { panel_line: plain(PAGE.panel(core.command("setup"))) } : {}),
    live_now: live.sort((a, b) => (b.back_at ?? b.started_at ?? now) - (a.back_at ?? a.started_at ?? now)).slice(0, 50).map(row => bare({
      id: rowId(row), name: outside(row.name || row.key, 60), detail: row.source === "member" ? PAGE.memberDetail : PAGE.platform[row.platform],
      title: row.title ? outside(row.title, 140) : undefined, game: row.game ? outside(row.game, 60) : undefined,
      started_at: row.back_at ?? row.started_at ?? now, ...alertLink(row),
    })), settings: bare(settings),
  };
}

const alertLink = (row: Channel) => row.alert_channel && row.alert_id ? { alert_channel: row.alert_channel, alert_id: row.alert_id } : {};
function status(row: Channel, problem: string | null) {
  const member = row.source === "member";
  if (member && row.state !== "blocked" && row.skipped) return { status: PAGE.heldTag[row.skipped] ?? PAGE.heldTag.unsafe!, status_tone: "warning" };
  const kind = member && row.state === "blocked" ? "blocked" : row.live && row.state === "on" ? "live" : problem ? "trouble" : member ? "posting" : "on";
  const tones = { blocked: "muted", live: "danger", trouble: "warning", posting: "success", on: "success" };
  return { status: PAGE.status[kind], status_tone: tones[kind] };
}
/** A list's order: what needs a look first (a problem, a member's held stream), then who is live, then by name; blocked last. */
const rank = (row: Channel, problem: string | null) =>
  row.state === "blocked" ? 3 : problem || (row.source === "member" && row.skipped) ? 0 : row.live && row.state === "on" ? 1 : 2;
async function channels(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const scope = choice(args.scope, ["server", "members"] as const, who), q = search(args, who), { limit, offset } = pageOf(args, who, 50);
  const show = choice(args.show, scope === "server" ? ["all", "twitch", "youtube", "trouble"] : ["all", "held", "blocked"], who, "all");
  const state = await stateOf(ctx, core, who.guild.id), { settings, log } = state;
  const rows = state.rows.filter(row => (row.source === "member") === (scope === "members") && (scope === "members" || row.state !== "blocked")
    && (!q || `${row.name}\n${row.key}`.toLowerCase().includes(q))
    && (show === "all" || show === row.platform || (show === "trouble" && state.trouble(row))
      || (show === "held" && row.state === "on" && row.skipped) || (show === "blocked" && row.state === "blocked")))
    // serverRows' order (by name) within each rank: a stable sort keeps it.
    .sort((a, b) => rank(a, state.trouble(a)) - rank(b, state.trouble(b)));
  const empty_line = scope === "server" ? PAGE.noChannels : settings.memberAdds ? PAGE.noMembers : PAGE.membersOff;
  return { total: rows.length, empty_line, rows: rows.slice(offset, offset + limit).map(row => {
    const problem = state.trouble(row), member = row.source === "member";
    const result = bare({ id: rowId(row), key: row.key, name: outside(row.name || row.key, 60), platform: row.platform,
      platform_name: PAGE.platform[row.platform], handle_line: plain(PAGE.handle(row.platform, outside(row.key, 25))),
      ...status(row, problem), last_at: lastAt(log, row), trouble_line: problem,
      post_channel: row.post_channel ?? (member ? settings.memberChannel : null) ?? settings.channel,
    });
    if (member) return { ...result, ...bare({ member: row.member_id, member_id: row.member_id,
      held_line: row.state === "on" && row.skipped ? PAGE.heldLine(row.skipped) : undefined }),
      ...(row.state === "blocked" ? { blocked: true, blocked_line: PAGE.blockedLine } : {}) };
    const video = latest(log, row, ["video"]);
    return { ...result, ...bare({ ping_role: row.ping_role ?? settings.pingRole, live: Boolean(row.live), ...alertLink(row),
      title: row.live && row.title ? outside(row.title, 140) : undefined, game: row.live && row.game ? outside(row.game, 60) : undefined,
      last_title: row.platform === "youtube" && video?.title ? outside(video.title, 140) : undefined,
      message_hint: PAGE.messageHint[row.platform] }) };
  }) };
}

function historyLine(entry: LogEntry): string {
  switch (entry.kind) {
    case "live": return PAGE.wentLive(outside(entry.game, 60));
    case "ended": return PAGE.ended(lengthText(entry.ms ?? 0));
    case "video": return PAGE.video(Boolean(entry.short));
    case "held": return PAGE.heldEntry(entry.why ?? "");
    case "failed": return PAGE.failedEntry(entry.why ?? "other");
    case "gone": return PAGE.goneEntry;
    case "back": return PAGE.backEntry;
    case "renamed": return PAGE.renamed(outside(entry.from, 25));
  }
}
async function history(args: Args, who: PageCaller, ctx: Ctx) {
  const show = choice(args.show, ["all", "lives", "videos", "held", "problems"] as const, who, "all"), q = search(args, who);
  const { limit, offset } = pageOf(args, who, 50);
  const log = (await readLog(ctx, who.guild.id)).filter(entry => (!q || `${entry.name}\n${entry.key}\n${entry.title ?? ""}`.toLowerCase().includes(q))
    && (show === "all" || (show === "lives" && ["live", "ended"].includes(entry.kind)) || (show === "videos" && entry.kind === "video")
      || (show === "held" && entry.kind === "held") || (show === "problems" && ["failed", "gone"].includes(entry.kind))));
  const tone: Record<LogKind, string> = { live: "success", ended: "muted", video: "success", held: "warning", failed: "danger", gone: "warning", back: "success", renamed: "default" };
  return { total: log.length, rows: log.slice(offset, offset + limit).map(entry => bare({
    id: entry.id, at: entry.at, kind: entry.kind, tag: PAGE.tag[entry.kind === "video" && entry.short ? "short" : entry.kind], tone: tone[entry.kind],
    name: outside(entry.name || entry.key, 60), detail: entry.member ? PAGE.memberDetail : PAGE.platform[entry.platform], line: plain(historyLine(entry)),
    title: ["live", "ended", "video"].includes(entry.kind) && entry.title ? outside(entry.title, 140) : undefined,
    channel_id: entry.kind === "failed" ? entry.channel : undefined,
    ...(["live", "video"].includes(entry.kind) && entry.channel && entry.alert ? { alert_channel: entry.channel, alert_id: entry.alert } : {}),
  })) };
}

async function preview(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const guild = who.guild.id;
  // A bad or foreign id has the same answer as a row that is no longer followed.
  const id = args.id === undefined ? null : readId(args.id);
  if (args.id !== undefined && !id) return { found: false };
  const row = id ? await getRow(ctx, guild, id.platform, id.key) : null;
  if (id && (!row || row.state === "blocked" || row.source === "member")) return { found: false };
  const settings = await core.settings(guild), made = await joinRole(ctx, guild), now = Date.now();
  if (!row) {
    const first = (await serverRows(ctx, guild)).find(row => row.platform === "twitch" && row.source !== "member" && row.state === "on");
    const form = ["part", "streams_channel", "streams_ping_role", "liveMessage", "videoMessage", "ended", "streams_quiet_for", "shorts"].some(key => key in args);
    const role = form ? snowflake(args.streams_ping_role, who) ?? null : settings.pingRole;
    const message = form ? messageArg(args.liveMessage, who) ?? SETTINGS.liveMessage.default : settings.liveMessage;
    const sample = { ...(first ?? newRow(guild, "twitch", "", { name: "Your channel", url: "https://www.twitch.tv" })), ping_role: role };
    const name = safe(outside(sample.name, 60), 60), title = "Your stream title", game = "Just Chatting";
    return { found: true, preview: liveAlert({ line: fillLine(message, { ping: ping(role), name, platform: "Twitch", title, game }),
      name, url: sample.url, avatar: sample.avatar, title, game, preview: null, startedAt: now, backAt: null,
      notifyRole: notifyRole(sample, { ...settings, pingRole: role }, made) }) };
  }
  const log = await readLog(ctx, guild);
  const feeds = new Map((await ctx.shared.kv.list<FeedState>("streams:yt:")).map(({ key, value }) => [key.slice("streams:yt:".length), value]));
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
  return bare({ found: true, id: rowId(row), post_channel: row.post_channel, ping_role: row.ping_role, message: row.message,
    message_hint: PAGE.messageHint[row.platform], trouble_line: trouble(row, log, feeds, now), preview: sample,
    // As Discord shows it: an ended stream's alert says so unless the server leaves alerts as they were.
    last: row.platform === "twitch" && row.alert_id ? row.live || settings.ended === "keep" ? liveAlert(view) : endedAlert(view, row.ended_at ?? now, null) : undefined,
    last_line: row.platform === "youtube" && video ? plain(PAGE.lastVideo(outside(video.title, 140))) : undefined,
  });
}
const ping = (role: string | null) => role ? roleMention(role) : PING_EVERYONE ? "@everyone" : "";

/** Pickers are checked once per kind, only for the values this action changes. */
async function checkPicks(ctx: Ctx, who: PageCaller, channelIds: string[], roleIds: string[]) {
  const guild = who.guild.id;
  let channels: ChannelInfo[] = [], roles: GuildRole[] = [];
  if (channelIds.length) {
    try { channels = await ctx.discord.listChannels(guild); } catch { who.refuse(PAGE.checkLater); }
    if (channelIds.some(id => !channels.some(channel => channel.id === id && ["text", "announcement"].includes(channel.type)))) who.refuse(PAGE.pickChannel);
  }
  if (roleIds.includes(guild)) who.refuse(PAGE.pickRole);
  if (roleIds.length && NOTIFY_ME) {
    try { roles = await ctx.discord.listRoles(guild); } catch { who.refuse(PAGE.checkLater); }
    if (roleIds.some(id => !roles.some(role => role.id === id && !role.managed))) who.refuse(PAGE.pickRole);
  }
  return { channels, roles };
}
async function add(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  if (typeof args.links !== "string" || args.links.length > 1_500) who.refuse(PAGE.reload);
  const links = args.links.split("\n").map(line => line.trim()).filter(Boolean);
  if (!links.length) who.refuse(PAGE.noLinks);
  const where = snowflake(args.streams_where, who) ?? null, role = snowflake(args.streams_ping, who) ?? null;
  const { channels, roles } = await checkPicks(ctx, who, where ? [where] : [], role ? [role] : []);
  const settings = await core.settings(who.guild.id), roleName = (id: string) => roles.find(role => role.id === id)?.name;
  const result = await addMany(ctx, core, { guild: who.guild.id, user: who.user.id, links, where, ping: role, here: null, roleName });
  const words = plain(result.text, id => {
    const channel = channels.find(channel => channel.id === id);
    return channel ? `#${outside(channel.name, 60)}` : id === settings.channel ? "the alerts channel" : "the channel you picked";
  }, id => roleName(id) ? `@${outside(roleName(id), 60)}` : "the role you picked");
  if (!result.saved) who.refuse(words || PAGE.noLinks);
  return { done: words };
}
async function edit(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const { platform, key } = idArg(args.id, who), row = await getRow(ctx, who.guild.id, platform, key);
  if (!row || row.state === "blocked") who.refuse(PAGE.notListed);
  if (row.source === "member") who.refuse(PAGE.memberRow);
  const channel = snowflake(args.streams_where, who) ?? null, role = snowflake(args.streams_ping, who) ?? null, message = messageArg(args.message, who);
  const { roles } = await checkPicks(ctx, who, channel && channel !== row.post_channel ? [channel] : [], role && role !== row.ping_role ? [role] : []);
  await saveRow(ctx, { ...row, post_channel: channel, ping_role: role, message });
  const picked = roles.find(found => found.id === role);
  return { done: [PAGE.savedChannel(plain(outside(row.name || row.key, 60))),
    picked && !picked.mentionable ? PAGE.notMentionable(plain(outside(picked.name, 60))) : ""].filter(Boolean).join(" ") };
}
async function remove(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const id = idArg(args.id, who), text = await removeChannel(ctx, core, who.guild.id, rowId(id));
  if (text === PAGE.notListed) who.refuse(PAGE.notListed);
  return { done: plain(text) };
}
async function run(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const action = choice(args.action, ["test", "make_role"] as const, who), guild = who.guild.id;
  if (action === "make_role") {
    if (!NOTIFY_ME) who.refuse(PAGE.noMakeRole);
    const made = await joinRole(ctx, guild), role = made ? (await readRoles(ctx, guild)).find(role => role.id === made) : undefined;
    if (role) who.refuse(plain(PAGE.roleThere(outside(role.name, 60))));
    if (!(await createPingRole(ctx, core, guild)).ok) who.refuse(PAGE.roleFailed);
    return { done: PAGE.roleMade };
  }
  if (await core.cooldown(guild, who.user.id, "test", 10_000)) who.refuse(PAGE.testWait);
  const result = await runTest(ctx, core, guild), alerts = result.posts.find(post => post.to === "alerts")!;
  if (!alerts.ok) who.refuse(PAGE.testFailed(alerts.channel === null ? "no_channel" : alerts.problem ?? "other"));
  const members = result.posts.find(post => post.to === "members"), role = result.role;
  return { done: plain([PAGE.tested(Boolean(members?.ok)), members && !members.ok ? PAGE.membersTestFailed(members.problem ?? "other") : "",
    !role ? PING_EVERYONE ? "" : PAGE.testedRole.none : role.warning === "The ping role was deleted. Pick another one." ? PAGE.testedRole.deleted
      : role.warning ? PAGE.testedRole.unpingable : PAGE.testedRole.ok].filter(Boolean).join(" ")) };
}

const settingFields: Record<SettingKey, string> = { channel: "streams_channel", pingRole: "streams_ping_role", quietFor: "streams_quiet_for",
  memberRole: "streams_member_role", memberChannel: "streams_member_channel", liveMessage: "liveMessage", videoMessage: "videoMessage",
  ended: "ended", shorts: "shorts", memberAdds: "memberAdds", memberTopic: "memberTopic", memberMature: "memberMature" };
async function settings(args: Args, who: PageCaller, ctx: Ctx, core: StreamsCore) {
  const part = choice(args.part, ["alerts", "members"] as const, who), guild = who.guild.id;
  if (part === "members" && !TWITCH) who.refuse(PAGE.reload);
  const current = await core.settings(guild);
  if (args.memberAdds !== undefined && typeof args.memberAdds !== "boolean") who.refuse(PAGE.reload);
  const keys: SettingKey[] = part === "alerts" ? ["channel", "pingRole", "liveMessage", "videoMessage", "ended", "quietFor", "shorts"]
    : (args.memberAdds ?? current.memberAdds) ? ["memberAdds", "memberRole", "memberChannel", "memberTopic", "memberMature"] : ["memberAdds"];
  const values: Partial<Record<SettingKey, unknown>> = {}, changed: SettingKey[] = [];
  for (const key of keys) {
    // The form leaves out an emptied field: a channel or role is then none and a text its default ("" reads so), while a
    // switch, choice or time (never emptied) stays as it is. /settings' own checks decide the rest.
    const setting = SETTINGS[key], given = args[settingFields[key]];
    const value = given !== undefined ? given : setting.kind === "channel" || setting.kind === "role" ? null : setting.kind === "text" ? "" : current[key];
    const checked = core.checkSetting(key, value);
    if (!checked.ok) who.refuse(plain(checked.words) || PAGE.settingBad(setting.label));
    if (JSON.stringify(checked.value) !== JSON.stringify(current[key])) { values[key] = checked.value; changed.push(key); }
  }
  // A changed channel or role is this server's (core.checkSettingIn: a channel the bot can see, of the setting's kinds),
  // and a role isn't @everyone or a bot's (ours, as Add channels checks a ping role).
  for (const key of changed) {
    if ((SETTINGS[key].kind !== "channel" && SETTINGS[key].kind !== "role") || values[key] === null) continue;
    if (values[key] === guild) who.refuse(PAGE.pickRole);
    const found = await core.checkSettingIn(guild, key, values[key]);
    if (!found.ok) who.refuse(plain(found.words) || PAGE.settingBad(SETTINGS[key].label));
  }
  await checkPicks(ctx, who, [], changed.filter(key => SETTINGS[key].kind === "role" && values[key] !== null)
    .map(key => snowflake(values[key], who) ?? who.refuse(PAGE.reload)));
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
const channelRow: JsonSchema = object({ ...fields(string, "id key name platform platform_name handle_line status status_tone post_channel ping_role trouble_line alert_channel alert_id title game last_title message_hint member member_id held_line blocked_line"),
  last_at: integer, live: boolean, blocked: boolean }, ["id", "key", "name", "platform", "platform_name", "handle_line", "status", "status_tone"]);
const historyRow: JsonSchema = object({ ...fields(string, "id kind tag tone name detail line title channel_id alert_channel alert_id"), at: integer },
  ["id", "at", "kind", "tag", "tone", "name", "detail", "line"]);
const liveRow: JsonSchema = object({ ...fields(string, "id name detail title game alert_channel alert_id"), started_at: integer }, ["id", "name", "detail", "started_at"]);
const noticeRow: JsonSchema = object({ ...fields(string, "id line channel_id") }, ["id", "line"]);
const settingsSchema: JsonSchema = object({ ...fields(string, "channel pingRole liveMessage videoMessage ended memberRole memberChannel memberTopic"),
  quietFor: integer, ...fields(boolean, "shorts memberAdds memberMature") }, ["liveMessage", "videoMessage", "ended", "quietFor", "shorts", "memberAdds", "memberTopic", "memberMature"]);
const defaultSettings: Record<string, string | number | boolean> = Object.fromEntries(Object.entries(SETTINGS)
  .flatMap(([key, setting]) => "default" in setting ? [[key, setting.default]] : []));
const overviewCounts = fields(integer, "own own_max members members_max live trouble own_trouble held");
const overviewFlags = fields(boolean, "twitch_on member_adds can_make_role can_test full");
const overviewOutput: JsonSchema = object({ ...overviewCounts, ...overviewFlags, ...fields(string, "own_hint members_hint role_line panel_line full_line"),
  notices: array(noticeRow), live_now: array(liveRow), settings: settingsSchema }, [...Object.keys(overviewCounts), ...Object.keys(overviewFlags), "own_hint", "members_hint", "notices", "live_now", "settings"]);

// Alert layouts have at most a container, its children, and a row's buttons. Gallery items have no type field.
const accessory: JsonSchema = object({ type: oneOf("button", "thumbnail"), ...fields(string, "style label url customId emoji") }, ["type"]);
const buttonRow: JsonSchema = object({ type: oneOf("row"), components: array(accessory) }, ["type"]);
const partFields: Record<string, JsonSchema> = { type: oneOf("text", "section", "gallery", "row"), content: string, text: array(string), accessory,
  items: array(object({ url: string, description: string }, ["url"])), components: array(accessory) };
const childPart: JsonSchema = object(partFields, ["type"]);
const layoutPart: JsonSchema = object({ ...partFields, type: oneOf("text", "container"), accentColor: integer, components: array(childPart) }, ["type"]);
const message: JsonSchema = object({ layout: array(layoutPart), content: string, components: array(buttonRow), pingRoles: array(string) }, []);
const previewOutput: JsonSchema = object({ found: boolean, ...fields(string, "id post_channel ping_role message message_hint trouble_line last_line"), preview: message, last: message }, ["found"]);
const alertsInput: Record<string, JsonSchema> = { streams_channel: snow, streams_ping_role: snow, liveMessage: text300, videoMessage: text300,
  ended: oneOf("edit", "delete", "keep"), streams_quiet_for: { type: "integer", minimum: 0, maximum: DAY }, shorts: boolean };
const channelInput: Record<string, JsonSchema> = { streams_where: snow, streams_ping: snow, message: text300 };
const method = (input: JsonSchema, run: typeof add) => ({ needs, input, output: object({ done: string }), run });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview, input: object({}), output: overviewOutput,
      empty: { own: 0, own_max: LIMITS.server, members: 0, members_max: LIMITS.members, live: 0, trouble: 0, own_trouble: 0, held: 0,
        own_hint: PAGE.of(LIMITS.server), members_hint: PAGE.of(LIMITS.members), twitch_on: TWITCH, member_adds: MEMBERS_START_ON,
        can_make_role: NOTIFY_ME, can_test: false, full: false, notices: [], live_now: [], settings: defaultSettings, ...(NOTIFY_ME ? { role_line: PAGE.noPing } : {}) } },
    channels: { needs, run: channels, empty: emptyList, output: object({ rows: array(channelRow), total: integer, empty_line: string }, ["rows", "total"]),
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
    settings: method(object({ part: oneOf("alerts", "members"), ...alertsInput, memberAdds: boolean, streams_member_role: snow,
      streams_member_channel: snow, memberTopic: text200, memberMature: boolean }, ["part"]), settings),
  },
};
