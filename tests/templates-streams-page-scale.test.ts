// Large shared storage must not enlarge one server's answers: eighty subscriptions to Sam, full channel lists,
// a full history in two servers under the same keys, and worst-case quoted, escaped and emoji text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { hostname } from "node:os";
import { PAGE_LIMITS } from "../src/shared/pages/tree.ts";
import type { LogEntry } from "../templates/lib/streams/history.ts";
import {
  ALERTS, DAY, HOUR, IDS, logRows, logs, MEMBERS, ok, OTHER_ALERTS, OTHER_PING, PAGE, pageBot, PING, pool,
  putKv, read as answer, rows, setStreams, skip, sweep, TemplateRig, type Answer, type Args, type PagePerson,
} from "./templates-streams-page-rig.ts";

const options = { skip, timeout: 300_000 }, A = IDS.guildA, B = IDS.guildB, MOST = 50;
const opened: TemplateRig[] = [];
const reads: Array<{ handler: string; args: Args; guild: string; ms: number; wallMs: number | undefined; chars: number }> = [];
test.after(async () => { for (const rig of opened) rig.close(); await pool.close(); });
type BigRow = { guild_id: string; platform: "twitch" | "youtube"; key: string; name: string; source: "staff" | "member";
  member_id: string | null; state: string; skipped: string | null; live: number; title: string; game: string; started_at: number;
  alert_id: string; alert_channel: string; alert_line: string; url: string; message: string; added_at: number };
