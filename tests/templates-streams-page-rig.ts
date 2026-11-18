// The stream dashboard's shared seed and readers. The replay uses the same server and rows.
import assert from "node:assert/strict";
import type { WireMessage } from "../src/runtime/rpc.ts";
import type { ChannelInfo, GuildRole } from "../src/types.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { logEvent, logPrefix, type LogEntry } from "../templates/lib/streams/history.ts";
import { IDS, TemplateRig, type PageAs, type PagePerson } from "./template-harness.ts";
import { addRow, ALERTS, DAY, FakeFeeds, FakeTwitch, HOUR, MEMBERS, ok, PING, pool, QUIET, setStreams, UC, type Row } from "./templates-streams-rig.ts";

export * from "./templates-streams-rig.ts";
export { IDS, PAGE_PEOPLE, TemplateRig, textOf, type PageAs, type PagePerson, type Run } from "./template-harness.ts";
export { PAGE } from "../templates/lib/streams/views.ts";
export type Args = Record<string, unknown>;
export type Answer = Record<string, any>;
export const RETRO = "UCabcdefghijkl1234567890";
export const OTHER_ALERTS = "200000000000000043", OTHER_MEMBERS = "200000000000000044";
export const OTHER_PING = "400000000000000003";
const OTHER_OWN_ROLE = "400000000000000005";
export const DATA: Array<[string, Args]> = [["overview", {}], ["channels", { scope: "server" }],
  ["channels", { scope: "members" }], ["history", {}], ["preview", { part: "alerts" }]];

/** The text channels these tests post in, by name: the replay seed's names for the mock's channel pickers and pills. */
export const TEXT_CHANNELS: Readonly<Record<string, string>> = { [IDS.general]: "general", [ALERTS]: "stream-alerts", [MEMBERS]: "member-streams" };
export const MANAGED = "400000000000000004";
function role(id: string, name: string, mentionable = true): GuildRole {
  return { id, name, mentionable, managed: id === MANAGED, permissions: [], color: 0, hoist: false, position: 1 };
}
function channels(guild: string, names: Readonly<Record<string, string>>): ChannelInfo[] {
  return Object.entries(names).map(([id, name], position) => ({ id, guild, name, position, type: "text",
    topic: null, category: null, overwrites: [], nsfw: false, slowmode: 0 }));
}
interface Server { channels: ChannelInfo[]; roles: GuildRole[] }
interface Hosts { servers: Map<string, Server>; handles: Map<string, { id: string; title: string }> }
const hosts = new WeakMap<TemplateRig, Hosts>();

/** TemplateRig makes a fresh host per event and exposes no server-list or fetch fixture. Supply those replies
 * on this rig's connection only. The harness still records the calls and enforces its caps and refusals. */
