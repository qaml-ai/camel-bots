import type { Db } from "../db.ts";
import { BIO_TEST, CONTROL_LINES, bioArm, type BioArm } from "../discord/bio-test.ts";
import { BIO_TEST_LINE, MADE_WITH_LINE } from "../shared/made-with.ts";
import { TEAM_SQL } from "./queries.ts";

/**
 * The About me line test's readout (src/discord/bio-test.ts; the ops `bio_test` tool, src/ops/mcp.ts): per arm and per
 * week of the test, the servers and what came from them, so the founder's stop rule can be read off it. After 7 days,
 * if the test servers are behind control, the test is switched off (BIO_TEST=off).
 *
 * - Weeks count from the test's start (bio_tests.started_at: the first node start with it on): week 1 is its first 7
 *   days, and so on, up to its stop (bio_tests.stopped_at) or now. Not UTC calendar weeks.
 * - Arms: `camel-create` and `control` are the servers where a bot has a look, split by bioArm (only there does the
 *   line differ). `outside` is the servers where none has one: they show camelBot's own About me, the same in both
 *   halves of the split, so they're outside the test (counted for scale). A server whose look shows no line at all, as
 *   Discord last took it (its bot goes without one: paid credits, src/discord/made-with-off.ts), is in no arm, nor are
 *   its runs (`shown` none) and sign-ups: the summary counts them (servers.no_line, no_line_runs).
 * - Servers and members are as they are now (Camel's app installed, joined before the week ended; members are
 *   Discord's approximate counts, read every 6 hours), and so is whether a server has a look, except for /camel create
 *   runs, which keep what their server's About me showed when run (camel_create_runs.shown). A run in a server Camel's
 *   app isn't in (from someone's own apps, a user install) is in no arm: no About me of ours shows there. It's counted
 *   in the summary (user_app_runs), as DMs are (dm_runs).
 * - Runs, accounts and web sign-ups are outside the team's (TEAM_SQL); accounts deleted since aren't counted
 *   (camel_create_runs.user_id is null then). Web sign-ups who share a server with an arm come from signup_servers
 *   (migrations/112_signup_context.sql: of their servers at sign-up, those one of our apps was in with a camel bot of
 *   someone outside the team). One who shares servers in two arms counts in both.
 * - `comparable`: a week whose new builders include web sign-ups from its start (signup_servers' first row at or before
 *   it). Without them, new builders are /camel create's accounts alone, which the test's line drives, so the figure
 *   favours the test: live_per_100_servers is null for such a week, in every arm.
 * - A bot live in a server: one of theirs with a published version and in a server (a binding now, or a `bot_bound`
 *   event, kept 14 days), from the later of the two. Within 7 days of their sign-up, so a week's count is final 14
 *   days after it starts.
 */

export type BioReadoutArm = BioArm | "outside";
const ARMS: readonly BioReadoutArm[] = ["camel-create", "control", "outside"];
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
/** The most weeks a readout lists (the latest ones). */
export const BIO_TEST_MAX_WEEKS = 12;

export interface BioTestRow {
  week: number;
  from: string;
  to: string;
  complete: boolean;
  comparable: boolean;
  arm: BioReadoutArm;
  servers: number;
  members: number;
  create_runs: number;
  create_people: number;
  create_accounts: number;
  web_signups: number;
  new_builders: number;
  live_7d: number;
  waiting_7d: number;
  live_per_100_servers: number | null;
}

interface Person { id: string; joined: Date }

