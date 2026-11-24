// The streams template's test rig (templates/lib/streams/, docs/templates/streams.md): Twitch answered through
// ctx.twitch and camel's feed watching through ctx.feeds, a bot of the module with a probe that records its bus events,
// and small readers of a Run and its tables. Nothing here reaches the network. The shared harness (tests/template-
// harness.ts) carries the two hosts (rig.twitchApi, rig.feedsApi); a method replaced with `fail` is what the next call
// throws, which is how a test makes Twitch or a feed busy, rate limited or gone.
import assert from "node:assert/strict";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { FeedItem, FeedSubscription, Feeds, TwitchChannel, TwitchClip, TwitchFollow, TwitchHost, TwitchStream, TwitchVideo } from "../src/types.ts";
import { IDS, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";

export const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
export const pool = new LocalWorkerdExec();

export const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
export const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The test server's channels: where alerts go, and the members' own. */
export const ALERTS = "200000000000000041", MEMBERS = "200000000000000042";
/** The roles the test server has: the preview's Moderator lets anyone mention it; Member doesn't. */
export const PING = "100000000000000011", QUIET = "100000000000000012";
/** A YouTube channel the spec's server follows (UC…, 24 characters), and its feeds' URLs. */
export const UC = "UC1234567890abcdefghijkl";
/** Which of a channel's feeds camel watches: its uploads only, its Shorts, or the channel's own (the fallback). */
export const feedUrl = (id: string, kind: "uploads" | "shorts" | "all" = "uploads") =>
  (kind === "all" ? `https://www.youtube.com/feeds/videos.xml?channel_id=${id}` : `https://www.youtube.com/feeds/videos.xml?playlist_id=UU${kind === "uploads" ? "LF" : "SH"}${id.slice(2)}`);
export const YT = feedUrl(UC), YT_ALL = feedUrl(UC, "all"), YT_SHORTS = feedUrl(UC, "shorts");
export const twitchUrl = (login: string) => `https://www.twitch.tv/${login}`;

/**
 * What Twitch knows, as the module reads it through ctx.twitch (streams.md 13): its channels, what is live, past
 * broadcasts and clips, and the channels camel hears. `know` adds a channel, `goLive`/`offline` a stream, `video` a
 * past broadcast. Every call is kept in `calls`, every follow in `follows`, and `fail` makes one kind of call throw.
 */
export class FakeTwitch implements TwitchHost {
  /** Twitch's channels, by login (lowercase). */
  readonly channels = new Map<string, TwitchChannel>();
  /** What stream() answers: a channel, only while it is live. */
  readonly live = new Map<string, TwitchStream>();
  readonly videosBy = new Map<string, TwitchVideo[]>();
  readonly clipsBy = new Map<string, TwitchClip[]>();
  /** Every ctx.twitch call, in order: "channel:sam", "stream:sam", "videos:sam", "following". */
  readonly calls: string[] = [];
  /** The logins followed through the bot (ctx.twitch.follow), in order, and unfollowed. */
  readonly follows: string[] = [];
  readonly unfollows: string[] = [];
  /** The channels camel hears (ctx.twitch.following): by login, its status and where the watch came from. */
  readonly heard = new Map<string, Pick<TwitchFollow, "from" | "status">>();
  /** The Twitch channels a bot may hear (camel's 100, shared by its servers): a follow past it throws, as camel's does. */
  followCap = 100;
  /** What every call throws, whatever it is: camel's Twitch app at its budget, a 5xx. */
  allFails: string | null = null;
  private readonly fails = new Map<string, string>();

  /** A channel Twitch has (its `id` matches the rig's twitch event unless said), which camel hears. */
  know(login: string, options: { id?: string; name?: string; avatar?: string; description?: string } = {}): this {
    const key = login.toLowerCase(), name = options.name ?? login[0]!.toUpperCase() + login.slice(1);
    this.channels.set(key, {
      id: options.id ?? `tw-${key}`, login: key, name, url: twitchUrl(key), avatar: options.avatar ?? `https://static-cdn.jtvnw.net/jtv_user_pictures/${key}.png`,
      description: options.description ?? "", broadcasterType: "affiliate", createdAt: Date.now() - 365 * DAY, title: "", game: "", tags: [], language: "en",
    });
    this.heard.set(key, { from: "follow", status: "listening" });
    return this;
  }

  /** Camel hears a channel without the bot following it (the manifest's, another bot's): `status` as Twitch says. */
  hear(login: string, status: TwitchFollow["status"] = "listening", from: TwitchFollow["from"] = "manifest"): this {
    this.heard.set(login.toLowerCase(), { from, status });
    return this;
  }

  /** A channel goes live: stream() says so until `offline`. */
  goLive(login: string, stream: { id?: string; startedAt?: number; title?: string; game?: string; thumbnail?: string; mature?: boolean; tags?: string[] } = {}): this {
    const key = login.toLowerCase(), channel = this.channels.get(key);
    this.live.set(key, {
      id: stream.id ?? `st-${key}-${this.live.size + 1}`, login: key, name: channel?.name ?? key, url: twitchUrl(key),
      title: stream.title ?? "", game: stream.game ?? "", viewers: 120, startedAt: stream.startedAt ?? Date.now(),
      thumbnail: stream.thumbnail ?? `https://static-cdn.jtvnw.net/previews-ttv/live_user_${key}-1280x720.jpg`,
      tags: stream.tags ?? [], language: "en", mature: stream.mature ?? false,
    });
    return this;
  }

  offline(login: string): this {
    this.live.delete(login.toLowerCase());
    return this;
  }

  /** A past broadcast (for the end card): newest first, as videos answers. */
  video(login: string, video: { id: string; createdAt?: number; seconds?: number; url?: string; title?: string }): this {
    const key = login.toLowerCase(), id = video.id;
    this.videosBy.set(key, [...(this.videosBy.get(key) ?? []), {
      id, url: video.url ?? `https://www.twitch.tv/videos/${id}`, title: video.title ?? "A stream", type: "archive",
      createdAt: video.createdAt ?? Date.now(), seconds: video.seconds ?? 3_600, views: 10, thumbnail: `https://static-cdn.jtvnw.net/cf_vods/${id}.jpg`,
    }].sort((a, b) => b.createdAt - a.createdAt));
    return this;
  }

  clip(login: string, clip: { id: string; createdAt?: number }): this {
    const key = login.toLowerCase();
    this.clipsBy.set(key, [...(this.clipsBy.get(key) ?? []), {
      id: clip.id, url: `https://clips.twitch.tv/${clip.id}`, title: "A clip", creator: key, views: 5,
      createdAt: clip.createdAt ?? Date.now(), thumbnail: `https://clips-media.twitch.tv/${clip.id}.jpg`, seconds: 30,
    }]);
    return this;
  }

  /** What `method` throws from now on ("channel", "stream", "follow", "unfollow", "following", "videos", "clips"). */
  fail(method: string, text: string): this {
    this.fails.set(method, text);
    return this;
  }

  /** What every call throws (all of it at once). */
  failAll(text: string | null): this {
    this.allFails = text;
    return this;
  }

  /** Answers again: one kind of call's failure, or every one's when no method is named. */
  pass(method?: string): this {
    if (method) this.fails.delete(method); else this.fails.clear();
    return this;
  }

  /** Every call whose name starts with `name`, e.g. "stream". */
  asked(name: string): string[] {
    return this.calls.filter(call => call.startsWith(`${name}:`) || call === name);
  }

  /** Forget every call so far (not what Twitch knows, nor the follows). */
  clear(): this {
    this.calls.length = 0;
    return this;
  }

  private refuse(method: string): void {
    const text = this.allFails ?? this.fails.get(method);
    if (text) throw new Error(text);
  }

  async channel(login: string): Promise<TwitchChannel | null> {
    this.calls.push(`channel:${login}`);
    this.refuse("channel");
    return this.channels.get(login.toLowerCase()) ?? null;
  }

  async stream(login: string): Promise<TwitchStream | null> {
    this.calls.push(`stream:${login}`);
    this.refuse("stream");
    return this.live.get(login.toLowerCase()) ?? null;
  }

  async clips(login: string, options: { days?: number; limit?: number } = {}): Promise<TwitchClip[]> {
    this.calls.push(`clips:${login}`);
    this.refuse("clips");
    return (this.clipsBy.get(login.toLowerCase()) ?? []).slice(0, options.limit ?? 20);
  }

  async videos(login: string, options: { type?: "all" | "archive" | "highlight" | "upload"; limit?: number } = {}): Promise<TwitchVideo[]> {
    this.calls.push(`videos:${login}`);
    this.refuse("videos");
    return (this.videosBy.get(login.toLowerCase()) ?? []).filter(video => !options.type || options.type === "all" || video.type === options.type).slice(0, options.limit ?? 20);
  }

  async follow(login: string): Promise<{ followed: boolean }> {
    this.calls.push(`follow:${login}`);
    this.refuse("follow");
    const key = login.toLowerCase();
    // A channel camel hears already is not a second follow: only a new one can go past the cap.
    const followed = [...this.heard.values()].filter(found => found.from === "follow").length;
    if (this.heard.get(key)?.from !== "follow" && followed >= this.followCap) {
      throw new Error(`a bot hears ${this.followCap} Twitch channels at most, and this one would hear ${followed + 1}: unfollow some (ctx.twitch.unfollow)`);
    }
    this.follows.push(key);
    this.heard.set(key, { from: "follow", status: "listening" });
    return { followed: true };
  }

  async unfollow(login: string): Promise<{ unfollowed: boolean }> {
    this.calls.push(`unfollow:${login}`);
    this.refuse("unfollow");
    const key = login.toLowerCase();
    this.unfollows.push(key);
    if (this.heard.get(key)?.from === "follow") this.heard.delete(key);
    return { unfollowed: true };
  }

  async following(): Promise<TwitchFollow[]> {
    this.calls.push("following");
    this.refuse("following");
    return [...this.heard].map(([login, found]) => ({ login, ...found }));
  }
}

/**
 * camel's feed watching as ctx.feeds (streams.md 13): what each URL answers (`serve`), which URLs the bot watches and
 * the calls it made. A URL never served is a feed that isn't there (a 404); `fail` makes reads, watches or the list
 * throw camel's words ("The feed answered HTTP 404", "The feed's last fetch failed; it is retried later").
 */
export class FakeFeeds implements Feeds {
  /** What read answers, by URL: the feed's items, newest first. A URL not served answers a 404. */
  readonly bodies = new Map<string, FeedItem[]>();
  /** The feeds camel watches for the bot (list): a set of URLs. */
  readonly watching = new Set<string>();
  /** Every ctx.feeds call, in order: "watch:<url>", "unwatch:<url>", "list", "read:<url>". */
  readonly calls: string[] = [];
  readonly watches: string[] = [];
  readonly unwatches: string[] = [];
  readonly reads: string[] = [];
  /** The feeds a bot may watch (camel's 20, shared with other modules): a watch past it throws, as camel's does. */
  watchCap = 20;
  /** What every call throws (camel's feed service down). */
  allFails: string | null = null;
  private readonly fails = new Map<string, string>();

  /** What a URL answers, newest first; its author names the channel ("Sam Plays"). */
  serve(url: string, items: Array<Partial<FeedItem> & { title: string; link: string }> = []): this {
    this.bodies.set(url, items.map((item, i) => ({
      id: item.id ?? `yt:video:${item.link.split(/[=/]/).pop() ?? i}`, title: item.title, link: item.link,
      published: item.published ?? new Date().toISOString(), author: item.author ?? null, summary: item.summary ?? "", ...(item.image ? { image: item.image } : {}),
    })));
    return this;
  }

  /** What `method` ("read", "watch", "unwatch", "list") throws from now on, or one URL's read. */
  fail(method: string, text: string): this {
    this.fails.set(method, text);
    return this;
  }

  failAll(text: string | null): this {
    this.allFails = text;
    return this;
  }

  /** Answers again: one method's or URL's failure, or every one's when nothing is named. */
  pass(method?: string): this {
    if (method) this.fails.delete(method); else this.fails.clear();
    return this;
  }

  asked(name: string): string[] {
    return this.calls.filter(call => call.startsWith(`${name}:`) || call === name);
  }

  clear(): this {
    this.calls.length = 0;
    this.watches.length = 0;
    this.unwatches.length = 0;
    this.reads.length = 0;
    return this;
  }

  private refuse(method: string, url?: string): void {
    // A URL's failure is its read's (the feed that answers 404); a method's covers every call of it.
    const text = this.allFails ?? this.fails.get(method) ?? (method === "read" && url ? this.fails.get(url) : undefined);
    if (text) throw new Error(text);
  }

  async watch(url: string, name?: string): Promise<void> {
    this.calls.push(`watch:${url}`);
    this.refuse("watch", url);
    // A URL the bot watches already is not a second feed: only a new one can go past the cap.
    if (!this.watching.has(url) && this.watching.size >= this.watchCap) throw new Error(`Feed limit: ${this.watchCap} per bot and 100 per owner`);
    this.watches.push(url);
    this.watching.add(url);
    void name;
  }

  async unwatch(url: string): Promise<void> {
    this.calls.push(`unwatch:${url}`);
    this.refuse("unwatch", url);
    this.unwatches.push(url);
    this.watching.delete(url);
  }

  async list(): Promise<FeedSubscription[]> {
    this.calls.push("list");
    this.refuse("list");
    return [...this.watching].map(url => ({ url }));
  }

  async read(url: string): Promise<FeedItem[]> {
    this.calls.push(`read:${url}`);
    this.reads.push(url);
    this.refuse("read", url);
    const items = this.bodies.get(url);
    if (!items) throw new Error("The feed answered HTTP 404");
    return items;
  }
}

/**
 * A module that records the streams bus events as another module would hear them (`streams:live`, `streams:video`,
 * `streams:ended`): one probe row each. A bot with it has two modules, so its commands are `/stream …` as the spec says.
 */
const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  migrations: ["create table if not exists probe_streams (id integer primary key, name text not null, data text not null, at integer not null)"],
  on: {
    "streams:live": async (data, ctx) => { await ctx.sql.exec("insert into probe_streams (name, data, at) values ('streams:live', ?, ?)", JSON.stringify(data), Date.now()); },
    "streams:video": async (data, ctx) => { await ctx.sql.exec("insert into probe_streams (name, data, at) values ('streams:video', ?, ?)", JSON.stringify(data), Date.now()); },
    "streams:ended": async (data, ctx) => { await ctx.sql.exec("insert into probe_streams (name, data, at) values ('streams:ended', ?, ?)", JSON.stringify(data), Date.now()); },
  },
});`;

/** streams's files as they are, for a test that changes one line of the module (as templates-announce.test.ts does). */
export async function streamsFiles(): Promise<Record<string, string>> {
  return (await assembleTemplate(["streams"])).files;
}

/** Give streams successive budget readings in each event, keeping the final reading for the rest of the event. */
export async function budgetFiles(budget: "callsLeft" | "timeLeft", readings: number[], remaining: number) {
  const files = await streamsFiles(), path = "lib/core/core.ts";
  const original = `${budget}: () => ${budget}(s)`;
  assert.ok(files[path]!.includes(original));
  files[path] = files[path]!.replace(original, `${budget}: (() => {
    const readings: number[] = ${JSON.stringify(readings)};
    return () => readings.shift() ?? ${remaining};
  })()`);
  return files;
}

/** streams's files plus the probe module that records its bus events (a bot with two modules: `/stream …`). */
async function withProbe(from: string[] | Record<string, string>): Promise<Record<string, string>> {
  const assembled = Array.isArray(from) ? (await assembleTemplate(from)) : undefined;
  const files = { ...(assembled?.files ?? from as Record<string, string>) };
  files["lib/probe/index.ts"] = PROBE;
  files["bot.ts"] = botTs([...(assembled?.modules ?? ["streams"]), "probe"]);
  return files;
}

/**
 * A bot of streams (or the files given) with its probe, Twitch and camel's feeds answered by fakes, and its tables.
 * `bareBot` is the same bot without them: what a camel-bots server with neither has.
 */
export async function streamsBot(from: string[] | Record<string, string> = ["streams"]): Promise<{ rig: TemplateRig; twitch: FakeTwitch; feeds: FakeFeeds }> {
  const twitch = new FakeTwitch(), feeds = new FakeFeeds();
  const rig = await TemplateRig.start(await withProbe(from), pool);
  rig.twitchApi = twitch;
  rig.feedsApi = feeds;
  // Every module's tables (core's help runs them all), before a test writes a row or a setting by hand.
  ok(await rig.command("help"));
  return { rig, twitch, feeds };
}

/** A bot of streams with neither ctx.twitch nor ctx.feeds set: every such call throws as live where they aren't set up. */
export async function bareBot(from: string[] | Record<string, string> = ["streams"]): Promise<TemplateRig> {
  const rig = await TemplateRig.start(await withProbe(from), pool);
  ok(await rig.command("help"));
  return rig;
}

export const ok = (run: Run | undefined): Run => {
  assert.ok(run, "nothing ran: no alarm was set");
  assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
  return run;
};
/** What the run answered privately (its last reply, else the card it edited in place), as text. */
export function answer(run: Run): string {
  ok(run);
  const shown = [...run.actions].reverse();
  const said = shown.find(action => action.type === "reply") ?? shown.find(action => action.type === "edit") ?? shown.find(action => action.type === "send");
  assert.ok(said && "message" in said, "the run said nothing");
  return textOf(said.message);
}
/** What the run sent to a channel, joined. */
export function sent(run: Run, channel: string): string {
  return run.actions.flatMap(action => (action.type === "send" && action.channel === channel ? [textOf(action.message)] : [])).join("\n");
}
/** Every message the run sent, in any channel: what went out in one alert. */
export function sends(run: Run): Array<{ id: string; channel: string; message: unknown }> {
  return run.actions.flatMap(action => (action.type === "send" ? [{ id: action.id, channel: action.channel, message: action.message }] : []));
}
/** The run's edits, in order. */
export function edits(run: Run): Array<{ id: string; channel: string; message: unknown }> {
  return run.actions.flatMap(action => (action.type === "edit" ? [{ id: action.messageId, channel: action.channel, message: action.message }] : []));
}
/** The role mentions in a message's texts (`<@&…>`), as its ping line would carry them. */
export const mentions = (text: string): string[] => [...text.matchAll(/<@&(\d+)>/g)].map(found => found[1]!);

/** The module's settings for a server: the ones given, changed; the rest as they were (or their defaults). */
export const setStreams = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) => {
  rig.execIn(guild, "create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  const [row] = rig.queryIn<{ value: string }>(guild, "select value from core_settings where guild = ? and module = 'streams'", guild);
  const merged = { ...(row ? JSON.parse(row.value) as Record<string, unknown> : {}), ...values };
  for (const store of [guild, null]) rig.execIn(store, "insert into core_settings (guild, module, value) values (?, 'streams', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(merged));
};
/** The module's settings as they are saved (what staff changed; nothing for the defaults). */
export const streamsSettings = (rig: TemplateRig, guild: string = IDS.guildA): Record<string, unknown> => {
  const [row] = rig.queryIn<{ value: string }>(guild, "select value from core_settings where guild = ? and module = 'streams'", guild);
  return row ? JSON.parse(row.value) as Record<string, unknown> : {};
};

/** One of a server's rows, as the module keeps it. */
export type Row = {
  guild_id: string; platform: "twitch" | "youtube"; key: string; ext_id: string | null; name: string; url: string; source: string; member_id: string | null;
  post_channel: string | null; ping_role: string | null; message: string | null; state: string; added_at: number; live: number; stream_id: string | null;
  started_at: number | null; ended_at: number | null; back_at: number | null; title: string | null; game: string | null; alert_id: string | null;
  alert_channel: string | null; alert_line: string | null; last_ping_at: number | null; burst_at: number | null; burst_n: number; burst_message: string | null;
  skipped: string | null; shorts: number;
};
/** A server's rows, its own channels first as serverRows orders them. */
export const rows = (rig: TemplateRig, guild: string = IDS.guildA): Row[] =>
  rig.queryIn<Row>(null, "select * from streams_channels where guild_id = ? order by source = 'member', state = 'blocked', platform desc, name collate nocase", guild);
export const rowFor = (rig: TemplateRig, platform: "twitch" | "youtube", key: string, guild: string = IDS.guildA): Row | undefined =>
  rig.queryIn<Row>(null, "select * from streams_channels where guild_id = ? and platform = ? and key = ?", guild, platform, key)[0];

/** A row put there as an earlier event would have: a channel the server followed (for tests that skip the form). */
export const addRow = (rig: TemplateRig, fields: Partial<Row> & { platform: "twitch" | "youtube"; key: string }, guild: string = IDS.guildA): Row => {
  const full: Row = {
    guild_id: guild, platform: fields.platform, key: fields.key, ext_id: fields.ext_id ?? (fields.platform === "twitch" ? `tw-${fields.key}` : null),
    name: fields.name ?? fields.key, url: fields.url ?? (fields.platform === "twitch" ? twitchUrl(fields.key) : `https://www.youtube.com/channel/${fields.key}`),
    source: fields.source ?? "staff", member_id: fields.member_id ?? null, post_channel: fields.post_channel ?? null, ping_role: fields.ping_role ?? null,
    message: fields.message ?? null, state: fields.state ?? "on", added_at: fields.added_at ?? Date.now(), live: fields.live ?? 0, stream_id: fields.stream_id ?? null,
    started_at: fields.started_at ?? null, ended_at: fields.ended_at ?? null, back_at: fields.back_at ?? null, title: fields.title ?? null, game: fields.game ?? null,
    alert_id: fields.alert_id ?? null, alert_channel: fields.alert_channel ?? null, alert_line: fields.alert_line ?? null, last_ping_at: fields.last_ping_at ?? null,
    burst_at: fields.burst_at ?? null, burst_n: fields.burst_n ?? 0, burst_message: fields.burst_message ?? null, skipped: fields.skipped ?? null, shorts: fields.shorts ?? 0,
  };
  rig.execIn(null, `insert into streams_channels (guild_id, platform, key, ext_id, name, url, source, member_id, post_channel, ping_role, message, state, added_at,
      live, stream_id, started_at, ended_at, back_at, title, game, alert_id, alert_channel, alert_line, last_ping_at, burst_at, burst_n, burst_message, skipped, shorts)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  full.guild_id, full.platform, full.key, full.ext_id, full.name, full.url, full.source, full.member_id, full.post_channel, full.ping_role, full.message,
  full.state, full.added_at, full.live, full.stream_id, full.started_at, full.ended_at, full.back_at, full.title, full.game, full.alert_id, full.alert_channel,
  full.alert_line, full.last_ping_at, full.burst_at, full.burst_n, full.burst_message, full.skipped, full.shorts);
  return full;
};

/** The module's problems in a server (what /settings shows), by purpose. */
export const problems = (rig: TemplateRig, guild: string = IDS.guildA): Array<{ purpose: string; detail: string; failures: number }> =>
  [guild, null].flatMap(store => rig.queryIn<{ purpose: string; detail: string; failures: number }>(store, "select purpose, detail, failures from core_problems where guild = ? and module = 'streams' order by purpose", guild));
/** The module's timers, across the server and global delivery contexts. */
export const timers = (rig: TemplateRig, kind?: string): Array<{ kind: string; key: string; guild: string; due: number; data: string }> =>
  [IDS.guildA, null].flatMap(store => rig.queryIn<{ kind: string; key: string; guild: string; due: number; data: string }>(store, `select kind, key, guild, due, data from core_timers where module = 'streams'${kind ? " and kind = ?" : ""} order by kind, key`, ...(kind ? [kind] : [])));
/** A ctx.kv value (the module keeps which feed it watches there). */
export const kv = <T = unknown>(rig: TemplateRig, key: string): T | undefined => {
  const [row] = rig.queryIn<{ value: string }>(null, "select value from kv where key = ?", key);
  return row ? JSON.parse(row.value) as T : undefined;
};
/** The bus events the probe recorded, in order. */
export const events = (rig: TemplateRig, name?: string): Array<{ name: string; data: Record<string, unknown> }> =>
  rig.queryIn<{ name: string; data: string }>(null, `select name, data from probe_streams${name ? " where name = ?" : ""} order by id`, ...(name ? [name] : []))
    .map(row => ({ name: row.name, data: JSON.parse(row.data) as Record<string, unknown> }));
/** The roles someone holds in the test server. */
export const held = (rig: TemplateRig, user: string): string[] => [...(rig.roles.get(user) ?? [])].sort();

/** core's sweep, as the first of the day (its daily work) unless `daily: false`; `daily` again is forced for a next day. */
export async function sweep(rig: TemplateRig, options: { daily?: boolean } = {}): Promise<Run> {
  if (options.daily !== false) rig.execIn(null, "delete from core_state where name = 'sweep_day'");
  return ok(await rig.schedule("core:sweep", null));
}

/** The servers this event asked Discord about, including reads that threw. */
export const serverReads = (run: Run): string[] =>
  run.calls.filter(call => call.method === "getServer").map(call => String(call.args[0]));

/** The setup card's message id (its buttons are pressed on it). */
export async function setup(rig: TemplateRig, guild: string = IDS.guildA): Promise<{ run: Run; id: string }> {
  const run = await rig.command("stream setup", {}, { guild });
  ok(run);
  return { run, id: rig.lastMessageId(run) };
}

/** Add channels: the form in #general (or `channel`), with the lines and, when given, where they post and who they ping. */
export async function addChannels(rig: TemplateRig, links: string[], options: { channel?: string; messageId?: string; where?: string; ping?: string; user?: Person; guild?: string } = {}): Promise<Run> {
  return rig.click("streams:add", {
    ...(options.messageId ? { messageId: options.messageId } : {}), channel: options.channel ?? IDS.general, ...(options.user ? { user: options.user } : {}),
    ...(options.guild ? { guild: options.guild } : {}),
    modal: "streams-add", fields: { links: links.join("\n") }, ...(options.where || options.ping ? { selected: { ...(options.where ? { where: [options.where] } : {}), ...(options.ping ? { ping: [options.ping] } : {}) } } : {}),
  });
}

/** Every alarm that is set, firing one at a time (a fan-out's timers, a busy retry, the refresh), until none is left. */
export async function fireAll(rig: TemplateRig, most = 10): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < most; i++) {
    const run = await rig.alarm("core:timer", null) ?? await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
  }
  return runs;
}

/** Whether a YouTube video post's link is on its own line under the message (a plain message, so Discord plays it). */
export const videoLine = /^https:\/\/www\.youtube\.com\/(watch\?v=|shorts\/)[\w-]+$/m;