export function streamsHosts(rig: TemplateRig): Hosts {
  const existing = hosts.get(rig);
  if (existing) return existing;
  const fixture: Hosts = { handles: new Map(), servers: new Map([
    [IDS.guildA, { channels: channels(IDS.guildA, TEXT_CHANNELS), roles: [role(PING, "Moderator"), role(QUIET, "Member", false), role(MANAGED, "Integration")] }],
    [IDS.guildB, { channels: channels(IDS.guildB, { [OTHER_ALERTS]: "other-alerts", [OTHER_MEMBERS]: "other-members" }),
      roles: [role(OTHER_PING, "Other pings"), role(OTHER_OWN_ROLE, "Other crew", false)] }],
  ]) };
  const local = fixture.servers.get(IDS.guildA)!;
  local.channels.push({ ...local.channels[0]!, id: IDS.lounge, name: "Lounge", type: "voice" });
  hosts.set(rig, fixture);
  const realPool = rig.pool, close = rig.close;
  const localPool = Object.create(realPool) as typeof realPool;
  localPool.open = () => {
    const guest = realPool.open(), replies = new Map<string, unknown>();
    const { listen, send } = guest;
    guest.listen = (receive, closed) => listen(message => {
      const request = message as WireMessage;
      if (request.type === "request" && request.method === "tool") {
        const { name, args } = request.params, server = fixture.servers.get(args.guild);
        if (server && name === "discord_list_channels") replies.set(request.id, server.channels);
        if (server && name === "discord_list_roles") replies.set(request.id, server.roles);
        if (server && name === "discord_get_role") replies.set(request.id, server.roles.find(role => role.id === args.role) ?? null);
        if (name === "fetch") {
          const url = new URL(args.url);
          if (url.origin === "https://www.googleapis.com" && url.pathname === "/youtube/v3/channels" && url.searchParams.has("forHandle")) {
            const found = fixture.handles.get(url.searchParams.get("forHandle")!);
            replies.set(request.id, { status: 200, headers: {}, body: JSON.stringify({ items: found ? [{ id: found.id, snippet: { title: found.title } }] : [] }) });
          }
        }
      }
      receive(message);
    }, closed);
    guest.send = message => {
      if (message.type === "response" && replies.has(message.id)) {
        if (message.error === undefined) message = { ...message, result: JSON.stringify(replies.get(message.id)) };
        replies.delete(message.id);
      }
      send(message);
    };
    return guest;
  };
  Object.assign(rig, { pool: localPool });
  rig.close = () => { Object.assign(rig, { pool: realPool, close }); hosts.delete(rig); close.call(rig); };
  return fixture;
}

export async function pageBot(storage: "server" | "bot" = "server", othersGuild?: string) {
  const { files, modules } = await assembleTemplate(["streams"]);
  files["bot.ts"] = botTs(modules, true, storage);
  // This runtime doesn't supply othersServer yet. Give the real card and page handlers the flag in this guild only.
  if (othersGuild) files["bot.ts"] += `
const inGuild = (ctx: import("camel-bots").Ctx, guild: string | null) =>
  guild === ${JSON.stringify(othersGuild)} ? { ...ctx, othersServer: true } : ctx;
const interaction = bot.handlers.interaction!;
bot.handlers.interaction = (event, ctx) => interaction(event, inGuild(ctx, event.guild));
const add = ui.methods.streams_add!;
const runAdd = add.run;
add.run = (args, ctx, call) => runAdd(args, inGuild(ctx, call.guild.id), call);
`;
  const rig = await TemplateRig.start(files, pool), twitch = new FakeTwitch(), feeds = new FakeFeeds();
  streamsHosts(rig);
  rig.twitchApi = twitch;
  rig.feedsApi = feeds;
  ok(await rig.command("help"));
  return { rig, twitch, feeds };
}

export function seedYouTubeRows(rig: TemplateRig, count: number, guild: string = IDS.guildA) {
  for (let i = 0; i < count; i++) addRow(rig, { platform: "youtube", key: `UC${String(i).padStart(22, "a")}` }, guild);
}

// 50 non-blocked Twitch rows, with room on both lists. A gone member still has a row but no active member link.
export function seedTwitchShare(rig: TemplateRig) {
  for (let i = 0; i < 24; i++) addRow(rig, { platform: "twitch", key: `staff_${i}` });
  for (let i = 0; i < 26; i++) addRow(rig, { platform: "twitch", key: `member_${i}`, source: "member",
    member_id: String(300000000000000100n + BigInt(i)), state: i < 24 ? "on" : "gone" });
}

export async function read(rig: TemplateRig, name: string, args: Args = {}, who: PagePerson = "owner", as: PageAs = {}): Promise<Answer> {
  const run = await rig.pageAs(who, "data", `streams_${name}`, args, as);
  ok(run);
  // Its shape only: an answer's size is camel's 64,000 characters (the scale test's), not the 32 KiB an input may be.
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[`streams_${name}`]!.output!, run.outcome.result, 1_000_000), null, `${name}: its answer fits its output`);
  return run.outcome.result as Answer;
}