type Entry = LogEntry & { id: string };
const long = (prefix: string, max: number) => (prefix + ' "\\🐫'.repeat(max)).slice(0, max - 2) + "ok";
let preparing: ReturnType<typeof seed> | undefined;
const atScale = () => preparing ??= seed();
async function seed() {
  const { rig, twitch } = await pageBot(); opened.push(rig);
  ok(await rig.command("help", {}, { guild: B })); const now = Date.now();
  setStreams(rig, { channel: ALERTS, pingRole: PING, memberAdds: true, memberChannel: MEMBERS });
  setStreams(rig, { channel: OTHER_ALERTS, pingRole: OTHER_PING, liveMessage: "Bravo {name}", memberAdds: false }, B);
  const all: BigRow[] = [];
  const ownKeys = Array.from({ length: 25 }, (_, i) => i === 0 ? "sam_plays" : i < 20 ? `staff_${String(i).padStart(2, "0")}` : `UC${String(i).padStart(22, "0")}`);
  for (const guild of [A, B]) for (let i = 0; i < (guild === A ? 60 : 25); i++) {
    const member = i >= 25, blocked = i >= 50, key = member ? `member_${String(i - 25).padStart(2, "0")}` : ownKeys[i]!;
    const platform = key.startsWith("UC") ? "youtube" : "twitch", marker = guild === A ? "Alpha" : "Bravo";
    const name = long(`${marker} ${String(i).padStart(2, "0")}${i % 7 === 0 ? " %_" : ""}`, 100);
    const alert_channel = guild === A ? member ? MEMBERS : ALERTS : OTHER_ALERTS;
    all.push({ guild_id: guild, platform, key, name, source: member ? "member" : "staff", member_id: member ? String(300000000000001000n + BigInt(i)) : null,
      state: blocked ? "blocked" : i === 3 ? "gone" : "on", skipped: member && !blocked && i % 3 === 0 ? "topic" : null,
      live: !blocked && i !== 3 && platform === "twitch" ? 1 : 0, title: long(`${marker} title ${i % 4 === 0 ? "needle" : "ordinary"}`, 140),
      game: long(`${marker} game`, 60), started_at: now - (i + 1) * 60_000,
      alert_id: String((guild === A ? 810000000000000000n : 820000000000000000n) + BigInt(i)), alert_channel,
      alert_line: long(`${marker} alert`, 300), url: platform === "twitch" ? `https://www.twitch.tv/${key}` : `https://www.youtube.com/channel/${key}`,
      message: long(`${marker} {ping} {name}`, 300), added_at: now - 10 * DAY });
  }
  // Sam has eighty subscriptions total, but the other seventy-eight must never enter A's reads.
  for (let i = 2; i < 80; i++) all.push({ ...all[0]!, guild_id: String(BigInt(A) + BigInt(i)), name: `Elsewhere ${i}`, live: 0 });
  rig.execIn(null, `insert into streams_channels (guild_id, platform, key, ext_id, name, source, member_id, state, skipped, live,
    title, game, started_at, alert_id, alert_channel, alert_line, url, message, added_at, checked_at)
    select json_extract(value, '$.guild_id'), json_extract(value, '$.platform'), json_extract(value, '$.key'), 'tw-' || json_extract(value, '$.key'),
    json_extract(value, '$.name'), json_extract(value, '$.source'), json_extract(value, '$.member_id'), json_extract(value, '$.state'),
    json_extract(value, '$.skipped'), json_extract(value, '$.live'), json_extract(value, '$.title'), json_extract(value, '$.game'),
    json_extract(value, '$.started_at'), json_extract(value, '$.alert_id'), json_extract(value, '$.alert_channel'), json_extract(value, '$.alert_line'),
    json_extract(value, '$.url'), json_extract(value, '$.message'), json_extract(value, '$.added_at'), ? from json_each(?)`, now, JSON.stringify(all));
  for (const row of all.filter(row => row.platform === "youtube" && row.guild_id === A)) putKv(rig, `streams:yt:${row.key}`, { feed: "uploads", shorts: false, fails: row.key === ownKeys[20] ? 3 : 0, since: now - 3 * DAY });
  const kinds: LogEntry["kind"][] = ["live", "ended", "video", "held", "failed", "gone", "back", "renamed"];
  for (const guild of [A, B]) {
    const own = all.filter(row => row.guild_id === guild);
    const entries: LogEntry[] = Array.from({ length: guild === A ? 600 : 500 }, (_, i) => {
      const row = own[i % own.length]!, kind = kinds[i % kinds.length]!;
      return { at: now - (i + 1) * 60_000, kind, platform: row.platform, key: row.key, name: row.name, title: row.title, game: row.game,
        ms: HOUR + i * 60_000, why: kind === "held" ? "topic" : "no_permission", channel: row.alert_channel, alert: row.alert_id,
        short: i % 16 === 2, member: row.source === "member", from: `before_${i}`, url: row.url };
    });
    const history = await logRows(guild, entries);
    rig.execIn(null, "insert into kv (key, value) select json_extract(value, '$.key'), json_extract(value, '$.value') from json_each(?)", JSON.stringify(history));
  }
  const before = logs(rig), other = logs(rig, B);
  assert.equal(before.length, 600); assert.equal(other.length, 500);
  // Keep the sweep's Twitch reconciliation from changing the fixture; it may read these live channels.
  for (const row of all.filter(row => row.guild_id === A && row.platform === "twitch")) {
    twitch.know(row.key, { name: row.name }); if (row.live) twitch.goLive(row.key, { title: row.title, game: row.game, startedAt: row.started_at });
    if (row.state === "gone") twitch.hear(row.key, "not_found", "follow");
  }
  // A normal hourly shared sweep only runs pruning on the forced daily pass; disable unrelated stale-live checks.
  await sweep(rig);
  assert.deepEqual(logs(rig), before.slice(0, 500)); assert.deepEqual(logs(rig, B), other);
  return { rig, all, ownKeys, aLog: logs(rig), bLog: logs(rig, B) };
}