export async function bioTestReadout(db: Db, team: string[], now = new Date()): Promise<{ summary: Record<string, unknown>; rows: BioTestRow[] }> {
  const { rows: [test] } = await db.query<{ started_at: Date; stopped_at: Date | null }>("select started_at, stopped_at from bio_tests where salt = $1", [BIO_TEST.salt]);
  const base = { salt: BIO_TEST.salt, one_in: BIO_TEST.oneIn, test_line: BIO_TEST_LINE, control_line: MADE_WITH_LINE };
  // Since when web sign-ups' servers are kept: a week from before has none of them.
  const { rows: [{ since: webSince }] } = await db.query<{ since: Date | null }>("select min(created_at) as since from signup_servers");

  // Camel's app's servers now: which have a look (the only ones the split changes), and which show the test's line.
  const { rows: servers } = await db.query<{ guild: string; members: number | null; joined_at: Date | null; look: boolean; test_line: boolean; no_line: boolean }>(`
    select g.guild, g.member_count as members, g.joined_at,
      exists (select 1 from discord_bindings b join discord_bots d using (bot) join bot_profiles p using (bot) where b.guild = g.guild and d.app is null) as look,
      coalesce(right(q.applied->>'bio', char_length($1::text)) = $1::text, false) as test_line,
      q.applied->>'bio' is not null and not exists (
        select 1 from unnest(array[$1::text] || $2::text[]) as l (line) where right(q.applied->>'bio', char_length(l.line)) = l.line) as no_line
    from discord_guilds g left join guild_bot_profiles q using (guild)
    where g.installed`, [BIO_TEST_LINE, CONTROL_LINES]);
  // A look without any line (paid for) is in no arm: undefined here, so neither its servers nor its sign-ups count.
  const armOf = new Map(servers.flatMap(server => server.look && server.no_line ? [] : [[server.guild, server.look ? bioArm(server.guild) : "outside" as BioReadoutArm] as const]));
  const armServers = Object.fromEntries(ARMS.map(arm => [arm, servers.filter(server => armOf.get(server.guild) === arm).length]));
  const showing = servers.filter(server => server.test_line).length;
  const known = {
    servers: { ...armServers, no_line: servers.filter(server => server.look && server.no_line).length }, showing_test_line: showing, web_signups_since: webSince ? new Date(webSince).toISOString() : null,
  };
  if (!test) return { summary: { ...base, state: "not started", started_at: null, stopped_at: null, ...known, dm_runs: 0, user_app_runs: 0, no_line_runs: 0 }, rows: [] };

  const start = new Date(test.started_at), end = test.stopped_at ? new Date(Math.min(new Date(test.stopped_at).getTime(), now.getTime())) : now;
  const begun = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / WEEK_MS));
  const weeks = Array.from({ length: begun }, (_, index) => index + 1).slice(-BIO_TEST_MAX_WEEKS).map(week => {
    const from = new Date(start.getTime() + (week - 1) * WEEK_MS);
    const full = new Date(from.getTime() + WEEK_MS);
    return { week, from, to: full < end ? full : end, complete: full <= end, comparable: !!webSince && new Date(webSince) <= from };
  });
  const first = weeks[0]!.from;

  // /camel create runs in the test's weeks; in DMs or a server Camel's app isn't in, they're in the summary only.
  const { rows: runs } = await db.query<{ user_id: string | null; guild: string | null; app_installed: boolean | null; shown: string | null; new_account: boolean; at: Date; joined: Date | null }>(`
    select r.user_id, r.guild, r.app_installed, r.shown, r.new_account, r.at, u.created_at as joined
    from camel_create_runs r left join users u on u.id = r.user_id
    where r.at >= $2 and r.at < $3 and (r.user_id is null or not ${TEAM_SQL("r.user_id")})`, [team, first, end]);
  // Web sign-ups in those weeks, with the servers of ours they were in (signup_servers).
  const { rows: web } = await db.query<{ user_id: string; guild_id: string; joined: Date }>(`
    select s.user_id, s.guild_id, u.created_at as joined
    from signup_servers s join users u on u.id = s.user_id
    where u.created_at >= $2 and u.created_at < $3 and coalesce(u.signup_ref, '') <> 'camel-create' and not ${TEAM_SQL("u.id")}`, [team, first, end]);

  const runArm = (run: { guild: string | null; app_installed: boolean | null; shown: string | null }): BioReadoutArm | null =>
    !run.guild || !run.app_installed || run.shown === "none" ? null : run.shown === null ? "outside" : bioArm(run.guild);
  const people = [...new Set([...runs.filter(run => run.new_account && run.user_id && runArm(run)).map(run => run.user_id!), ...web.map(row => row.user_id)])];
  const liveAt = await firstLiveInServer(db, people);
  const weekOf = (at: Date) => weeks.find(week => at >= week.from && at < week.to) ?? null;

  const rows: BioTestRow[] = [];
  for (const week of weeks) {
    for (const arm of ARMS) {
      const here = servers.filter(server => armOf.get(server.guild) === arm && (!server.joined_at || new Date(server.joined_at) < week.to));
      const armRuns = runs.filter(run => runArm(run) === arm && weekOf(new Date(run.at)) === week);
      const accounts = new Map<string, Person>();
      for (const run of armRuns) if (run.new_account && run.user_id && run.joined) accounts.set(run.user_id, { id: run.user_id, joined: new Date(run.joined) });
      const signups = new Map<string, Person>();
      for (const row of web) if (armOf.get(row.guild_id) === arm && weekOf(new Date(row.joined)) === week) signups.set(row.user_id, { id: row.user_id, joined: new Date(row.joined) });
      const builders = new Map([...accounts, ...signups]);
      // Live within their first 7 days; still waiting, those whose 7 days aren't over and have no bot live yet.
      const live = [...builders.values()].filter(person => (liveAt.get(person.id)?.getTime() ?? Infinity) <= person.joined.getTime() + WEEK_MS).length;
      const waiting = [...builders.values()].filter(person => !liveAt.has(person.id) && person.joined.getTime() + WEEK_MS > now.getTime()).length;
      rows.push({
        week: week.week, from: week.from.toISOString(), to: week.to.toISOString(), complete: week.complete, comparable: week.comparable, arm,
        servers: here.length, members: here.reduce((sum, server) => sum + (server.members ?? 0), 0),
        create_runs: armRuns.length, create_people: new Set(armRuns.flatMap(run => run.user_id ? [run.user_id] : [])).size,
        create_accounts: accounts.size, web_signups: signups.size,
        new_builders: builders.size, live_7d: live, waiting_7d: waiting,
        live_per_100_servers: week.comparable && here.length ? Math.round(live / here.length * 100 * 100) / 100 : null,
      });
    }
  }
  return {
    summary: {
      ...base, state: test.stopped_at ? "off" : "on", started_at: start.toISOString(), stopped_at: test.stopped_at ? new Date(test.stopped_at).toISOString() : null,
      ...known,
      dm_runs: runs.filter(run => !run.guild).length,
      user_app_runs: runs.filter(run => run.guild && !run.app_installed).length,
      no_line_runs: runs.filter(run => run.guild && run.app_installed && run.shown === "none").length,
    },
    rows,
  };
}

/**
 * When each of `people` first had a bot live in a server: a bot of theirs with a published version (its first) and in
 * a server (its first binding still there, or its first `bot_bound` event, kept 14 days), at the later of the two.
 */
async function firstLiveInServer(db: Db, people: string[]): Promise<Map<string, Date>> {
  if (!people.length) return new Map();
  const { rows } = await db.query<{ owner: string; live_at: Date }>(`
    select b.owner, min(greatest(v.first_at, w.bound_at)) as live_at
    from app_bots b
      cross join lateral (select min(created_at) as first_at from bot_versions where bot = b.bot) v
      cross join lateral (select least(
        (select min(created_at) from discord_bindings where bot = b.bot),
        (select min(at) from ops_events where kind = 'bot_bound' and subject = b.bot)) as bound_at) w
    where b.owner = any ($1::text[]) and v.first_at is not null and w.bound_at is not null
    group by b.owner`, [people]);
  return new Map(rows.map(row => [row.owner, new Date(row.live_at)]));
}