export async function call(rig: TemplateRig, name: string, args: Args, who: PagePerson = "owner", as: PageAs = {}): Promise<{ done: string }> {
  const run = await rig.pageAs(who, "method", `streams_${name}`, args, as);
  ok(run);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.methods[`streams_${name}`]!.output!, run.outcome.result), null, name);
  return run.outcome.result as { done: string };
}

export async function refused(rig: TemplateRig, name: string, args: Args, who: PagePerson = "owner", as: PageAs = {}): Promise<string> {
  const run = await rig.pageAs(who, "method", `streams_${name}`, args, as);
  assert.equal(run.outcome.ok, false, `${name} went through`);
  assert.equal(run.outcome.reason, "refused", run.outcome.error);
  assert.ok(run.outcome.error);
  return run.outcome.error;
}

export function putKv(rig: TemplateRig, key: string, value: unknown) {
  rig.execIn(null, "create table if not exists kv (key text primary key not null, value text not null)");
  rig.execIn(null, "insert into kv (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", key, JSON.stringify(value));
}

// Use history.ts's writer to obtain its keys and bounded values; the test never copies its key format.
export async function logRows(guild: string, entries: LogEntry[]): Promise<Array<{ key: string; value: string }>> {
  const saved: Array<{ key: string; value: string }> = [];
  const ctx = { shared: { kv: { set: async (key: string, value: unknown) => { saved.push({ key, value: JSON.stringify(value) }); } } } };
  for (const entry of entries) await logEvent(ctx as unknown as Parameters<typeof logEvent>[0], guild, entry);
  return saved;
}

export async function logEntry(rig: TemplateRig, guild: string, entry: LogEntry): Promise<string> {
  const [saved] = await logRows(guild, [entry]);
  rig.execIn(null, "create table if not exists kv (key text primary key not null, value text not null)");
  rig.execIn(null, "insert into kv (key, value) values (?, ?)", saved!.key, saved!.value);
  return saved!.key.slice(logPrefix(guild).length);
}

export const logs = (rig: TemplateRig, guild: string = IDS.guildA): Array<LogEntry & { id: string }> =>
  rig.queryIn<{ key: string; value: string }>(null, "select key, value from kv where key like ? order by key", `${logPrefix(guild)}%`)
    .map(row => ({ ...JSON.parse(row.value) as LogEntry, id: row.key.slice(logPrefix(guild).length) }));

/** Kim's own ping role is `ownRole` (QUIET by default). */
interface SeedOptions { now?: number; guild?: string; channel?: string; memberChannel?: string; pingRole?: string; ownRole?: string; namePrefix?: string }