async function read(rig: TemplateRig, handler: string, args: Args = {}, who: PagePerson = "owner"): Promise<Answer> {
  const before = performance.now(), result = await answer(rig, handler, args, who), ms = performance.now() - before;
  const chars = JSON.stringify(result).length, run = rig.runs.at(-1)!;
  reads.push({ handler, args, guild: who === "otherServer" ? B : A, ms, chars, wallMs: run.outcome.wallMs });
  assert.ok(ms < 5_000, `${handler} ${JSON.stringify(args)}: ${Math.round(ms)} ms`);
  assert.ok(chars < 64_000 && chars <= PAGE_LIMITS.resultCharacters, `${handler}: ${chars} characters`);
  assert.doesNotMatch(JSON.stringify(result), who === "otherServer" ? /Alpha|Elsewhere/ : /Bravo|Elsewhere/);
  return result;
}
const id = (row: Pick<BigRow, "platform" | "key">) => `${row.platform}:${row.key}`;
// Expected lists are computed from fixture values, not the dashboard's output or its filtering helpers.
function channelIds(all: BigRow[], log: Entry[], guild: string, scope: string, show: string, q = "") {
  const query = q.trim().toLowerCase();
  return all.filter(row => row.guild_id === guild && (row.source === "member") === (scope === "members") && (scope === "members" || row.state !== "blocked")
    && (!query || `${row.name}\n${row.key}`.toLowerCase().includes(query))
    && (show === "all" || row.platform === show || (show === "held" && row.state === "on" && row.skipped)
      || (show === "blocked" && row.state === "blocked") || (show === "trouble" && trouble(row, log))))
    .sort((a, b) => rank(a, log) - rank(b, log) || a.name.localeCompare(b.name, "en", { sensitivity: "base" })).map(id);
}
const rank = (row: BigRow, log: Entry[]) => row.state === "blocked" ? 3
  : trouble(row, log) || (row.source === "member" && row.skipped) ? 0 : row.live && row.state === "on" ? 1 : 2;
function trouble(row: BigRow, log: Entry[]) {
  if (row.state === "blocked") return false;
  return row.state === "gone" || row.key === "UC0000000000000000000020"
    || log.find(entry => entry.platform === row.platform && entry.key === row.key && ["live", "video", "failed"].includes(entry.kind))?.kind === "failed";
}
const groups: Record<string, string[]> = { lives: ["live", "ended"], videos: ["video"], held: ["held"], problems: ["failed", "gone"] };
// A search finds what a row shows: a title only on a go-live, end, video, or topic hold.
const shownTitle = (entry: Entry) => (["live", "ended", "video"].includes(entry.kind) || (entry.kind === "held" && entry.why === "topic") ? entry.title ?? "" : "");
const historyIds = (log: Entry[], show: string, q = "") => log.filter(entry => (show === "all" || groups[show]!.includes(entry.kind))
  && `${entry.name}\n${entry.key}\n${shownTitle(entry)}`.toLowerCase().includes(q.trim().toLowerCase())).map(entry => entry.id);
async function pages(rig: TemplateRig, handler: string, args: Args, expected: string[], limit: number, who: PagePerson = "owner") {
  const found: Answer[] = [];
  for (let page = 1; page <= Math.ceil(expected.length / limit) + 1; page++) {
    const result = await read(rig, handler, { ...args, page, limit }, who);
    assert.equal(result.total, expected.length, `${handler} ${JSON.stringify(args)}`);
    assert.deepEqual(result.rows.map((row: Answer) => row.id), expected.slice((page - 1) * limit, page * limit));
    found.push(...result.rows);
  }
  assert.deepEqual(found.map(row => row.id), expected); return found;
}

test("the scale fixture has eighty Sam subscriptions, full staff and member lists, ten blocked members and two separate five-hundred-entry logs", options, async () => {
  const { rig, all } = await atScale();
  assert.equal(rig.queryIn(null, "select guild_id from streams_channels where key = 'sam_plays'").length, 80);
  assert.equal(rows(rig).filter(row => row.source === "staff").length, 25);
  assert.equal(rows(rig).filter(row => row.source === "member" && row.state === "on").length, 25);
  assert.equal(rows(rig).filter(row => row.state === "blocked").length, 10);
  assert.equal(rows(rig, B).length, 25); assert.equal(logs(rig).length, 500); assert.equal(logs(rig, B).length, 500);
  assert.deepEqual(rows(rig, B).map(row => row.key).sort(), rows(rig).filter(row => row.source === "staff").map(row => row.key).sort());
  assert.ok(all.filter(row => row.guild_id === A).every(row => row.name.length === 100 && row.title.length === 140 && row.game.length === 60));
  for (const marker of ['"', "\\", "🐫"]) assert.ok(all[0]!.name.includes(marker));
});

test("each channels list pages, filters and searches against independent totals at twenty-five and fifty rows", options, async () => {
  const { rig, all, aLog, bLog } = await atScale();
  for (const [guild, who, log] of [[A, "owner", aLog], [B, "otherServer", bLog]] as const) {
    for (const [scope, shows] of [["server", ["all", "twitch", "youtube", "trouble"]], ["members", ["all", "held", "blocked"]]] as const) {
      for (const show of shows) for (const limit of [25, MOST]) await pages(rig, "channels", { scope, show }, channelIds(all, log, guild, scope, show), limit, who);
      for (const q of ["ALPHA 0", "Bravo", "sam_plays", "%_", "\\", "🐫", "not here"]) {
        await pages(rig, "channels", { scope, q }, channelIds(all, log, guild, scope, "all", q), MOST, who);
      }
    }
  }
});

test("History pages all five hundred entries and every filter and search, counting each server's own keys only", options, async () => {
  const { rig, aLog, bLog } = await atScale();
  for (const [who, log] of [["owner", aLog], ["otherServer", bLog]] as const) {
    for (const show of ["all", "lives", "videos", "held", "problems"]) for (const limit of [25, MOST]) {
      await pages(rig, "history", { show }, historyIds(log, show), limit, who);
    }
    for (const q of ["ALPHA 0", "Bravo", "sam_plays", "needle", "%_", "\\", "🐫", "not here"]) {
      await pages(rig, "history", { q }, historyIds(log, "all", q), MOST, who);
      await pages(rig, "history", { show: "lives", q }, historyIds(log, "lives", q), MOST, who);
    }
  }
});

test("the overview and both previews stay bounded with maximum stored strings, and count all visible trouble and live rows", options, async () => {
  const { rig, all, aLog, bLog } = await atScale();
  for (const [guild, who, log] of [[A, "owner", aLog], [B, "otherServer", bLog]] as const) {
    const own = all.filter(row => row.guild_id === guild), overview = await read(rig, "overview", {}, who);
    const troubled = own.filter(row => trouble(row, log));
    assert.equal(overview.own, 25); assert.equal(overview.members, guild === A ? 25 : 0);
    assert.equal(overview.live, own.filter(row => row.live && row.state === "on").length);
    assert.equal(overview.held, own.filter(row => row.source === "member" && row.state === "on" && row.skipped).length);
    assert.equal(overview.own_trouble, troubled.filter(row => row.source === "staff").length);
    // Each channel with a problem, whether or not it shares a notice line; the lines group them.
    assert.equal(overview.trouble, troubled.length);
    const lines = new Set(troubled.map(row => row.state === "gone" || row.key === "UC0000000000000000000020"
      ? `row:${id(row)}` : `failed:${row.alert_channel}:no_permission`));
    assert.equal(overview.live_now.length, overview.live);
    // Six lines at most (no core problem here), then how many more are in Channels.
    if (lines.size > 6) assert.deepEqual(overview.notices.at(-1), { id: "more", line: PAGE.more(lines.size - 6) });
    else assert.deepEqual(new Set(overview.notices.map((notice: Answer) => notice.id)), lines);
    assert.ok(overview.notices.length <= 7);
    await read(rig, "preview", { part: "alerts" }, who);
    for (const row of own.filter(row => row.source === "staff")) await read(rig, "preview", { id: id(row) }, who);
  }
});

test("every read answers in under five seconds and the slowest of each handler and largest answer are printed", options, async () => {
  await atScale();
  const slowest = Object.fromEntries(["overview", "channels", "history", "preview"].map(handler => {
    const matching = reads.filter(read => read.handler === handler); assert.ok(matching.length);
    const slow = matching.reduce((a, b) => a.ms > b.ms ? a : b);
    return [handler, { ms: Math.round(slow.ms), wallMs: slow.wallMs, args: slow.args, guild: slow.guild === A ? "A" : "B", reads: matching.length,
      largestCharacters: Math.max(...matching.map(read => read.chars)) }];
  }));
  console.log({ streamsScale: { host: hostname(), slowest } });
  for (const read of reads) { assert.ok(read.ms < 5_000); assert.ok(read.chars < 64_000); }
});