/** Twenty-five own channels, twelve members' channels (one blocked), and forty events across ten days. */
export async function seedServer(rig: TemplateRig, guild: string = IDS.guildA, options: SeedOptions = {}) {
  streamsHosts(rig);
  guild = options.guild ?? guild;
  ok(await rig.command("help", {}, { guild }));
  const now = options.now ?? Date.now(), other = guild === IDS.guildB;
  const channel = options.channel ?? (other ? OTHER_ALERTS : ALERTS), memberChannel = options.memberChannel ?? (other ? OTHER_MEMBERS : MEMBERS);
  const pingRole = options.pingRole ?? (other ? OTHER_PING : PING), ownRole = options.ownRole ?? (other ? OTHER_OWN_ROLE : QUIET), prefix = options.namePrefix ?? "";
  const name = (text: string) => prefix + text;
  const alert = (n: number) => String(800000000000000000n + BigInt(guild.slice(-3)) * 1000n + BigInt(n));
  const settings = { channel, pingRole, memberAdds: true, memberChannel, memberTopic: "Minecraft on our server" };
  setStreams(rig, settings, guild);
  putKv(rig, `streams:join:${guild}`, pingRole);
  putKv(rig, `streams:yt:${UC}`, { feed: "uploads", shorts: false, fails: 3, since: now - 3 * DAY });
  putKv(rig, `streams:yt:${RETRO}`, { feed: "uploads", shorts: false, fails: 0 });
  const own: Row[] = [], members: Row[] = [];
  const add = (fields: Partial<Row> & Pick<Row, "platform" | "key">) => {
    const row = addRow(rig, { added_at: now - 12 * DAY, ...fields, name: name(fields.name ?? fields.key) }, guild);
    (row.source === "member" ? members : own).push(row);
    return row;
  };
  const sam = add({ platform: "twitch", key: "sam_plays", name: "Sam Plays", live: 1, stream_id: "sam-ranked",
    started_at: now - 2 * HOUR, title: "Ranked grind with viewers | !discord", game: "VALORANT", alert_id: alert(1), alert_channel: channel,
    alert_line: `<@&${pingRole}> **${name("Sam Plays")}** is live on Twitch!`, last_ping_at: now - 2 * HOUR });
  const kim = add({ platform: "twitch", key: "kimcooks", name: "Kim Cooks", started_at: now - DAY - 192 * 60_000, ended_at: now - DAY,
    title: "Sunday pasta from scratch", game: "Food & Drink", post_channel: memberChannel, ping_role: ownRole,
    message: "{ping} {name} is cooking! {title}", alert_id: alert(2), alert_channel: memberChannel,
    alert_line: `<@&${ownRole}> ${name("Kim Cooks")} is cooking! Sunday pasta from scratch` });
  const lee = add({ platform: "twitch", key: "lee_builds", name: "Lee Builds", state: "gone" });
  const nova = add({ platform: "twitch", key: "nova_speedruns", name: "Nova Speedruns", started_at: now - 3 * DAY - 2 * HOUR,
    ended_at: now - 3 * DAY, title: "A new route through the mountain", game: "Celeste" });
  const pixel = add({ platform: "youtube", key: UC, name: "Pixel Workshop" });
  const retro = add({ platform: "youtube", key: RETRO, name: "Retro Repair Shop", burst_at: now - 3 * HOUR, burst_n: 1 });
  const creators = [
    ["hazel_draws", "Hazel Draws"], ["ari_afterhours", "Ari After Hours"], ["bea_bookclub", "Bea's Book Club"],
    ["cedar_coop", "Cedar Co-op"], ["dani_drums", "Dani Drums"], ["elio_explores", "Elio Explores"],
    ["fern_farms", "Fern Farms"], ["gus_guitar", "Gus on Guitar"], ["hana_hikes", "Hana Hikes"],
    ["ivy_indiegames", "Ivy's Indie Games"], ["jo_journeys", "Jo Journeys"], ["kai_kart", "Kai Kart"],
    ["luna_lofi", "Luna Lo-fi"], ["milo_makes", "Milo Makes"], ["nori_nights", "Nori Nights"],
    ["ollie_orbits", "Ollie Orbits"], ["piper_puzzles", "Piper Puzzles"], ["rae_racing", "Rae Racing"], ["sage_stories", "Sage Stories"],
  ];
  for (const [i, [key, shown]] of creators.entries()) add({ platform: "twitch", key: key!, name: shown!, ...(i === 0 ? { state: "gone" } : {}) });
  const ari = own.find(row => row.key === "ari_afterhours")!;
  const cy = add({ platform: "twitch", key: "cy_mines", name: "Cy Mines", source: "member", member_id: IDS.cy,
    started_at: now - 5 * HOUR, ended_at: now - 4 * HOUR });
  const bo = add({ platform: "twitch", key: "bo_blocks", name: "Bo Blocks", source: "member", member_id: IDS.bo, skipped: "topic" });
  const blocked = add({ platform: "twitch", key: "dee_digs", name: "Dee Digs", source: "member", member_id: "300000000000000004", state: "blocked", added_at: now - DAY });
  for (const [i, shown] of ["Eli's Redstone", "Fay's Flower Farm", "Gus Builds", "Hana's Harbor", "Ivy's Island", "Jo's Jungle", "Kai's Castle", "Luna's Library", "Milo's Mines"].entries()) {
    add({ platform: "twitch", key: `member_${["eli", "fay", "gus", "hana", "ivy", "jo", "kai", "luna", "milo"][i]}`,
      name: shown, source: "member", member_id: String(300000000000000020n + BigInt(i)) });
  }
  const entry = (row: Row, kind: LogEntry["kind"], at: number, extra: Partial<LogEntry> = {}): LogEntry => ({
    at, kind, platform: row.platform, key: row.key, name: row.name, ...(row.source === "member" ? { member: true } : {}), ...extra,
  });
  const history: LogEntry[] = [
    entry(sam, "live", now - 2 * HOUR, { title: sam.title!, game: sam.game!, channel, alert: sam.alert_id! }),
    entry(retro, "video", now - 3 * HOUR, { title: "Saving a Game Boy with a broken screen", url: "https://www.youtube.com/watch?v=retrorepair", channel, alert: alert(3) }),
    entry(cy, "ended", now - 4 * HOUR, { ms: HOUR, title: "Building the community mine", game: "Minecraft" }),
    entry(cy, "live", now - 5 * HOUR, { title: "Building the community mine", game: "Minecraft", channel: memberChannel, alert: alert(4) }),
    entry(bo, "held", now - 6 * HOUR, { why: "topic", title: "Climbing the mountain", game: "Celeste" }),
    entry(kim, "ended", now - DAY, { ms: 192 * 60_000, title: kim.title!, game: kim.game! }),
    entry(kim, "live", kim.started_at!, { title: kim.title!, game: kim.game!, channel: memberChannel, alert: kim.alert_id! }),
    entry(lee, "gone", now - 2 * DAY), entry(nova, "failed", now - 3 * DAY + HOUR, { why: "no_permission", channel }),
    entry(ari, "failed", now - 3 * DAY, { why: "no_permission", channel }),
    entry(nova, "ended", now - 3 * DAY, { ms: 2 * HOUR, title: nova.title!, game: nova.game! }),
    entry(nova, "live", nova.started_at!, { title: nova.title!, game: nova.game!, channel, alert: alert(5) }),
    entry(retro, "video", now - 4 * DAY, { short: true, title: "One minute soldering tip", channel, alert: alert(6), url: "https://www.youtube.com/shorts/soldertip" }),
    entry(own[6]!, "gone", now - 8 * DAY), entry(lee, "back", now - 9 * DAY),
    entry(sam, "renamed", now - 10 * DAY, { from: "sam_afterwork" }),
  ];
  const longTitle = "A relaxed evening building the riverside station with the community, testing every redstone door, and finishing the roof before our weekend adventure begins";
  for (let i = 0; history.length < 40; i++) {
    const row = own[7 + i % 18]!, at = now - 4 * DAY - (i + 1) * 5 * HOUR;
    history.push(entry(row, i % 2 ? "live" : "ended", at, { title: i === 0 ? longTitle : "Evening games and catching up with chat",
      game: "Minecraft", ...(i % 2 ? { channel, alert: alert(10 + i) } : { ms: (60 + i * 3) * 60_000 }) }));
  }
  const saved = await logRows(guild, history);
  rig.execIn(null, "insert into kv (key, value) select json_extract(value, '$.key'), json_extract(value, '$.value') from json_each(?)", JSON.stringify(saved));
  return { guild, now, settings, own, members, history: logs(rig, guild), alert,
    ids: Object.fromEntries(Object.entries({ sam, kim, lee, nova, pixel, retro, cy, bo, blocked }).map(([name, row]) => [name, `${row.platform}:${row.key}`])) as Record<"sam" | "kim" | "lee" | "nova" | "pixel" | "retro" | "cy" | "bo" | "blocked", string> };
}
