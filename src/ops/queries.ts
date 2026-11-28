import { STORAGE_TOTALS_SQL } from "./storage-totals.ts";
import { eventHourWindow, eventWindow } from "./event-sql.ts";
import type { Db } from "../db.ts";
import {
  readClickHouseBotUsage24h,
  readClickHouseDailyEventStats,
  readClickHouseErrorHandlers,
  readClickHouseEventKindDays,
  readClickHouseEventKindHours,
  readClickHouseRolling7d,
  withClickHouseFallback,
} from "../analytics/index.ts";
import type { BotManifest } from "../types.ts";
import { providerRefusal } from "../app/refusal.ts";
import { clip, MEMBER_RETENTION_DAYS } from "./events.ts";
import { CREATE_FLOW_STEPS } from "../shared/create-flow-steps.ts";
import { commandPath } from "../discord/commands.ts";
import { raisedText, safetyLimitsChanged, safetyLimitsFrom } from "../shared/safety-limits.ts";
import { listChanges, type BotChangeRow } from "../api/bot-changes.ts";
import { DASHBOARDS_ANNOUNCEMENT } from "../shared/announcements.ts";
import { isSnowflake } from "../discord/api.ts";
import { getVersionBlobStore, loadVersionBlob } from "../app/version-blobs.ts";

/**
 * What the operator API answers (src/ops/api.ts), read from Postgres. Every query names its columns: tokens, client
 * secrets, sessions, bots' files and people's messages are never read here. Errors are clipped, tokens redacted.
 */

/** "1h", "30m", "2d" as an interval in seconds (1 minute to 30 days). */
export function sinceSeconds(value: string | null, fallback: string): number {
  const match = /^(\d+)\s*([mhd])$/.exec((value ?? fallback).trim());
  if (!match) throw new Error(`since is a number and m, h or d (like 1h), not "${value}"`);
  const seconds = Number(match[1]) * { m: 60, h: 3600, d: 86400 }[match[2] as "m" | "h" | "d"];
  return Math.min(Math.max(seconds, 60), 30 * 86400);
}

/** An error's kind: its first line, numbers and ids folded, so the same failure groups together. */
export const ERROR_KIND_SQL = (column: string) =>
  `left(regexp_replace(regexp_replace(split_part(coalesce(${column}, ''), E'\\n', 1), '[0-9a-f]{8,}', 'X', 'gi'), '[0-9]+', 'N', 'g'), 100)`;

/**
 * What a bot event (bot_events `e`) was, for the usage figures: the one definition the operator API, the team's tools
 * and dashboard page, and the watcher's digest read. Each event is one of:
 *  - 'failed': its handler failed, whatever the event was. Failures are counted apart (failed_7d, the charts' red),
 *    never as use nor as chatter.
 *  - 'used': a command, or a button, menu or form (interaction): a person chose to use the bot. Any other event in
 *    which the bot did something people see in Discord (bot_events.acted: it replied, posted, reacted, moderated, or
 *    started an agent turn).
 *  - 'quiet': a message, reaction, member join or leave, or schedule (or a kind not named here) in which the bot did
 *    nothing people see but did work (bot_events.worked: saved rows in its database, called an outside service, used
 *    AI, set or cancelled a schedule): an XP counter, a logger. Use: every usage figure counts used and quiet together
 *    (`in ('used', 'quiet')`), and the tools say quiet apart (quiet_7d, the hours' and days' `quiet`). But people
 *    reached are the ones who saw the bot do something ('used' alone): an XP bot doesn't reach everyone who chats.
 *  - 'ai': an agent turn's end (agent) or a call of the bot's tools by its agent (tool): the bot's AI at work on what
 *    an event that counted already asked (the command, or the message that started the turn, acted), so one question
 *    counts once. Its own layer on the chart, in no usage figure.
 *  - 'heard': one of those the bot ran on and did nothing for, visible or not: how chatty its servers are, which no
 *    usage figure counts. One recorded before worked was (migrations/065) but after acted is heard unless it acted.
 *  - 'untracked': one of those from before acted was recorded (migrations/063): in no figure, and said apart
 *    (untracked_7d). They age out of the 7-day windows a week after the release that records it; nothing guesses what
 *    they did.
 */
export const USAGE_SQL = (e: string) => `(case when not ${e}.ok then 'failed'
  when ${e}.kind in ('agent', 'tool') then 'ai'
  when ${e}.kind in ('command', 'interaction') or ${e}.acted then 'used'
  when not ${e}.acted and ${e}.worked then 'quiet'
  when ${e}.acted is null then 'untracked' else 'heard' end)`;

/**
 * bot_days' rows (migrations/105_bot_days.sql) from the bot_events `where` picks (on `e`): each bot's UTC days with a used
 * or quiet event (USAGE_SQL: in use, as daily's bots_active counts it), with its owner from app_bots. A bot without an
 * app_bots row (scripts/release.ts's, made outside the app) has no owner: it has none. Rows of bot, owner and day.
 */
export const BOT_DAYS_SQL = (where: string) => `
  select e.bot, b.owner, (e.at at time zone 'utc')::date as day from bot_events e join app_bots b using (bot)
  where ${where} and ${USAGE_SQL("e")} in ('used', 'quiet') group by 1, 2, 3`;

const iso = (value: Date | null | undefined) => value ? value.toISOString() : null;

/**
 * Where user `u` (a users row's alias) came from, the one definition every sign-up count reads: their `signup_ref` (the
 * link's ?ref=, or since 2026-10-20 the MCP client whose sign-in page made the account: src/api/oauth.ts) if set; else,
 * when their earliest /mcp grant (mcp_grants, resource 'bots') came within an hour of the account, that client:
 * 'chatgpt' or 'codex' by its name (case-insensitive, as mcpSignupRef), 'mcp' for any other; else 'discord-dm' with no
 * Discord @handle (an account made by DMing camelBot has none until its first sign-in on the website, which records it;
 * since this release such an account has signup_ref 'discord-dm' from the start, Builder.discordUser), but only for an
 * account made after handles began to be recorded: migrations/072 (#176, merged 2026-10-13 20:53 UTC, deployed minutes
 * later; 22:00 UTC is safely after), never backfilled, so a website account from before has none either; else 'direct'. The grant fallback covers accounts from before signup_ref was set for them, with no backfill. Someone
 * who had an account and connected ChatGPT later keeps their own source. A revoked grant is deleted, so an older account
 * whose first grant was revoked reads as direct. mcp_grants is read by its owner index.
 */
export const SIGNUP_SOURCE_SQL = (u: string) => `coalesce(nullif(${u}.signup_ref, ''), (
    select case when lower(f.client_name) like '%chatgpt%' then 'chatgpt' when lower(f.client_name) like '%codex%' then 'codex' else 'mcp' end
    from (select g.client_name, g.created_at from mcp_grants g where g.owner = ${u}.id and g.resource = 'bots' order by g.created_at limit 1) f
    where f.created_at <= ${u}.created_at + interval '1 hour'),
  case when ${u}.username is null and ${u}.created_at >= '2026-10-13 22:00:00+00' then 'discord-dm' end, 'direct')`;

/**
 * Every user, last seen first, with their bots' last 24 hours (USAGE_SQL): used events (quiet ones included, and
 * counted apart too), failed and heard ones.
 */
export async function users(db: Db, limit = 100) {
  const mapRow = (row: Record<string, any>) => ({
    id: row.id as string, name: row.name as string, signedUpAt: iso(row.created_at), ref: row.signup_ref as string | null, source: row.source as string, lastSeenAt: iso(row.last_seen_at),
    bannedAt: iso(row.banned_at), builderMessages: row.builder_messages as number, bots: row.bots as number, live: row.live as number, drafts: (row.bots - row.live) as number,
    used24h: row.used_24h as number, quiet24h: row.quiet_24h as number, failed24h: row.failed_24h as number, heard24h: row.heard_24h as number,
    apps: row.apps as Array<{ id: string; name: string; status: string; gateway: string | null }>,
  });
  const selectBody = `
    -- Every message to camel-builder, for good (builder_daily; ops_events' builder_send is kept 14 days).
    sends as (select owner, sum(messages)::int as n from builder_daily group by owner)
    select u.id, u.name, u.created_at, u.signup_ref, ${SIGNUP_SOURCE_SQL("u")} as source, u.last_seen_at, u.banned_at,
      coalesce(s.n, 0) as builder_messages,
      (select count(*)::int from app_bots b where b.owner = u.id) as bots,
      (select count(*)::int from app_bots b join bot_releases r using (bot) where b.owner = u.id) as live,
      (select coalesce(sum(e.n), 0)::int from app_bots b join events e using (bot) where b.owner = u.id) as used_24h,
      (select coalesce(sum(e.quiet), 0)::int from app_bots b join events e using (bot) where b.owner = u.id) as quiet_24h,
      (select coalesce(sum(e.failed), 0)::int from app_bots b join events e using (bot) where b.owner = u.id) as failed_24h,
      (select coalesce(sum(e.heard), 0)::int from app_bots b join events e using (bot) where b.owner = u.id) as heard_24h,
      (select coalesce(json_agg(json_build_object('id', a.application_id, 'name', a.name, 'status', a.status, 'gateway', a.gateway_state) order by a.created_at), '[]')
        from discord_apps a where a.owner = u.id) as apps
    from users u left join sends s on s.owner = u.id
    order by coalesce(u.last_seen_at, u.created_at) desc
    limit $1`;

  return withClickHouseFallback(
    db,
    "ops_users",
    async ch => {
      const usageByBot = await readClickHouseBotUsage24h(ch);
      const bots: string[] = [];
      const usedCounts: number[] = [];
      const quietCounts: number[] = [];
      const failedCounts: number[] = [];
      const heardCounts: number[] = [];
      for (const [bot, stats] of usageByBot) {
        if (!stats.n && !stats.quiet && !stats.failed && !stats.heard) continue;
        bots.push(bot);
        usedCounts.push(stats.n);
        quietCounts.push(stats.quiet);
        failedCounts.push(stats.failed);
        heardCounts.push(stats.heard);
      }
      const { rows } = await db.query(`
        with events as (
          select bot, n, quiet, failed, heard
          from unnest($2::text[], $3::int[], $4::int[], $5::int[], $6::int[]) as t(bot, n, quiet, failed, heard)
        ),
        ${selectBody}`, [limit, bots, usedCounts, quietCounts, failedCounts, heardCounts]);
      return rows.map(mapRow);
    },
    async () => {
      const { rows } = await db.query(`
        with events as (
          select e.bot, count(*) filter (where u.usage in ('used', 'quiet'))::int as n, count(*) filter (where u.usage = 'quiet')::int as quiet,
            count(*) filter (where u.usage = 'failed')::int as failed, count(*) filter (where u.usage = 'heard')::int as heard
          from bot_events e cross join lateral (select ${USAGE_SQL("e")} as usage) u where e.at > now() - interval '24 hours' group by e.bot
        ),
        ${selectBody}`, [limit]);
      return rows.map(mapRow);
    },
  );
}

/** A manifest as names and settings only: no agent instructions, no schemas. */
export function manifestSummary(manifest: BotManifest | null) {
  if (!manifest) return null;
  return {
    commands: (manifest.commands ?? []).map(command => commandPath(command)),
    schedules: (manifest.schedules ?? []).map(schedule => `${schedule.name} (${schedule.every})`),
    agents: Object.keys(manifest.agents ?? {}),
    tools: (manifest.tools ?? []).map(tool => tool.name),
  };
}

/** Bots whose id is `query`, or whose name is (case-insensitive, with or without @). */
export async function findBots(db: Db, query: string): Promise<string[]> {
  const name = query.replace(/^@/, "");
  const { rows } = await db.query("select bot from discord_bots where bot = $1 or lower(name) = lower($2) order by updated_at desc limit 10", [query, name]);
  return rows.map(row => row.bot as string);
}

export async function bot(db: Db, id: string) {
  const { rows: [row] } = await db.query(`
    select d.bot, d.name, d.app, d.manifest, b.owner, u.name as owner_name, u.banned_at as owner_banned_at, b.paused, b.banned_at, b.ban_reason, b.created_at, r.version as released, r.released_at,
      coalesce((select "on" from bot_public_links where bot = b.bot), false) as public_on,
      (select count(*)::int from bot_public_servers where bot = b.bot) as public_servers,
      (select count(*)::int from bot_public_reports where bot = b.bot) as public_reports,
      a.name as app_name, a.status as app_status, a.status_detail as app_status_detail, a.gateway_state, a.gateway_detail, a.gateway_since
    from discord_bots d left join app_bots b using (bot) left join users u on u.id = b.owner left join bot_releases r using (bot)
      left join discord_apps a on a.application_id = d.app
    where d.bot = $1`, [id]);
  if (!row) return null;
  const [bindings, events, counts, versions, appEvents] = await Promise.all([
    db.query(`select g.guild, coalesce(dg.name, g.guild) as guild_name, g.channels, g.all_channels,
        (select coalesce(json_agg(coalesce(c.name, ch)), '[]') from unnest(g.channels) ch left join bot_channels c on c.channel = ch) as channel_names
      from discord_bindings g left join discord_guilds dg using (guild) where g.bot = $1`, [id]),
    db.query("select id, version, kind, name, ok, reason, error, wall_ms, cpu_ms, node, at from bot_events where bot = $1 order by id desc limit 25", [id]),
    db.query(`select count(*) filter (where u.usage in ('used', 'quiet'))::int as used, count(*) filter (where u.usage = 'quiet')::int as quiet,
        count(*) filter (where u.usage = 'failed')::int as failed, count(*) filter (where u.usage = 'heard')::int as heard
      from bot_events e cross join lateral (select ${USAGE_SQL("e")} as usage) u where e.bot = $1 and e.at > now() - interval '24 hours'`, [id]),
    db.query("select version, created_at, source_hash is not null as from_draft from bot_versions where bot = $1 order by version desc limit 5", [id]),
    row.app ? db.query("select detail, at from ops_events where kind = 'app_gateway' and subject = $1 order by id desc limit 5", [row.app]) : Promise.resolve({ rows: [] }),
  ]);
  // Its latest changes and who made them (the rest: `changes`).
  const changes = await listChanges(db, { bot: id, limit: 10 });
  const { rows: [lastEvent] } = await db.query("select max(at) as at from bot_events where bot = $1", [id]);
  return {
    id: row.bot as string, name: row.name as string, owner: row.owner ? { id: row.owner as string, name: row.owner_name as string, bannedAt: iso(row.owner_banned_at) } : null,
    paused: Boolean(row.paused), bannedAt: iso(row.banned_at), banReason: row.ban_reason as string | null, createdAt: iso(row.created_at), released: row.released as number | null, releasedAt: iso(row.released_at),
    public: { on: row.public_on as boolean, servers: row.public_servers as number, reports: row.public_reports as number },
    servedBy: null, manifest: manifestSummary(row.manifest),
    app: row.app ? {
      id: row.app as string, name: row.app_name as string, status: row.app_status as string, statusDetail: row.app_status_detail as string | null,
      gateway: row.gateway_state as string | null, gatewayDetail: row.gateway_detail as string | null, gatewaySince: iso(row.gateway_since),
      recentGateway: appEvents.rows.map(event => ({ ...(event.detail as object), at: iso(event.at) })),
    } : null,
    bindings: bindings.rows.map(binding => ({ guild: binding.guild as string, guildName: binding.guild_name as string, channels: binding.channel_names as string[], ...(binding.all_channels ? { allChannels: true } : {}) })),
    last24h: { used: counts.rows[0].used as number, quiet: counts.rows[0].quiet as number, failed: counts.rows[0].failed as number, heard: counts.rows[0].heard as number },
    lastEventAt: iso(lastEvent?.at),
    events: events.rows.map(event => ({
      id: Number(event.id), version: event.version as number, kind: event.kind as string, name: event.name as string | null, ok: event.ok as boolean,
      reason: event.reason as string | null, error: event.error ? clip(event.error, 200) : null, wallMs: event.wall_ms as number, node: event.node as string, at: iso(event.at),
    })),
    versions: versions.rows.map(version => ({ version: version.version as number, createdAt: iso(version.created_at), fromDraft: version.from_draft as boolean })),
    changes,
  };
}

/**
 * Who changed what (src/api/bot-changes.ts), newest first: one bot's (`bot`, its id or name), one person's across bots
 * (`by`, their id or name; a Discord id that is nobody's account is read as it is), or both. `before`: older than that
 * change's id, to page. A name that is no one's, or several bots' or people's, is the error.
 */
export async function changes(db: Db, filter: { bot?: string | undefined; by?: string | undefined; limit?: number | undefined; before?: number | undefined }):
  Promise<{ changes: BotChangeRow[] } | { error: string; status: 400 | 404 | 409; matches?: unknown[] }> {
  let bot: string | undefined;
  if (filter.bot) {
    const ids = await findBots(db, filter.bot);
    if (!ids.length) return { error: `no bot ${filter.bot}`, status: 404 };
    if (ids.length > 1) return { error: `${ids.length} bots are named ${filter.bot}: ask by id`, status: 409, matches: ids };
    bot = ids[0];
  }
  let person: string | undefined;
  if (filter.by) {
    const found = await findUsers(db, filter.by);
    if (found.length > 1) return { error: `${found.length} users are named ${filter.by}: ask by id`, status: 409, matches: found };
    if (!found.length && !/^\d{15,21}$/.test(filter.by)) return { error: `no user ${filter.by}`, status: 404 };
    person = found[0]?.id ?? filter.by;
  }
  if (!bot && !person) return { error: "which bot (its id or name), or by whom", status: 400 };
  return { changes: await listChanges(db, { bot, person, limit: filter.limit, before: filter.before }) };
}

/**
 * `text`: how error text is cut and redacted (`clip`; the team's tools pass `scrub`, which removes emails and keys too).
 * `bots`: only these bots' failed events (the other sources as they are).
 */
export async function errors(db: Db, seconds: number, text: (value: unknown, chars: number) => string = clip, bots?: string[]) {
  const since = [seconds];
  const [handlers, tools, turns, http, gateway, apps, dropped] = await Promise.all([
    withClickHouseFallback(
      db,
      "ops_errors_handlers",
      ch => readClickHouseErrorHandlers(ch, db, { seconds, ...(bots ? { bots } : {}), text }),
      async () => {
        const { rows } = await db.query(`
          select e.bot, d.name, e.kind, coalesce(e.reason, 'error') as reason, ${ERROR_KIND_SQL("e.error")} as error_kind,
            count(*)::int as n, max(e.at) as last_at, (array_agg(e.error order by e.id desc))[1] as example
          from bot_events e left join discord_bots d using (bot)
          where not e.ok and e.at > now() - make_interval(secs => $1) and ($2::text[] is null or e.bot = any($2))
          group by 1, 2, 3, 4, 5 order by n desc limit 30`, [seconds, bots ?? null]);
        return rows.map(row => ({ bot: row.bot as string, name: row.name as string | null, kind: row.kind as string, reason: row.reason as string, errorKind: row.error_kind as string, count: row.n as number, lastAt: iso(row.last_at), example: row.example ? text(row.example, 200) : null }));
      },
    ),
    db.query(`
      select subject as tool, ${ERROR_KIND_SQL("detail->>'error'")} as error_kind, count(*)::int as n, count(distinct detail->>'owner')::int as users,
        max(at) as last_at, (array_agg(detail->>'error' order by id desc))[1] as example
      from ops_events where kind = 'builder_tool_error' and at > now() - make_interval(secs => $1)
      group by 1, 2 order by n desc limit 20`, since),
    db.query(`
      select subject as owner, detail->>'error' as error, (detail->>'refusal')::boolean as refusal, at from ops_events
      where kind = 'builder_turn_error' and at > now() - make_interval(secs => $1) order by id desc limit 20`, since),
    db.query(`
      select detail->>'method' as method, detail->>'route' as route, (detail->>'status')::int as status, count(*)::int as n, max(at) as last_at
      from ops_events where kind = 'http_5xx' and at > now() - make_interval(secs => $1)
      group by 1, 2, 3 order by n desc limit 20`, since),
    db.query(`
      select kind, node, detail->>'shard' as shard, detail->>'code' as code, count(*)::int as n, max(at) as last_at
      from ops_events where kind in ('gateway_closed', 'gateway_stalled', 'gateway_fatal') and at > now() - make_interval(secs => $1)
      group by 1, 2, 3, 4 order by n desc limit 20`, since),
    db.query(`
      select e.subject as app, a.name, e.detail->>'state' as state, count(*)::int as n, max(e.at) as last_at, (array_agg(e.detail->>'detail' order by e.id desc))[1] as detail
      from ops_events e left join discord_apps a on a.application_id = e.subject
      where e.kind = 'app_gateway' and e.detail->>'state' <> 'connected' and e.at > now() - make_interval(secs => $1)
      group by 1, 2, 3 order by n desc limit 20`, since),
    db.query(`
      select dropped, count(*)::int as n, max(done_at) as last_at from event_inbox
      where dropped is not null and done_at > now() - make_interval(secs => $1) group by 1 order by n desc`, since),
  ]);
  return {
    handlers,
    builderTools: tools.rows.map(row => ({ tool: row.tool as string, errorKind: row.error_kind as string, count: row.n as number, users: row.users as number, lastAt: iso(row.last_at), example: row.example ? text(row.example, 200) : null })),
    // refused: the model provider's safety filter blocked it (src/app/refusal.ts), not a failure of ours.
    builderTurns: turns.rows.map(row => ({ owner: row.owner as string, error: row.error ? text(row.error, 200) : null, refused: row.refusal === true || providerRefusal(row.error), at: iso(row.at) })),
    http5xx: http.rows.map(row => ({ method: row.method as string, route: row.route as string, status: row.status as number, count: row.n as number, lastAt: iso(row.last_at) })),
    gateway: gateway.rows.map(row => ({ kind: row.kind as string, node: row.node as string, shard: row.shard as string | null, code: row.code as string | null, count: row.n as number, lastAt: iso(row.last_at) })),
    appGateways: apps.rows.map(row => ({ app: row.app as string, name: row.name as string | null, state: row.state as string, count: row.n as number, lastAt: iso(row.last_at), detail: row.detail ? text(row.detail, 300) : null })),
    inboxDropped: dropped.rows.map(row => ({ reason: row.dropped as string, count: row.n as number, lastAt: iso(row.last_at) })),
  };
}

export async function apps(db: Db) {
  const { rows } = await db.query(`
    select a.application_id, a.name, a.owner, u.name as owner_name, d.bot, d.name as bot_name, a.status, a.status_detail,
      a.gateway_state, a.gateway_detail, a.gateway_since, a.created_at,
      (select json_build_object('state', e.detail->>'state', 'detail', e.detail->>'detail', 'at', e.at) from ops_events e
        where e.kind = 'app_gateway' and e.subject = a.application_id order by e.id desc limit 1) as last_event
    from discord_apps a left join users u on u.id = a.owner left join discord_bots d on d.app = a.application_id
    order by a.status <> 'ready' desc, a.gateway_state is distinct from 'connected' desc, a.created_at desc`);
  return rows.map(row => ({
    id: row.application_id as string, name: row.name as string, owner: { id: row.owner as string, name: row.owner_name as string | null },
    bot: row.bot ? { id: row.bot as string, name: row.bot_name as string } : null,
    status: row.status as string, statusDetail: row.status_detail as string | null,
    gateway: row.gateway_state as string | null, gatewayDetail: row.gateway_detail as string | null, gatewaySince: iso(row.gateway_since),
    lastEvent: row.last_event as { state: string; detail: string | null; at: string } | null,
  }));
}

/**
 * Whether the base templates are used and earn their keep (docs/operations/templates.md): the bots that hold copies
 * (bot_template_files), by the day they were first copied and by version; the same bots' and everyone else's outcome --
 * servers they are installed in, the people in those servers, events and failures in 7 days -- so the two can be compared;
 * and what owners asked to change (template_updates). Read-only, counts only: no bot's code, no message.
 */
export async function templates(db: Db) {
  const [adoption, versions, cohorts, updates, listed] = await Promise.all([
    db.query(`with first as (select bot, min(copied_at) as copied_at, max(version)::int as version from bot_template_files group by bot)
      select to_char(copied_at at time zone 'utc', 'YYYY-MM-DD') as day, count(*)::int as bots, min(version) as from_version, max(version) as to_version
      from first group by 1 order by 1`),
    db.query(`select version, count(distinct bot)::int as bots, count(*)::int as files from bot_template_files group by version order by version`),
    // One row a cohort: bots holding copies, and every other app. Installed guilds and their members say whether anyone
    // but the owner is there; a failed event is a run that threw.
    db.query(`with tpl as (select bot, min(copied_at) as copied_at, max(version)::int as version from bot_template_files group by bot),
        apps as (select a.application_id as app, a.owner, a.status, a.gateway_state, d.bot, t.version, t.copied_at
          from discord_apps a join discord_bots d on d.app = a.application_id left join tpl t on t.bot = d.bot),
        g as (select app, count(*) filter (where installed)::int as guilds,
                 coalesce(sum(member_count) filter (where installed), 0)::int as members from app_guilds group by app),
        e as (select bot, count(*)::int as events, count(*) filter (where not ok)::int as failed
                from bot_events where at > now() - interval '7 days' group by bot)
      select (a.version is not null) as templated, count(*)::int as bots,
        count(*) filter (where a.gateway_state = 'connected')::int as running,
        count(*) filter (where coalesce(g.guilds, 0) > 0)::int as installed,
        coalesce(sum(g.guilds), 0)::int as guilds, coalesce(sum(g.members), 0)::int as members,
        coalesce(sum(e.events), 0)::int as events, coalesce(sum(e.failed), 0)::int as failed
      from apps a left join g on g.app = a.app left join e on e.bot = a.bot group by 1 order by 1`),
    db.query(`select mode, status, count(*)::int as n from template_updates group by 1, 2 order by 1, 2`),
    // The bots holding copies, newest first: enough to read one bot's numbers, not a dump of everyone's.
    db.query(`with tpl as (select bot, min(copied_at) as copied_at, max(version)::int as version, count(*)::int as files from bot_template_files group by bot),
        g as (select app, count(*) filter (where installed)::int as guilds,
                 coalesce(sum(member_count) filter (where installed), 0)::int as members from app_guilds group by app),
        e as (select bot, count(*)::int as events, count(*) filter (where not ok)::int as failed
                from bot_events where at > now() - interval '7 days' group by bot)
      select t.bot, a.owner, t.version, t.files,
        to_char(t.copied_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS') as copied_at,
        d.name as name, a.status, a.gateway_state,
        coalesce(g.guilds, 0)::int as guilds, coalesce(g.members, 0)::int as members,
        coalesce(e.events, 0)::int as events, coalesce(e.failed, 0)::int as failed
      from tpl t join discord_bots d on d.bot = t.bot left join discord_apps a on a.application_id = d.app
        left join g on g.app = d.app left join e on e.bot = t.bot
      order by t.copied_at desc limit 200`),
  ]);
  const cohort = (templated: boolean) => {
    const row = cohorts.rows.find(entry => entry.templated === templated);
    return row ? {
      bots: row.bots as number, running: row.running as number, installed: row.installed as number,
      guilds: row.guilds as number, members: row.members as number, events: row.events as number, failed: row.failed as number,
    } : { bots: 0, running: 0, installed: 0, guilds: 0, members: 0, events: 0, failed: 0 };
  };
  return {
    adoption: adoption.rows.map(row => ({ day: row.day as string, bots: row.bots as number, fromVersion: row.from_version as number, toVersion: row.to_version as number })),
    versions: versions.rows.map(row => ({ version: row.version as number, bots: row.bots as number, files: row.files as number })),
    template: cohort(true),
    others: cohort(false),
    updates: updates.rows.map(row => ({ mode: row.mode as string, status: row.status as string, n: row.n as number })),
    bots: listed.rows.map(row => ({
      bot: row.bot as string, name: row.name as string | null, owner: row.owner as string | null,
      version: row.version as number, files: row.files as number, copiedAt: row.copied_at as string,
      status: row.status as string | null, gateway: row.gateway_state as string | null,
      guilds: row.guilds as number, members: row.members as number, events: row.events as number, failed: row.failed as number,
    })),
  };
}

/**
 * The furthest create-flow step (src/shared/create-flow-steps.ts) user `u.id` reached, from ops_events' create_flow_step
 * (14 days): null when none is recorded. `steps` is the parameter (`$3`, say) holding CREATE_FLOW_STEPS, which orders them.
 */
export const flowStepSql = (steps: string) => `(select e.detail->>'step' from ops_events e where e.kind = 'create_flow_step' and e.subject = u.id
          and array_position(${steps}::text[], e.detail->>'step') is not null
        order by array_position(${steps}::text[], e.detail->>'step') desc limit 1)`;

export async function signups(db: Db, seconds: number) {
  const [ideas, people] = await Promise.all([
    db.query(`
      select coalesce(ref, '(none)') as ref, count(*)::int as ideas, count(made_at)::int as made
      from bot_ideas where created_at > now() - make_interval(secs => $1) group by 1 order by ideas desc`, [seconds]),
    db.query(`
      select u.id, u.name, u.created_at, u.signup_ref, ${SIGNUP_SOURCE_SQL("u")} as source,
        -- The first message's day from builder_daily (kept for good), and its time while ops_events still has it (14 days).
        (select to_char(min(d.day), 'YYYY-MM-DD') from builder_daily d where d.owner = u.id) as first_builder_day,
        (select min(at) from ops_events e where e.kind = 'builder_send' and e.subject = u.id) as first_builder,
        exists (select 1 from builder_agents a where a.owner = u.id) as has_builder,
        (select min(v.created_at) from bot_versions v join app_bots b using (bot) where b.owner = u.id) as first_publish,
        (select min(e.at) from ops_events e where e.kind = 'bot_bound' and e.detail->>'owner' = u.id) as first_install,
        exists (select 1 from discord_bindings g join app_bots b using (bot) where b.owner = u.id) as installed,
        ${flowStepSql("$2")} as flow_step
      from users u where u.created_at > now() - make_interval(secs => $1) order by u.created_at desc`, [seconds, [...CREATE_FLOW_STEPS]]),
  ]);
  const list = people.rows.map(row => {
    const sendDay = row.first_builder ? (row.first_builder as Date).toISOString().slice(0, 10) : null;
    const firstDay = [row.first_builder_day as string | null, sendDay].filter(day => day !== null).sort()[0] ?? null;
    return {
      id: row.id as string, name: row.name as string, signedUpAt: iso(row.created_at), ref: row.signup_ref as string | null, source: row.source as string,
      // Its time only while ops_events still holds the first message: an earlier day's is gone from it.
      firstBuilderDay: firstDay, firstBuilderAt: sendDay !== null && sendDay === firstDay ? iso(row.first_builder) : null,
      builder: Boolean(firstDay || row.has_builder),
      firstPublishAt: iso(row.first_publish), firstInstallAt: iso(row.first_install), installed: Boolean(row.installed || row.first_install),
      // The furthest create-flow step they reached before their first bot (null: none recorded, or past ops_events' 14 days).
      flowStep: row.flow_step as string | null,
    };
  });
  return {
    ideas: ideas.rows.map(row => ({ ref: row.ref as string, ideas: row.ideas as number, made: row.made as number })),
    funnel: {
      signups: list.length,
      builder: list.filter(user => user.builder).length,
      published: list.filter(user => user.firstPublishAt).length,
      installed: list.filter(user => user.installed).length,
    },
    users: list,
  };
}

export async function inbox(db: Db) {
  const { rows: [row] } = await db.query(`
    select count(*) filter (where done_at is null)::int as pending,
      count(*) filter (where done_at is null and created_at < now() - interval '2 minutes')::int as stale,
      count(*) filter (where done_at is null and attempts > 1)::int as retrying,
      coalesce(max(attempts) filter (where done_at is null), 0)::int as max_attempts,
      min(created_at) filter (where done_at is null) as oldest,
      count(*) filter (where done_at > now() - interval '1 hour' and dropped is null)::int as done_1h,
      count(*) filter (where dropped is not null and done_at > now() - interval '24 hours')::int as dropped_24h
    from event_inbox`);
  const { rows: oldest } = await db.query(`
    select key, attempts, node, due_at, created_at, jsonb_array_length(events) as events from event_inbox
    where done_at is null order by created_at limit 10`);
  return {
    pending: row.pending as number, stale: row.stale as number, retrying: row.retrying as number, maxAttempts: row.max_attempts as number,
    oldestAt: iso(row.oldest), done1h: row.done_1h as number, dropped24h: row.dropped_24h as number,
    oldest: oldest.map(entry => ({ key: entry.key as string, attempts: entry.attempts as number, node: entry.node as string | null, events: entry.events as number, dueAt: iso(entry.due_at), createdAt: iso(entry.created_at) })),
  };
}

export async function health(db: Db) {
  const [nodes, drains, deploys, gateway, sessions, findings] = await Promise.all([
    db.query(`
      select a.node, a.updated_at as registered_at, n.expires_at, n.expires_at > now() as live,
        0 as bots,
        (select json_build_object('sha', e.detail->>'sha', 'version', e.detail->>'version', 'gateway', e.detail->>'gateway', 'at', e.at)
          from ops_events e where e.kind = 'node_started' and e.node = a.node order by e.id desc limit 1) as started
      from app_nodes a left join nodes n using (node)
      where n.expires_at > now() - interval '1 hour' or a.updated_at > now() - interval '1 hour'
      order by live desc, a.updated_at desc`),
    db.query("select node, detail, at from ops_events where kind = 'drain' order by id desc limit 10"),
    db.query(`
      select detail->>'sha' as sha, min(at) as first_at, count(distinct node)::int as nodes from ops_events
      where kind = 'node_started' and at > now() - interval '14 days' group by 1 order by first_at desc limit 5`),
    db.query(`
      select kind, count(*)::int as n, max(at) as last_at from ops_events
      where kind in ('gateway_closed', 'gateway_stalled', 'gateway_fatal') and at > now() - interval '24 hours' group by 1`),
    db.query("select key, shard, total, saved_at from discord_gateway_sessions order by saved_at desc limit 10"),
    db.query("select count(*)::int as open from ops_findings where resolved_at is null and state = 'open'"),
  ]);
  const { rows: state } = await db.query("select key, value from ops_state where key in ('camelrun_spend', 'guild_count')");
  const reached = await reachableUsers(db);
  const kept = (key: string) => { try { const row = state.find(entry => entry.key === key); return row ? JSON.parse(row.value) : null; } catch { return null; } };
  return {
    nodes: nodes.rows.map(row => ({ node: row.node as string, live: Boolean(row.live), heartbeatUntil: iso(row.expires_at), bots: row.bots as number, started: row.started as { sha: string | null; version: string | null; gateway: string | null; at: string } | null })),
    gateway24h: gateway.rows.map(row => ({ kind: row.kind as string, count: row.n as number, lastAt: iso(row.last_at) })),
    savedSessions: sessions.rows.map(row => ({ key: row.key as string, shard: row.shard as number, total: row.total as number, savedAt: iso(row.saved_at) })),
    drains: drains.rows.map(row => ({ node: row.node as string, ...(row.detail as object), at: iso(row.at) })),
    deploys: deploys.rows.map(row => ({ sha: row.sha as string | null, firstAt: iso(row.first_at), nodes: row.nodes as number })),
    openFindings: findings.rows[0].open as number,
    camelRunSpend: kept("camelrun_spend") as { month: string; spentUsd: number; capUsd: number; at: string } | null,
    guilds: kept("guild_count") as { count: number; userInstalls?: number | null; userAuthorizations?: number | null; verified?: boolean | null; at: string } | null,
    /** The users the shared app reaches in servers (an upper bound), against Discord's privileged-intent review line. */
    reach: { users: reached.users, guilds: reached.guilds, unknownGuilds: reached.unknown, review: PRIVILEGED_REVIEW_USERS },
  };
}

/** Discord reviews an app's privileged intents (Message Content, Server Members) once it can reach this many users (changelog 2026-06-10). */
export const PRIVILEGED_REVIEW_USERS = 10_000;

/** The users the shared app can reach: its servers' members from GUILD_CREATE, summed (a user in two counts twice). */
export async function reachableUsers(db: Db): Promise<{ users: number; guilds: number; unknown: number }> {
  const { rows: [row] } = await db.query(`
    select coalesce(sum(member_count), 0)::int as users, count(*)::int as guilds, count(*) filter (where member_count is null)::int as unknown
    from discord_guilds where installed`);
  return { users: row.users, guilds: row.guilds, unknown: row.unknown };
}

/** Actionable findings and recent resolutions; opt into waiting rows, or inspect all history under explicit keys. */
export async function findings(db: Db, days = 7, keys?: string[], includeWaiting = false) {
  const { rows } = await db.query(`
    select id, key, "check", severity, class, state, summary, detail, opened_at, last_seen_at, resolved_at, emailed_at, resolved_emailed_at, hits
    from ops_findings where case when $2::text[] is null then (resolved_at is null or resolved_at > now() - make_interval(days => $1)) and ($3 or state <> 'waiting_on_owner') else key = any($2) end
    order by resolved_at is null desc, opened_at desc limit 100`, [days, keys ?? null, includeWaiting]);
  return rows.map(row => ({
    id: Number(row.id), state: (row.resolved_at ? (row.state === "abandoned" ? "abandoned" : "resolved") : row.state) as "open" | "waiting_on_owner" | "resolved" | "abandoned", key: row.key as string, check: row.check as string, severity: row.severity as string, class: row.class as string, summary: row.summary as string,
    detail: row.detail as Record<string, unknown> | null, openedAt: iso(row.opened_at), lastSeenAt: iso(row.last_seen_at), resolvedAt: iso(row.resolved_at),
    emailed: Boolean(row.emailed_at), hits: row.hits as number | null,
  }));
}

/** A user by id or name (case-insensitive); several when the name is shared. */
export async function findUsers(db: Db, query: string) {
  const { rows } = await db.query("select id, name from users where id = $1 or lower(name) = lower($1) order by created_at desc limit 10", [query]);
  return rows as Array<{ id: string; name: string }>;
}

/**
 * What a ban or unban names (src/app/bans.ts): a bot by its id or name, or an account by its id or name. A Discord id
 * is taken as it is, never as a name, so one with no account yet can be banned. A name that is no one's, or several's,
 * is the error.
 */
export async function banTarget(db: Db, kind: "user" | "bot", query: string): Promise<{ id: string } | { error: string; status: 404 | 409; matches?: unknown[] }> {
  if (kind === "bot") {
    const ids = await findBots(db, query);
    if (!ids.length) return { error: `no bot ${query}`, status: 404 };
    if (ids.length > 1) return { error: `${ids.length} bots are named ${query}: ask by id`, status: 409, matches: ids };
    return { id: ids[0]! };
  }
  if (isSnowflake(query)) return { id: query };
  const found = await findUsers(db, query);
  if (!found.length) return { error: `no user ${query}`, status: 404 };
  if (found.length > 1) return { error: `${found.length} users are named ${query}: ask by id`, status: 409, matches: found };
  return { id: found[0]!.id };
}

/** A turn of camel-builder, from its history: when, how long, its tools and errors, and what it cost. */
export interface BuilderTurn {
  at: string | null;
  seconds: number | null;
  tools: Array<{ name: string; error?: string }>;
  stop: string | null;
  error: string | null;
  costUsd: number;
  /** With content only: what the person sent, and what camel-builder answered. */
  prompt?: string;
  reply?: string;
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.filter((part: any) => part?.type === "text").map((part: any) => String(part.text)).join("\n") : "";

/** Split a page of history (pi messages, oldest first) into turns, each starting at a person's message. */
export function builderTurns(messages: any[], content: boolean): BuilderTurn[] {
  const turns: BuilderTurn[] = [];
  let turn: (BuilderTurn & { start: number | null; end: number | null }) | undefined;
  const close = () => {
    if (!turn) return;
    const { start, end, ...rest } = turn;
    turns.push({ ...rest, seconds: start !== null && end !== null ? Math.round((end - start) / 100) / 10 : null });
  };
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const at = typeof message.timestamp === "number" ? message.timestamp : null;
    if (message.role === "user") {
      close();
      turn = { at: at !== null ? new Date(at).toISOString() : null, start: at, end: at, seconds: null, tools: [], stop: null, error: null, costUsd: 0, ...(content ? { prompt: textOf(message.content).slice(0, 2_000) } : {}) };
      continue;
    }
    if (!turn) continue;
    if (at !== null) turn.end = at;
    if (message.role === "assistant") {
      turn.costUsd += Number(message.usage?.cost?.total ?? 0);
      turn.stop = message.stopReason ?? turn.stop;
      if (message.stopReason === "error" || message.stopReason === "aborted") turn.error = clip(message.errorMessage ?? message.stopReason, 200);
      if (message.stopReason === "refusal" || (message.stopReason === "error" && providerRefusal(message.errorMessage))) {
        turn.stop = "refused";
        turn.error = `blocked by provider: ${clip(message.errorMessage ?? "refusal", 180)}`;
      }
      if (content) {
        const text = textOf(message.content);
        if (text) turn.reply = `${turn.reply ? `${turn.reply}\n` : ""}${text}`.slice(0, 4_000);
      }
    } else if (message.role === "toolResult") {
      turn.tools.push({ name: String(message.toolName ?? "?"), ...(message.isError ? { error: clip(textOf(message.content) || "(no message)", 160) } : {}) });
    }
  }
  close();
  return turns.map(entry => ({ ...entry, costUsd: Math.round(entry.costUsd * 1e4) / 1e4 }));
}

// --- The team's dashboard (src/ops/mcp.ts): flat rows, one per account, bot, day or hour. Counts and names only. ---

/** Whether the user `column` names is the team's: on `$1` (OPS_MCP_USERS), or an operator-made account (pw_). */
export const TEAM_SQL = (column: string) => `(${column} = any($1::text[]) or ${column} like 'pw\\_%')`;
/**
 * Whether a kept bot's owner (bot_days, bot_lifetimes) `column` names is outside the team: null is a deleted bot's,
 * anonymized (rollUpBots), and only an outside bot is kept so (the team's are deleted).
 */
export const OUTSIDE_KEPT_SQL = (column: string) => `(${column} is null or not ${TEAM_SQL(column)})`;

/** Today as a UTC date, in SQL. */
const UTC_TODAY = "(now() at time zone 'utc')::date";

/**
 * One row per account: when they joined and from where, their bots and those bots' last 7 days (USAGE_SQL: used events,
 * quiet ones included and counted apart too, failed, heard and untracked ones; people reached: by a visible one only),
 * their versions (bot_versions: when the first of their bots first went live, and how many they published; a deleted
 * bot's go with it), their own apps, and their camel-builder messages (builder_daily, kept for good) and active days
 * (user_days). "The last N days" of builder_daily and user_days are N UTC days, today included.
 */
export async function dashboardUsers(db: Db, team: string[]) {
  return withClickHouseFallback(
    db,
    "ops_dashboard_users",
    async ch => {
      const [rolling, ownedBots, meta] = await Promise.all([
        readClickHouseRolling7d(ch),
        db.query<{ bot: string; owner: string; live: boolean }>(
          "select b.bot, b.owner, r.bot is not null as live from app_bots b left join bot_releases r using (bot)",
        ),
        db.query(`
          with builder as (
            select owner, sum(messages)::int as total,
              coalesce(sum(messages) filter (where day > ${UTC_TODAY} - 7), 0)::int as d7,
              coalesce(sum(messages) filter (where day > ${UTC_TODAY} - 14), 0)::int as d14,
              coalesce(sum(messages) filter (where day > ${UTC_TODAY} - 30), 0)::int as d30,
              to_char(min(day), 'YYYY-MM-DD') as first_day, to_char(max(day), 'YYYY-MM-DD') as last_day
            from builder_daily group by owner
          ),
          active as (select owner, count(*)::int as days from user_days where day > ${UTC_TODAY} - 30 group by owner),
          dms as (select owner, count(*)::int as n from builder_dm_turns group by owner),
          versions as (select b.owner, min(v.created_at) as first_at, count(*)::int as n from bot_versions v join app_bots b using (bot) group by b.owner)
          select u.id, u.name, u.created_at, u.signup_ref, ${SIGNUP_SOURCE_SQL("u")} as source, ${TEAM_SQL("u.id")} as team, u.last_seen_at,
            (select max(s.created_at) from sessions s where s.user_id = u.id) as last_signin,
            (select coalesce(json_agg(json_build_object('name', a.name, 'status', a.status) order by a.created_at), '[]') from discord_apps a where a.owner = u.id) as own_apps,
            coalesce(dm.n, 0) as dm_turns, coalesce(bd.d14, 0) as builder_turns_14d,
            coalesce(bd.total, 0) as builder_messages_total, coalesce(bd.d7, 0) as builder_messages_7d, coalesce(bd.d30, 0) as builder_messages_30d,
            bd.first_day as first_builder_message_day, bd.last_day as last_builder_message_day, coalesce(ac.days, 0) as active_days_30d,
            ve.first_at as first_live_at, coalesce(ve.n, 0) as versions_published,
            u.app_booted_at, u.country, u.locale, u.banned_at,
            (select t.via from terms_agreements t where t.user_id = u.id order by t.agreed_at limit 1) as terms_via,
            coalesce((select min(g.created_at) from mcp_grants g where g.owner = u.id and g.resource = 'bots'),
              (select min(d.day)::timestamptz from builder_daily d where d.owner = u.id and d.source = 'mcp')) as mcp_connected_at,
            (select coalesce(array_agg(distinct d.source order by d.source), '{}') from builder_daily d where d.owner = u.id) as builder_sources
          from users u left join builder bd on bd.owner = u.id left join active ac on ac.owner = u.id
            left join dms dm on dm.owner = u.id left join versions ve on ve.owner = u.id
          order by u.created_at desc`, [team]),
      ]);
      const byOwner = new Map<string, {
        bots: number; live_bots: number; events_7d: number; quiet_7d: number; failed_7d: number; heard_7d: number; untracked_7d: number;
        people: Set<string>; last_bot_event: Date | null;
      }>();
      for (const b of ownedBots.rows) {
        let cur = byOwner.get(b.owner);
        if (!cur) {
          cur = { bots: 0, live_bots: 0, events_7d: 0, quiet_7d: 0, failed_7d: 0, heard_7d: 0, untracked_7d: 0, people: new Set(), last_bot_event: null };
          byOwner.set(b.owner, cur);
        }
        cur.bots++;
        if (b.live) cur.live_bots++;
        const stats = rolling.counts.get(b.bot);
        if (stats) {
          cur.events_7d += stats.events;
          cur.quiet_7d += stats.quiet;
          cur.failed_7d += stats.failed;
          cur.heard_7d += stats.heard;
          cur.untracked_7d += stats.untracked;
        }
        const people = rolling.peopleByBot.get(b.bot);
        if (people) for (const u of people) cur.people.add(u);
        const last = rolling.lastEventByBot.get(b.bot);
        if (last && (!cur.last_bot_event || last > cur.last_bot_event)) cur.last_bot_event = last;
      }
      return meta.rows.map(row => {
        const o = byOwner.get(row.id as string);
        return {
          id: row.id as string, name: row.name as string, joined: iso(row.created_at), ref: row.signup_ref as string | null, source: row.source as string, team: row.team as boolean,
          last_signin: iso(row.last_signin), last_seen: iso(row.last_seen_at),
          bots: o?.bots ?? 0, live_bots: o?.live_bots ?? 0, events_7d: o?.events_7d ?? 0, quiet_7d: o?.quiet_7d ?? 0,
          failed_7d: o?.failed_7d ?? 0, heard_7d: o?.heard_7d ?? 0, untracked_7d: o?.untracked_7d ?? 0, people_reached_7d: o?.people.size ?? 0, last_bot_event: iso(o?.last_bot_event),
          own_apps: row.own_apps as Array<{ name: string; status: string }>, dm_turns: row.dm_turns as number, builder_turns_14d: row.builder_turns_14d as number,
          builder_messages_total: row.builder_messages_total as number, builder_messages_7d: row.builder_messages_7d as number,
          builder_messages_30d: row.builder_messages_30d as number, first_builder_message_day: row.first_builder_message_day as string | null,
          last_builder_message_day: row.last_builder_message_day as string | null, active_days_30d: row.active_days_30d as number,
          first_live_at: iso(row.first_live_at), versions_published: row.versions_published as number,
          terms_via: row.terms_via as string | null,
          mcp_connected_at: iso(row.mcp_connected_at), app_booted_at: iso(row.app_booted_at), builder_sources: row.builder_sources as string[],
          country: row.country as string | null, locale: row.locale as string | null, banned_at: iso(row.banned_at),
        };
      });
    },
    async () => {
      const { rows } = await db.query(`
        with ${eventWindow("now() - interval '7 days'", true)}, week as (
          select bot, sum(n) filter (where usage in ('used', 'quiet'))::int as n,
            sum(n) filter (where usage = 'quiet')::int as quiet, sum(n) filter (where usage = 'failed')::int as failed,
            sum(n) filter (where usage = 'heard')::int as heard, sum(n) filter (where usage = 'untracked')::int as untracked
          from event_counts group by bot
        ),
        -- Aggregate the week once per owner; correlated sums rescan every bot for every account and metric.
        owned as (
          select b.owner, count(*)::int as bots, count(r.bot)::int as live_bots,
            coalesce(sum(w.n), 0)::int as events_7d, coalesce(sum(w.quiet), 0)::int as quiet_7d,
            coalesce(sum(w.failed), 0)::int as failed_7d, coalesce(sum(w.heard), 0)::int as heard_7d,
            coalesce(sum(w.untracked), 0)::int as untracked_7d, max(last.at) as last_bot_event
          from app_bots b left join week w using (bot) left join bot_releases r using (bot)
          left join lateral (select e.at from bot_events e where e.bot = b.bot order by e.id desc limit 1) last on true
          group by b.owner
        ),
        reached as (
          select owner, count(*)::int as people from (
            select b.owner, e.user_id from event_people e join app_bots b using (bot) group by b.owner, e.user_id
          ) p group by owner
        ),
        builder as (
          select owner, sum(messages)::int as total,
            coalesce(sum(messages) filter (where day > ${UTC_TODAY} - 7), 0)::int as d7,
            coalesce(sum(messages) filter (where day > ${UTC_TODAY} - 14), 0)::int as d14,
            coalesce(sum(messages) filter (where day > ${UTC_TODAY} - 30), 0)::int as d30,
            to_char(min(day), 'YYYY-MM-DD') as first_day, to_char(max(day), 'YYYY-MM-DD') as last_day
          from builder_daily group by owner
        ),
        active as (select owner, count(*)::int as days from user_days where day > ${UTC_TODAY} - 30 group by owner),
        dms as (select owner, count(*)::int as n from builder_dm_turns group by owner),
        versions as (select b.owner, min(v.created_at) as first_at, count(*)::int as n from bot_versions v join app_bots b using (bot) group by b.owner)
        select u.id, u.name, u.created_at, u.signup_ref, ${SIGNUP_SOURCE_SQL("u")} as source, ${TEAM_SQL("u.id")} as team, u.last_seen_at,
          (select max(s.created_at) from sessions s where s.user_id = u.id) as last_signin,
          coalesce(o.bots, 0) as bots, coalesce(o.live_bots, 0) as live_bots,
          coalesce(o.events_7d, 0) as events_7d, coalesce(o.quiet_7d, 0) as quiet_7d,
          coalesce(o.failed_7d, 0) as failed_7d, coalesce(o.heard_7d, 0) as heard_7d,
          coalesce(o.untracked_7d, 0) as untracked_7d,
          coalesce(p.people, 0) as people_reached_7d,
          o.last_bot_event,
          (select coalesce(json_agg(json_build_object('name', a.name, 'status', a.status) order by a.created_at), '[]') from discord_apps a where a.owner = u.id) as own_apps,
          coalesce(dm.n, 0) as dm_turns, coalesce(bd.d14, 0) as builder_turns_14d,
          coalesce(bd.total, 0) as builder_messages_total, coalesce(bd.d7, 0) as builder_messages_7d, coalesce(bd.d30, 0) as builder_messages_30d,
          bd.first_day as first_builder_message_day, bd.last_day as last_builder_message_day, coalesce(ac.days, 0) as active_days_30d,
          ve.first_at as first_live_at, coalesce(ve.n, 0) as versions_published,
          u.app_booted_at, u.country, u.locale, u.banned_at,
          (select t.via from terms_agreements t where t.user_id = u.id order by t.agreed_at limit 1) as terms_via,
          -- A grant is deleted when it is revoked (or a refresh token is used twice): then its first message's day.
          coalesce((select min(g.created_at) from mcp_grants g where g.owner = u.id and g.resource = 'bots'),
            (select min(d.day)::timestamptz from builder_daily d where d.owner = u.id and d.source = 'mcp')) as mcp_connected_at,
          (select coalesce(array_agg(distinct d.source order by d.source), '{}') from builder_daily d where d.owner = u.id) as builder_sources
        from users u left join owned o on o.owner = u.id left join reached p on p.owner = u.id left join builder bd on bd.owner = u.id left join active ac on ac.owner = u.id
          left join dms dm on dm.owner = u.id left join versions ve on ve.owner = u.id
        order by u.created_at desc`, [team]);
      return rows.map(row => ({
        id: row.id as string, name: row.name as string, joined: iso(row.created_at), ref: row.signup_ref as string | null, source: row.source as string, team: row.team as boolean,
        last_signin: iso(row.last_signin), last_seen: iso(row.last_seen_at),
        bots: row.bots as number, live_bots: row.live_bots as number, events_7d: row.events_7d as number, quiet_7d: row.quiet_7d as number,
        failed_7d: row.failed_7d as number, heard_7d: row.heard_7d as number, untracked_7d: row.untracked_7d as number, people_reached_7d: row.people_reached_7d as number, last_bot_event: iso(row.last_bot_event),
        own_apps: row.own_apps as Array<{ name: string; status: string }>, dm_turns: row.dm_turns as number, builder_turns_14d: row.builder_turns_14d as number,
        builder_messages_total: row.builder_messages_total as number, builder_messages_7d: row.builder_messages_7d as number,
        builder_messages_30d: row.builder_messages_30d as number, first_builder_message_day: row.first_builder_message_day as string | null,
        last_builder_message_day: row.last_builder_message_day as string | null, active_days_30d: row.active_days_30d as number,
        first_live_at: iso(row.first_live_at), versions_published: row.versions_published as number,
        terms_via: row.terms_via as string | null,
        mcp_connected_at: iso(row.mcp_connected_at), app_booted_at: iso(row.app_booted_at), builder_sources: row.builder_sources as string[],
        country: row.country as string | null, locale: row.locale as string | null, banned_at: iso(row.banned_at),
      }));
    },
  );
}

/**
 * One row per bot: whose, whether and when it was published, where it runs, and its last 7 days (as dashboardUsers), with
 * the people it reached other than its owner (people_reached_others_7d).
 */
export async function dashboardBots(db: Db, team: string[]) {
  return withClickHouseFallback(
    db,
    "ops_dashboard_bots",
    async ch => {
      const [rolling, meta] = await Promise.all([
        readClickHouseRolling7d(ch),
        db.query(`
          with storage_totals as (${STORAGE_TOTALS_SQL})
          select b.bot, d.name, b.owner, u.name as owner_name, ${TEAM_SQL("b.owner")} as team, b.created_at, b.paused, b.banned_at,
            r.version as live_version, r.released_at, a.name as app_name,
            (select count(*)::int from discord_bindings g where g.bot = b.bot) as servers,
            sl.limits as safety_limits, sn.bytes as database_bytes
          from app_bots b left join discord_bots d using (bot) left join users u on u.id = b.owner left join bot_releases r using (bot)
            left join discord_apps a on a.application_id = d.app left join bot_safety_limits sl using (bot) left join storage_totals sn using (bot)
          order by b.created_at desc`, [team]),
      ]);
      return meta.rows.map(row => {
        const botId = row.bot as string;
        const ownerId = row.owner as string;
        const stats = rolling.counts.get(botId);
        const people = rolling.peopleByBot.get(botId);
        let others = 0;
        if (people) for (const u of people) if (u !== ownerId) others++;
        return {
          id: botId, name: row.name as string | null, owner: row.owner_name as string | null, owner_id: ownerId, team: row.team as boolean,
          created: iso(row.created_at), live_version: row.live_version as number | null, published: iso(row.released_at),
          runs_on: row.app_name ? `own app: ${row.app_name as string}` : "shared camel app", servers: row.servers as number,
          events_7d: stats?.events ?? 0, quiet_7d: stats?.quiet ?? 0, failed_7d: stats?.failed ?? 0, heard_7d: stats?.heard ?? 0,
          untracked_7d: stats?.untracked ?? 0, people_reached_7d: people?.size ?? 0, people_reached_others_7d: others,
          last_event: iso(rolling.lastEventByBot.get(botId)), paused: Boolean(row.paused), banned_at: iso(row.banned_at),
          raised_safety_limits: row.safety_limits && safetyLimitsChanged(safetyLimitsFrom(row.safety_limits)) ? raisedText(safetyLimitsFrom(row.safety_limits)) : null,
          database_mb: row.database_bytes === null ? null : Math.round(Number(row.database_bytes) / 104857.6) / 10,
        };
      });
    },
    async () => {
      const { rows } = await db.query(`
        with ${eventWindow("now() - interval '7 days'", true)}, counts as (
          select bot, sum(n) filter (where usage in ('used', 'quiet'))::int as n,
            sum(n) filter (where usage = 'quiet')::int as quiet, sum(n) filter (where usage = 'failed')::int as failed,
            sum(n) filter (where usage = 'heard')::int as heard, sum(n) filter (where usage = 'untracked')::int as untracked
          from event_counts group by bot
        ), people as (
          select e.bot, count(*)::int as people,
            count(*) filter (where e.user_id <> b.owner)::int as others
          from (select bot, user_id from event_people group by bot, user_id) e
          left join app_bots b using (bot) group by e.bot
        ), week as (select * from counts full join people using (bot)), storage_totals as (${STORAGE_TOTALS_SQL})
        select b.bot, d.name, b.owner, u.name as owner_name, ${TEAM_SQL("b.owner")} as team, b.created_at, b.paused, b.banned_at,
          r.version as live_version, r.released_at, a.name as app_name,
          (select count(*)::int from discord_bindings g where g.bot = b.bot) as servers,
          coalesce(w.n, 0) as events_7d, coalesce(w.quiet, 0) as quiet_7d, coalesce(w.failed, 0) as failed_7d, coalesce(w.heard, 0) as heard_7d,
          coalesce(w.untracked, 0) as untracked_7d,
          coalesce(w.people, 0) as people_reached_7d, coalesce(w.others, 0) as people_reached_others_7d,
          (select e.at from bot_events e where e.bot = b.bot order by e.id desc limit 1) as last_event, sl.limits as safety_limits, sn.bytes as database_bytes
        from app_bots b left join discord_bots d using (bot) left join users u on u.id = b.owner left join bot_releases r using (bot)
          left join discord_apps a on a.application_id = d.app left join week w using (bot) left join bot_safety_limits sl using (bot) left join storage_totals sn using (bot)
        order by b.created_at desc`, [team]);
      return rows.map(row => ({
        id: row.bot as string, name: row.name as string | null, owner: row.owner_name as string | null, owner_id: row.owner as string, team: row.team as boolean,
        created: iso(row.created_at), live_version: row.live_version as number | null, published: iso(row.released_at),
        runs_on: row.app_name ? `own app: ${row.app_name as string}` : "shared camel app", servers: row.servers as number,
        events_7d: row.events_7d as number, quiet_7d: row.quiet_7d as number, failed_7d: row.failed_7d as number, heard_7d: row.heard_7d as number,
        untracked_7d: row.untracked_7d as number, people_reached_7d: row.people_reached_7d as number, people_reached_others_7d: row.people_reached_others_7d as number,
        last_event: iso(row.last_event), paused: Boolean(row.paused), banned_at: iso(row.banned_at),
        raised_safety_limits: row.safety_limits && safetyLimitsChanged(safetyLimitsFrom(row.safety_limits)) ? raisedText(safetyLimitsFrom(row.safety_limits)) : null,
        database_mb: row.database_bytes === null ? null : Math.round(Number(row.database_bytes) / 104857.6) / 10,
      }));
    },
  );
}

/**
 * Signups by UTC day and source (SIGNUP_SOURCE_SQL: their ref, else chatgpt, codex or mcp, else direct), the last `days` days, outside the team only, with what their
 * servers said at sign-up (migrations/112_signup_context.sql): how many managed a server, how many were in a server with
 * a camel bot of someone outside the team (signup_servers), and how many weren't read (unknown: Discord didn't answer,
 * the account was made in camel-builder's Discord DMs, or before that was recorded). And where they are from and their
 * language (migrations/124_user_country_locale.sql): `countries` and `locales`, code to how many, most first, and how
 * many have none recorded (country_unknown, locale_unknown).
 */
export async function signupsDaily(db: Db, team: string[], days: number) {
  const { rows } = await db.query(`
    with signups as (
      select u.id, to_char(date_trunc('day', u.created_at at time zone 'UTC'), 'YYYY-MM-DD') as day, ${SIGNUP_SOURCE_SQL("u")} as source,
        u.manages_a_server, u.country, u.locale
      from users u where u.created_at > now() - make_interval(days => $2) and not ${TEAM_SQL("u.id")}
    ),
    countries as (
      select day, source, json_object_agg(country, n order by n desc, country) as countries
      from (select day, source, country, count(*)::int as n from signups where country is not null group by 1, 2, 3) c group by 1, 2
    ),
    locales as (
      select day, source, json_object_agg(locale, n order by n desc, locale) as locales
      from (select day, source, locale, count(*)::int as n from signups where locale is not null group by 1, 2, 3) l group by 1, 2
    ),
    totals as (
      select day, source, count(*)::int as count,
        count(*) filter (where manages_a_server)::int as manages_a_server,
        count(*) filter (where exists (select 1 from signup_servers v where v.user_id = s.id))::int as shares_a_server,
        count(*) filter (where manages_a_server is null)::int as unknown,
        count(*) filter (where country is null)::int as country_unknown, count(*) filter (where locale is null)::int as locale_unknown
      from signups s group by 1, 2
    )
    select t.*, coalesce(c.countries, '{}') as countries, coalesce(l.locales, '{}') as locales
    from totals t left join countries c using (day, source) left join locales l using (day, source)
    order by t.day, t.source`, [team, days]);
  return rows.map(row => ({
    day: row.day as string, source: row.source as string, count: row.count as number,
    manages_a_server: row.manages_a_server as number, shares_a_server: row.shares_a_server as number, unknown: row.unknown as number,
    countries: row.countries as Record<string, number>, country_unknown: row.country_unknown as number,
    locales: row.locales as Record<string, number>, locale_unknown: row.locale_unknown as number,
  }));
}

/**
 * Bot events by kind per UTC hour over the last `count` hours, or (`by` "day") per UTC day over the last `count` days,
 * today's so far included: how many succeeded and failed, and how many of the ones that succeeded were used, quiet, AI
 * work, heard and untracked (USAGE_SQL: used + quiet + ai + heard + untracked = ok; here `used` is the visible ones
 * alone, the usage figures' used + quiet), the team's and others'. `hour` is the hour's or the day's start (UTC
 * midnight, whatever the session's time zone). Both use maintained counts and the unrolled tail; hourly
 * windows also read their first partial hour from raw events.
 */
export async function eventsHourly(db: Db, team: string[], by: "hour" | "day", count: number) {
  return withClickHouseFallback(
    db,
    by === "day" ? "ops_events_daily" : "ops_events_hourly",
    async ch => {
      const [{ rows: teamRows }, rawRows, pgHistoryRes] = await Promise.all([
        db.query<{ bot: string }>(`select bot from app_bots b where ${TEAM_SQL("b.owner")}`, [team]),
        by === "day"
          ? readClickHouseEventKindDays(ch, { days: count }).then(rows =>
              rows.map(row => ({ hour: `${row.day}T00:00:00.000Z`, bot: row.bot, kind: row.kind, usage: row.usage, n: row.n })),
            )
          : readClickHouseEventKindHours(ch, { hours: count }),
        by === "day"
          ? db.query<{ hour: Date; bot: string; kind: string; usage: string; n: string | number }>(`
              select (c.day::timestamp at time zone 'UTC') as hour, c.bot, c.kind, c.usage, c.n
              from ops_event_counts c
              join ops_event_days d on d.day = c.day
              where d.through >= (d.day + 1)::timestamp at time zone 'UTC'
                and c.day >= (now() at time zone 'UTC')::date - ($1::int - 1)`, [count]).catch(() => ({ rows: [] }))
          : db.query<{ hour: Date; bot: string; kind: string; usage: string; n: string | number }>(`
              select h.hour, h.bot, h.kind, h.usage, h.n
              from ops_event_kind_hours h
              join ops_event_kind_days d on d.day = h.day
              where d.through >= (d.day + 1)::timestamp at time zone 'UTC'
                and h.hour >= now() - make_interval(hours => $1::int)`, [count]).catch(() => ({ rows: [] })),
      ]);
      const pgCoveredBuckets = new Set<string>();
      const pgRows = pgHistoryRes.rows.map(row => {
        const hourIso = row.hour instanceof Date ? row.hour.toISOString() : new Date(row.hour).toISOString();
        pgCoveredBuckets.add(hourIso);
        return { hour: hourIso, bot: row.bot, kind: row.kind, usage: row.usage, n: Number(row.n) };
      });
      // Blend completed historical PG rollup buckets (pre-WAE) with live WAE buckets (post-cutover):
      const mergedRows = [
        ...pgRows,
        ...rawRows.filter(row => !pgCoveredBuckets.has(row.hour)),
      ];
      const teamBots = new Set(teamRows.map(row => row.bot));
      const grouped = new Map<string, {
        hour: string; kind: string; ok: number; failed: number; used: number; quiet: number; ai: number; heard: number; untracked: number; team: boolean;
      }>();
      for (const row of mergedRows) {
        if (!row.n) continue;
        const isTeam = teamBots.has(row.bot);
        const key = `${row.hour}\0${row.kind}\0${isTeam ? "1" : "0"}`;
        let entry = grouped.get(key);
        if (!entry) {
          entry = { hour: row.hour, kind: row.kind, ok: 0, failed: 0, used: 0, quiet: 0, ai: 0, heard: 0, untracked: 0, team: isTeam };
          grouped.set(key, entry);
        }
        if (row.usage === "failed") {
          entry.failed += row.n;
        } else {
          entry.ok += row.n;
          if (row.usage === "used") entry.used += row.n;
          else if (row.usage === "quiet") entry.quiet += row.n;
          else if (row.usage === "ai") entry.ai += row.n;
          else if (row.usage === "heard") entry.heard += row.n;
          else if (row.usage === "untracked") entry.untracked += row.n;
        }
      }
      return [...grouped.values()].sort((a, b) =>
        a.hour.localeCompare(b.hour) || a.kind.localeCompare(b.kind) || Number(a.team) - Number(b.team),
      );
    },
    async () => {
      // Days back in hours: a timestamptz's day arithmetic follows the session's time zone (DST), and UTC days have 24.
      const since = by === "day" ? "date_trunc('day', now(), 'UTC') - make_interval(hours => 24 * ($2 - 1))" : "now() - make_interval(hours => $2)";
      const { rows } = await db.query(`
        with ${by === "day" ? eventWindow(since) : eventHourWindow(since)}, counts as (
          select ${by === "day" ? "c.day::timestamp at time zone 'UTC'" : "c.hour"} as hour, c.kind,
            coalesce(${TEAM_SQL("b.owner")}, false) as team, c.usage, sum(c.n) as n
          from ${by === "day" ? "event_counts" : "hour_counts"} c left join app_bots b using (bot) group by 1, 2, 3, 4
        )
        select hour, kind, team,
          coalesce(sum(n) filter (where usage <> 'failed'), 0)::int as ok,
          coalesce(sum(n) filter (where usage = 'failed'), 0)::int as failed,
          coalesce(sum(n) filter (where usage = 'used'), 0)::int as used,
          coalesce(sum(n) filter (where usage = 'quiet'), 0)::int as quiet,
          coalesce(sum(n) filter (where usage = 'ai'), 0)::int as ai,
          coalesce(sum(n) filter (where usage = 'heard'), 0)::int as heard,
          coalesce(sum(n) filter (where usage = 'untracked'), 0)::int as untracked
        from counts group by 1, 2, 3 order by 1, 2, 3`, [team, count]);
      return rows.map(row => ({
        hour: iso(row.hour), kind: row.kind as string, ok: row.ok as number, failed: row.failed as number, used: row.used as number, quiet: row.quiet as number,
        ai: row.ai as number, heard: row.heard as number, untracked: row.untracked as number, team: row.team as boolean,
      }));
    },
  );
}

/**
 * Growth by UTC day, the last `days` (today the last, a day with nothing a row of zeros), outside the team: signups;
 * builders_active and builder_messages (builder_daily); active_users (user_days); bots_created; bots_first_live (a bot's
 * first version, and versions_published, all of them: a deleted bot's versions go with it, so it no longer counts);
 * and that day's bot events, sorted as USAGE_SQL sorts them, so a day here is eventsHourly's by day: events (used and
 * quiet ones), bots_active (bots with one of those), people_reached (distinct Discord users with a visible one: quiet use
 * reaches nobody; a schedule's event has none), failed_events (every failed one), quiet (of events, the quiet ones), heard,
 * ai, and untracked_events (ones recorded before what bots did was, migrations/063: in no other count, so a day before
 * that release counts commands and buttons alone as used). Covered days read maintained counts and exact people;
 * missing days and the current tail use bot_events_at. Raw events are classified once.
 * An event of a bot that is gone (no app_bots row) counts as outside the team, as in eventsHourly.
 */
export async function daily(db: Db, team: string[], days: number) {
  const first = `(${UTC_TODAY} - ($2::int - 1))`;
  const since = `(${first}::timestamp at time zone 'utc')`;
  return withClickHouseFallback(
    db,
    "ops_daily",
    async ch => {
      const [{ rows: teamRows }, { rows: baseRows }] = await Promise.all([
        db.query<{ bot: string }>(`select bot from app_bots b where ${TEAM_SQL("b.owner")}`, [team]),
        db.query(`
          with span as (select ${first} + n as day from generate_series(0, $2::int - 1) n),
          team_bots as (select bot from app_bots b where ${TEAM_SQL("b.owner")}),
          signups as (
            select (u.created_at at time zone 'utc')::date as day, count(*)::int as n from users u
            where u.created_at >= ${since} and not ${TEAM_SQL("u.id")} group by 1
          ),
          builders as (
            select d.day, count(distinct d.owner)::int as owners, sum(d.messages)::int as messages from builder_daily d
            where d.day >= ${first} and not ${TEAM_SQL("d.owner")} group by 1
          ),
          active as (select a.day, count(*)::int as n from user_days a where a.day >= ${first} and not ${TEAM_SQL("a.owner")} group by 1),
          created as (
            select (b.created_at at time zone 'utc')::date as day, count(*)::int as n from app_bots b
            where b.created_at >= ${since} and not ${TEAM_SQL("b.owner")} group by 1
          ),
          first_live as (
            select (f.at at time zone 'utc')::date as day, count(*)::int as n
            from (select v.bot, min(v.created_at) as at from bot_versions v where v.bot not in (select bot from team_bots) group by v.bot) f
            where f.at >= ${since} group by 1
          ),
          versions as (
            select (v.created_at at time zone 'utc')::date as day, count(*)::int as n from bot_versions v
            where v.created_at >= ${since} and v.bot not in (select bot from team_bots) group by 1
          ),
          pg_done as (
            select day from ops_event_days where day >= ${first} and through >= (day + 1)::timestamp at time zone 'utc'
          ),
          pg_bot_counts as (
            select c.day, c.bot,
              coalesce(sum(c.n) filter (where c.usage in ('used','quiet')), 0) as n,
              coalesce(sum(c.n) filter (where c.usage = 'failed'), 0) as failed,
              coalesce(sum(c.n) filter (where c.usage = 'quiet'), 0) as quiet,
              coalesce(sum(c.n) filter (where c.usage = 'heard'), 0) as heard,
              coalesce(sum(c.n) filter (where c.usage = 'ai'), 0) as ai,
              coalesce(sum(c.n) filter (where c.usage = 'untracked'), 0) as untracked
            from ops_event_counts c join pg_done d using (day)
            where c.bot not in (select bot from team_bots) group by c.day, c.bot
          ),
          pg_event_days as (
            select day, sum(n)::int as events, sum(failed)::int as failed_events, sum(quiet)::int as quiet,
              sum(heard)::int as heard, sum(ai)::int as ai, sum(untracked)::int as untracked_events,
              count(*) filter (where n > 0)::int as bots_active
            from pg_bot_counts group by day
          ),
          pg_people_days as (
            select d.day, p.people_reached from pg_done d cross join lateral (
              select count(distinct user_id)::int as people_reached from ops_event_people
              where day = d.day and bot not in (select bot from team_bots)
            ) p
          )
          select to_char(s.day, 'YYYY-MM-DD') as day, now() as clock,
            s.day::timestamp at time zone 'utc' < now() - interval '${MEMBER_RETENTION_DAYS} days' as before_member_window,
            coalesce(su.n, 0) as signups, coalesce(bu.owners, 0) as builders_active,
            coalesce(bu.messages, 0) as builder_messages, coalesce(ac.n, 0) as active_users, coalesce(cr.n, 0) as bots_created,
            coalesce(fl.n, 0) as bots_first_live, coalesce(ve.n, 0) as versions_published,
            (pd.day is not null) as pg_rolled_up,
            coalesce(pev.bots_active, 0) as pg_bots_active, coalesce(pev.events, 0) as pg_events,
            coalesce(pev.failed_events, 0) as pg_failed_events, coalesce(pp.people_reached, 0) as pg_people_reached,
            coalesce(pev.quiet, 0) as pg_quiet, coalesce(pev.heard, 0) as pg_heard,
            coalesce(pev.ai, 0) as pg_ai, coalesce(pev.untracked_events, 0) as pg_untracked_events
          from span s left join signups su using (day) left join builders bu using (day) left join active ac using (day)
            left join created cr using (day) left join first_live fl using (day) left join versions ve using (day)
            left join pg_done pd using (day) left join pg_event_days pev using (day) left join pg_people_days pp using (day)
          order by s.day`, [team, days]),
      ]);
      const now = (baseRows[0]?.clock as Date | undefined) ?? new Date();
      const chStats = await readClickHouseDailyEventStats(ch, {
        days,
        memberRetentionDays: MEMBER_RETENTION_DAYS,
        teamBots: teamRows.map(r => r.bot),
        now,
      });
      return baseRows.map(row => {
        const day = row.day as string;
        const usePg = Boolean(row.pg_rolled_up);
        const ev = usePg ? undefined : chStats.get(day);
        return {
          day,
          signups: row.signups as number, builders_active: row.builders_active as number, builder_messages: row.builder_messages as number,
          active_users: row.active_users as number, bots_created: row.bots_created as number, bots_first_live: row.bots_first_live as number,
          versions_published: row.versions_published as number,
          bots_active: usePg ? (row.pg_bots_active as number) : (ev?.bots_active ?? 0),
          events: usePg ? (row.pg_events as number) : (ev?.events ?? 0),
          failed_events: usePg ? (row.pg_failed_events as number) : (ev?.failed_events ?? 0),
          people_reached: row.before_member_window ? null : (usePg ? (row.pg_people_reached as number) : (ev?.people_reached ?? 0)),
          quiet: usePg ? (row.pg_quiet as number) : (ev?.quiet ?? 0),
          heard: usePg ? (row.pg_heard as number) : (ev?.heard ?? 0),
          ai: usePg ? (row.pg_ai as number) : (ev?.ai ?? 0),
          untracked_events: usePg ? (row.pg_untracked_events as number) : (ev?.untracked_events ?? 0),
        };
      });
    },
    async () => {
      const { rows } = await db.query(`
        with ${eventWindow(since, false, false)}, span as (select ${first} + n as day from generate_series(0, $2::int - 1) n),
        team_bots as (select bot from app_bots b where ${TEAM_SQL("b.owner")}),
        signups as (
          select (u.created_at at time zone 'utc')::date as day, count(*)::int as n from users u
          where u.created_at >= ${since} and not ${TEAM_SQL("u.id")} group by 1
        ),
        builders as (
          select d.day, count(distinct d.owner)::int as owners, sum(d.messages)::int as messages from builder_daily d
          where d.day >= ${first} and not ${TEAM_SQL("d.owner")} group by 1
        ),
        active as (select a.day, count(*)::int as n from user_days a where a.day >= ${first} and not ${TEAM_SQL("a.owner")} group by 1),
        created as (
          select (b.created_at at time zone 'utc')::date as day, count(*)::int as n from app_bots b
          where b.created_at >= ${since} and not ${TEAM_SQL("b.owner")} group by 1
        ),
        first_live as (
          select (f.at at time zone 'utc')::date as day, count(*)::int as n
          from (select v.bot, min(v.created_at) as at from bot_versions v where v.bot not in (select bot from team_bots) group by v.bot) f
          where f.at >= ${since} group by 1
        ),
        versions as (
          select (v.created_at at time zone 'utc')::date as day, count(*)::int as n from bot_versions v
          where v.created_at >= ${since} and v.bot not in (select bot from team_bots) group by 1
        ), bot_counts as (
          select day, bot, coalesce(sum(n) filter (where usage in ('used','quiet')),0) as n,
            coalesce(sum(n) filter (where usage='failed'),0) as failed,
            coalesce(sum(n) filter (where usage='quiet'),0) as quiet,
            coalesce(sum(n) filter (where usage='heard'),0) as heard,
            coalesce(sum(n) filter (where usage='ai'),0) as ai,
            coalesce(sum(n) filter (where usage='untracked'),0) as untracked
          from event_counts where bot not in (select bot from team_bots) group by day,bot
        ), event_days as (
          select day, sum(n)::int as events, sum(failed)::int as failed_events, sum(quiet)::int as quiet,
            sum(heard)::int as heard, sum(ai)::int as ai, sum(untracked)::int as untracked_events,
            count(*) filter (where n>0)::int as bots_active from bot_counts group by day
        ), people_days as (
          -- The covering (day, user_id, bot) index keeps each day's exact distinct set ordered and small.
          select s.day, p.people_reached from span s cross join lateral (
            select count(distinct user_id)::int as people_reached from event_people
            where day = s.day and bot not in (select bot from team_bots)
          ) p
        )
        select to_char(s.day, 'YYYY-MM-DD') as day, coalesce(su.n, 0) as signups, coalesce(bu.owners, 0) as builders_active,
          coalesce(bu.messages, 0) as builder_messages, coalesce(ac.n, 0) as active_users, coalesce(cr.n, 0) as bots_created,
          coalesce(fl.n, 0) as bots_first_live, coalesce(ve.n, 0) as versions_published, coalesce(ev.bots_active, 0) as bots_active, coalesce(ev.events, 0) as events, coalesce(ev.failed_events, 0) as failed_events,
          -- Members are kept 30 days (forgetEventMembers): a day before that has no people reached to count.
          case when s.day::timestamp at time zone 'utc' < now() - interval '${MEMBER_RETENTION_DAYS} days' then null else coalesce(ep.people_reached, 0) end as people_reached,
          coalesce(ev.quiet, 0) as quiet, coalesce(ev.heard, 0) as heard, coalesce(ev.ai, 0) as ai, coalesce(ev.untracked_events, 0) as untracked_events
        from span s left join signups su using (day) left join builders bu using (day) left join active ac using (day)
          left join created cr using (day) left join first_live fl using (day) left join versions ve using (day)
          left join event_days ev using(day) left join people_days ep using(day)
        order by s.day`, [team, days]);
      return rows.map(row => ({
        day: row.day as string, signups: row.signups as number, builders_active: row.builders_active as number, builder_messages: row.builder_messages as number,
        active_users: row.active_users as number, bots_created: row.bots_created as number, bots_first_live: row.bots_first_live as number,
        versions_published: row.versions_published as number, bots_active: row.bots_active as number, events: row.events as number,
        failed_events: row.failed_events as number, people_reached: row.people_reached as number | null, quiet: row.quiet as number, heard: row.heard as number,
        ai: row.ai as number, untracked_events: row.untracked_events as number,
      }));
    },
  );
}

/**
 * Do people come back? Outside sign-ups grouped by their UTC week (Monday's date), the last `weeks` weeks (this one the
 * last), and for each week since their sign-up (0: their first 7 days, sign-up day included, 1: the 7 after...) up to
 * `weeks` - 1: `reached` (members whose week n has begun), `active` (of them, with a day in it: user_days, signed in or
 * messaged camel-builder) and `complete` (week n is over for every member, today being unfinished); and `sources`,
 * the week's members by where they came from (SIGNUP_SOURCE_SQL). With `source`, only members from there. A cell no
 * member has reached yet has no row. Reads user_days by its primary key (owner, day), from each member's sign-up day.
 */
export async function cohorts(db: Db, team: string[], weeks: number, source?: string) {
  const { rows } = await db.query(`
    with everyone as (
      select u.id, (u.created_at at time zone 'utc')::date as signup, date_trunc('week', u.created_at at time zone 'utc')::date as cohort,
        ${SIGNUP_SOURCE_SQL("u")} as source
      from users u
      where u.created_at >= (date_trunc('week', ${UTC_TODAY}::timestamp)::date - 7 * ($2::int - 1))::timestamp at time zone 'utc' and not ${TEAM_SQL("u.id")}
    ),
    members as (select * from everyone where $3::text is null or source = $3::text),
    by_source as (select cohort, json_object_agg(source, n order by source) as sources from (select cohort, source, count(*)::int as n from members group by 1, 2) c group by cohort),
    sizes as (select cohort, count(*)::int as size, max(signup) as last_signup from members group by cohort),
    cells as (
      select m.cohort, w.week, count(*) filter (where m.signup + 7 * w.week <= ${UTC_TODAY})::int as reached
      from members m cross join generate_series(0, $2::int - 1) w (week) group by 1, 2
    ),
    active as (
      select m.cohort, (d.day - m.signup) / 7 as week, count(distinct m.id)::int as n
      from members m join user_days d on d.owner = m.id and d.day >= m.signup and d.day < m.signup + 7 * $2::int
      group by 1, 2
    )
    select to_char(s.cohort, 'YYYY-MM-DD') as cohort, s.size, bs.sources, c.week, c.reached, coalesce(a.n, 0) as active,
      s.last_signup + 7 * (c.week + 1) <= ${UTC_TODAY} as complete
    from sizes s join by_source bs using (cohort) join cells c using (cohort) left join active a using (cohort, week)
    where c.reached > 0
    order by s.cohort, c.week`, [team, weeks, source ?? null]);
  return rows.map(row => ({
    cohort: row.cohort as string, size: row.size as number, week: row.week as number, reached: row.reached as number, active: row.active as number,
    complete: row.complete as boolean, sources: row.sources as Record<string, number>,
  }));
}

/**
 * `bot_days_now`, a CTE of bot, owner and day from `since` (a date, in SQL) on: bot_days, and today's and yesterday's
 * from event counts plus their indexed raw tail (the same USAGE_SQL definition), so a bot used since the last
 * rollup (a watcher round, 5 minutes) is in already. A day both have is in it twice: count distinct. A deleted bot's
 * days are bot_days' alone. `materialized`: read once, for a query that looks it up per row.
 */
const botDaysNow = (since: string, materialized = false) => `${eventWindow(`greatest((${since}), ${UTC_TODAY} - 1)::timestamp at time zone 'UTC'`, false, false)},
  bot_days_now as ${materialized ? "materialized " : ""}(
    select bot, owner, day from bot_days where day >= ${since}
    union all select c.bot, b.owner, c.day from event_counts c join app_bots b using(bot)
      where c.usage in ('used','quiet')
  )`;

/**
 * actives' CTEs for one kind of id (`name`: builders or bots), one row per day of `calendar` (the span and the 29 days
 * before it). `active`: rows of id and day, from the calendar's first day on. `first`: an id's first active day ever,
 * in SQL of its id. Counted as sliding windows, never one row per id and day: an id is in a window of `width` days
 * ending d while one of its days is in it, so each active day a holds it from a until a + width or its next active day,
 * whichever comes first (`gap`, 31 at most), and a running sum of those starts and ends is how many ids the window holds
 * each day. The ordered stream is shared by the first-day and gap calculations to avoid sorting it twice.
 * `n` (width 1: that day), `n_7d`, `n_30d`; returning = in the 7 days and the 7 before (the 7 days ending
 * d - 7): n_7d + that - n_14d; lost = n_14d - n_7d; new: ids whose first day ever is in the 7 days. back, the rest of
 * n_7d, is the caller's subtraction. Linear in active rows: lead() over them, then a group by day and gap.
 */
const activeSeries = (name: string, active: string, first: (id: string) => string) => `
  ${name}_ordered as materialized (
    select id, day, lead(day) over days as next, row_number() over days as position
    from (select distinct id, day from (${active}) a) d
    window days as (partition by id order by day)
  ),
  ${name}_first as (select d.id, least(d.day, ${first("d.id")}) as day from ${name}_ordered d where position = 1),
  ${name}_gaps as (
    select day, least(next - day, 31) as gap, count(*) as n from ${name}_ordered group by 1, 2
  ),
  ${name}_marks as (
    select g.day as at, w.width, sum(g.n) as delta from ${name}_gaps g cross join (values (1), (7), (14), (30)) w (width) group by 1, 2
    union all select g.day + least(w.width, g.gap), w.width, -sum(g.n) from ${name}_gaps g cross join (values (1), (7), (14), (30)) w (width) group by 1, 2
    union all select f.day, 0, count(*) from ${name}_first f where f.day >= (select min(day) from calendar) group by 1
    union all select f.day + 7, 0, -count(*) from ${name}_first f where f.day >= (select min(day) from calendar) group by 1
  ),
  ${name}_held as (
    select c.day,
      sum(coalesce(sum(m.delta) filter (where m.width = 1), 0)) over days as n, sum(coalesce(sum(m.delta) filter (where m.width = 7), 0)) over days as n_7d,
      sum(coalesce(sum(m.delta) filter (where m.width = 14), 0)) over days as n_14d, sum(coalesce(sum(m.delta) filter (where m.width = 30), 0)) over days as n_30d,
      sum(coalesce(sum(m.delta) filter (where m.width = 0), 0)) over days as n_new
    from calendar c left join ${name}_marks m on m.at = c.day group by c.day window days as (order by c.day)
  ),
  ${name} as (
    select day, n::int, n_7d::int, n_30d::int, n_new::int, (n_7d + lag(n_7d, 7) over (order by day) - n_14d)::int as n_returning, (n_14d - n_7d)::int as n_lost
    from ${name}_held
  )`;

/**
 * Who keeps coming back, by UTC day, the last `days` (oldest first, today the last and still going; a day with nothing a
 * row of zeros), outside the team, for builders and for bots. Builders: people with a builder_daily day (they messaged
 * camel-builder, any source: daily's builders_active). Bots: bots in use (bot_days and today's and yesterday's events,
 * botDaysNow: a used or quiet event, as daily's bots_active), deleted ones included (anonymized, with no owner:
 * OUTSIDE_KEPT_SQL). For each day: that day, the 7 and 30 UTC days ending it, and of the 7 days' ones how many are new
 * (their first day ever is in the 7), returning (active in the 7 days before too) or back (not in the 7 before, but
 * some time earlier): new + returning + back = the 7 days'; and lost: active in the 7 before, not in the 7.
 * activeSeries says how. One statement, so both read one today. Reads builder_daily and bot_days by day from 29 days
 * before the first row (its 30 days, and the 7 before its 7), each id's first day by its primary key, and bot_events
 * for today and yesterday. A day before migrations/063 counts commands and buttons alone as a bot's use (bot_days is rolled up
 * from the events as they were recorded).
 */
export async function actives(db: Db, team: string[], days: number) {
  const first = `(${UTC_TODAY} - ($2::int - 1))`;
  const { rows } = await db.query(`
    with calendar as (select d::date as day from generate_series(${first} - 29, ${UTC_TODAY}, interval '1 day') d),
    ${botDaysNow(`${first} - 29`)},
    ${activeSeries("builders", `select d.owner as id, d.day from builder_daily d where d.day >= ${first} - 29 and not ${TEAM_SQL("d.owner")}`,
      id => `(select min(f.day) from builder_daily f where f.owner = ${id})`)},
    ${activeSeries("bots", `select n.bot as id, n.day from bot_days_now n where ${OUTSIDE_KEPT_SQL("n.owner")}`,
      id => `(select min(f.day) from bot_days f where f.bot = ${id})`)}
    select to_char(b.day, 'YYYY-MM-DD') as day,
      b.n as builders, b.n_7d as builders_7d, b.n_30d as builders_30d, b.n_new as builders_new, b.n_returning as builders_returning,
      b.n_7d - b.n_new - b.n_returning as builders_back, b.n_lost as builders_lost,
      t.n as bots, t.n_7d as bots_7d, t.n_30d as bots_30d, t.n_new as bots_new, t.n_returning as bots_returning,
      t.n_7d - t.n_new - t.n_returning as bots_back, t.n_lost as bots_lost
    from builders b join bots t using (day)
    where b.day >= ${first}
    order by b.day`, [team, days]);
  return rows.map(row => ({
    day: row.day as string,
    builders: row.builders as number, builders_7d: row.builders_7d as number, builders_30d: row.builders_30d as number, builders_new: row.builders_new as number,
    builders_returning: row.builders_returning as number, builders_back: row.builders_back as number, builders_lost: row.builders_lost as number,
    bots: row.bots as number, bots_7d: row.bots_7d as number, bots_30d: row.bots_30d as number, bots_new: row.bots_new as number,
    bots_returning: row.bots_returning as number, bots_back: row.bots_back as number, bots_lost: row.bots_lost as number,
  }));
}

/**
 * The migrations from which what bots did was recorded (bot_events.acted, then worked: 063 and 065). Before the later's
 * day was over, a message, reaction or schedule a bot answered (or quietly worked on) wasn't told from one it only
 * heard, so only commands and buttons counted as use.
 */
const TRACKED_FROM = ["063_bot_event_acted.sql", "065_bot_event_worked.sql"];

/**
 * Do bots stay in use? cohorts for bots: outside bots grouped by the UTC week they first went live in (bot_lifetimes'
 * first_live_at, their first version; deleted ones included, kept anonymized since migrations/105: OUTSIDE_KEPT_SQL),
 * the last `weeks` weeks (this one the last), and for each week since its go-live (0: its first 7 days, go-live day
 * included; 1: the 7 after...) up to `weeks` - 1: `reached` (bots whose week n has begun), `active` (of them, with a
 * day in use in it: bot_days, and today's and yesterday's events, botDaysNow) and `complete` (week n is over for every
 * bot, today being unfinished). Week 0 isn't all of them: a bot can go live and never be used. `minimum`: the cell's
 * days reach back to the day the later of TRACKED_FROM was applied (schema_migrations.applied_at) or before, when only
 * commands and buttons counted, so its share is a minimum. A bot that first went live in the last watcher round is in
 * no cohort until the next (the rollup keeps bot_lifetimes). A cell no bot has reached yet has no row. Reads bot_days
 * by its primary key (bot, day), from each bot's go-live day.
 */
export async function botCohorts(db: Db, team: string[], weeks: number) {
  const start = `(date_trunc('week', ${UTC_TODAY}::timestamp)::date - 7 * ($2::int - 1))`;
  const { rows } = await db.query(`
    with members as (
      select l.bot as id, (l.first_live_at at time zone 'utc')::date as live, date_trunc('week', l.first_live_at at time zone 'utc')::date as cohort
      from bot_lifetimes l
      where l.first_live_at >= ${start}::timestamp at time zone 'utc' and ${OUTSIDE_KEPT_SQL("l.owner")}
    ),
    ${botDaysNow(start)},
    sizes as (select cohort, count(*)::int as size, min(live) as first_live, max(live) as last_live from members group by cohort),
    cells as (
      select m.cohort, w.week, count(*) filter (where m.live + 7 * w.week <= ${UTC_TODAY})::int as reached
      from members m cross join generate_series(0, $2::int - 1) w (week) group by 1, 2
    ),
    active as (
      select m.cohort, (d.day - m.live) / 7 as week, count(distinct m.id)::int as n
      from members m join bot_days_now d on d.bot = m.id and d.day >= m.live and d.day < m.live + 7 * $2::int
      group by 1, 2
    ),
    tracked as (select (max(applied_at) at time zone 'utc')::date as day from schema_migrations where name = any($3::text[]))
    select to_char(s.cohort, 'YYYY-MM-DD') as cohort, s.size, c.week, c.reached, coalesce(a.n, 0) as active,
      s.last_live + 7 * (c.week + 1) <= ${UTC_TODAY} as complete, coalesce(s.first_live + 7 * c.week <= t.day, false) as minimum
    from sizes s join cells c using (cohort) left join active a using (cohort, week) cross join tracked t
    where c.reached > 0
    order by s.cohort, c.week`, [team, weeks, TRACKED_FROM]);
  return rows.map(row => ({
    cohort: row.cohort as string, size: row.size as number, week: row.week as number, reached: row.reached as number, active: row.active as number,
    complete: row.complete as boolean, minimum: row.minimum as boolean,
  }));
}

/**
 * Are new bots used by anyone but their owner? Outside bots by the UTC day they first went live (bot_lifetimes, as
 * botCohorts: deleted ones included), the last `days` days, oldest first, today the last, a day with none all zeros:
 * bots_first_live; deleted (of them, deleted since); used_7d (in use in their first 7 UTC days, the go-live day
 * included: a used or quiet event, whoever's, as bot_cohorts' week 0 counts it); used_by_others_7d (in the same days, a
 * visible use, USAGE_SQL's 'used', by a Discord user other than the bot's owner: the rule of the bots tool's
 * people_reached_others_7d). A deleted bot's events go with it, so it is never in used_by_others_7d. complete: every
 * bot's 7 days are over. Events say who for MEMBER_RETENTION_DAYS (30), so `days` stops there.
 *
 * Reads bot_days_now once (materialized), and each bot's events through bot_events_bot (bot, id) over its first week's
 * ids alone, stopping at the first one by someone else: `ids` finds each go-live day's week's first and last event id
 * through bot_events_at, a minute wider each side (ids follow `at` closely, not exactly), and `at` still decides. Without
 * the id range a bot with many events is read back to its first: 14 to 19 s on synthetic production-shaped data, 0.3 s
 * with it.
 */
export async function usedByOthers(db: Db, team: string[], days: number) {
  const first = `(${UTC_TODAY} - ($2::int - 1))`;
  const { rows } = await db.query(`
    with span as (select d::date as day from generate_series(${first}, ${UTC_TODAY}, interval '1 day') d),
    members as (
      select l.bot, l.owner, (l.first_live_at at time zone 'utc')::date as live, l.deleted_at is not null as deleted
      from bot_lifetimes l
      where l.first_live_at >= ${first}::timestamp at time zone 'utc' and ${OUTSIDE_KEPT_SQL("l.owner")}
    ),
    ${botDaysNow(first, true)},
    used as (select distinct m.bot from members m join bot_days_now n on n.bot = m.bot and n.day >= m.live and n.day < m.live + 7),
    ids as (
      select s.day,
        (select id from bot_events where at >= s.day::timestamp at time zone 'utc' - interval '1 minute' order by at limit 1) as lo,
        (select id from bot_events where at < (s.day + 7)::timestamp at time zone 'utc' + interval '1 minute' order by at desc limit 1) as hi
      from span s
    ),
    counted as (
      select m.live as day, count(*)::int as bots, count(*) filter (where m.deleted)::int as deleted,
        count(*) filter (where m.bot in (select bot from used))::int as used,
        count(*) filter (where not m.deleted and exists (
          select 1 from bot_events e
          where e.bot = m.bot and e.id between (select lo from ids where day = m.live) and (select hi from ids where day = m.live)
            and e.at >= m.live::timestamp at time zone 'utc' and e.at < (m.live + 7)::timestamp at time zone 'utc'
            and e.user_id <> m.owner and ${USAGE_SQL("e")} = 'used'))::int as others
      from members m group by m.live
    )
    select to_char(s.day, 'YYYY-MM-DD') as day, coalesce(c.bots, 0) as bots_first_live, coalesce(c.deleted, 0) as deleted,
      coalesce(c.used, 0) as used_7d, coalesce(c.others, 0) as used_by_others_7d, s.day + 7 <= ${UTC_TODAY} as complete
    from span s left join counted c using (day)
    order by s.day`, [team, days]);
  return rows.map(row => ({
    day: row.day as string, bots_first_live: row.bots_first_live as number, deleted: row.deleted as number, used_7d: row.used_7d as number,
    used_by_others_7d: row.used_by_others_7d as number, complete: row.complete as boolean,
  }));
}

/**
 * A bot failing a lot (`blockers`' bots): at least `failed` failures in the window, on at least `share` of all its events
 * (every time its code ran: used, quiet, heard and AI work), so a few of a builder's own tries, or one bad message in
 * thousands, don't count. The watcher's own check is 30% in 15 minutes; over days, 1 in 10 is a broken bot. At most
 * `most` of them, the most failed first. The dashboard says the same numbers (web/src/lib/ops.ts FAILING).
 */
export const FAILING_BOTS = { failed: 5, share: 0.1, most: 50 } as const;
/** How much of a failing bot's latest error `blockers` answers: its first line, cut to this. */
const BLOCKER_ERROR_CHARS = 120;
/**
 * A quoted span in an error's line, to the line's end when it isn't closed: a bot's end users' words can be in one (V8's
 * JSON.parse quotes its input: `Unexpected token 'm', "meet me at"... is not valid JSON`). An apostrophe inside a word
 * ("can't") opens none.
 */
const QUOTED = /"[^"]*(?:"|$)|`[^`]*(?:`|$)|(?<![\p{L}\p{N}])'[^']*(?:'|$)/gu;
/**
 * An error's first line for the team, and for the owner in an MCP client (src/api/mcp.ts get_bot): secrets removed and
 * cut short (`text`), quoted spans emptied, ids folded ("N", "X").
 */
export const errorLine = (error: string, text: (value: unknown, chars: number) => string = clip) =>
  text(error.split("\n")[0], BLOCKER_ERROR_CHARS).replace(QUOTED, "\"…\"").replace(/\d{6,}/g, "N").replace(/\b[0-9a-f]{12,}\b/gi, "X");
type BlockerKind = "budget" | "tool_errors" | "turn_errors" | "refusals" | "reports";

/**
 * Per outside person and UTC day, the last `days` UTC days (today's so far the last), the team's accounts left out: how
 * often camel-builder turned them away at their daily budget (builder_budget), its tool calls and replies failed for
 * them (builder_tool_error, builder_turn_error; the provider's refusals told apart as the watcher tells them,
 * src/app/refusal.ts), and the issue reports camel-builder sent for them or they sent themselves (Get help, kind help). A turn's error is read only to tell a refusal,
 * never answered. Events without a person (a tool error outside a chat), or whose person is gone, count nowhere.
 */
async function blockerEvents(db: Db, team: string[], days: number) {
  const since = `((${UTC_TODAY} - ($2::int - 1))::timestamp at time zone 'utc')`;
  const args = [team, days];
  const [span, counted, turns] = await Promise.all([
    db.query(`select to_char(d, 'YYYY-MM-DD') as day from generate_series(${UTC_TODAY} - ($1::int - 1), ${UTC_TODAY}, interval '1 day') d`, [days]),
    db.query(`
      with events as (
        select subject as person, 'budget' as kind, at from ops_events where kind = 'builder_budget' and at >= ${since}
        union all select detail->>'owner', 'tool_error', at from ops_events where kind = 'builder_tool_error' and at >= ${since}
        union all select owner, 'report', created_at from issue_reports where created_at >= ${since}
      )
      select e.person, u.name, e.kind, to_char(e.at at time zone 'utc', 'YYYY-MM-DD') as day, count(*)::int as n, max(e.at) as last_at
      from events e join users u on u.id = e.person where not ${TEAM_SQL("e.person")} group by 1, 2, 3, 4`, args),
    db.query(`
      select e.subject as person, u.name, to_char(e.at at time zone 'utc', 'YYYY-MM-DD') as day, e.at, e.detail->>'refusal' = 'true' as refusal, e.detail->>'error' as error
      from ops_events e join users u on u.id = e.subject
      where e.kind = 'builder_turn_error' and e.at >= ${since} and not ${TEAM_SQL("e.subject")}`, args),
  ]);

  const people = new Map<string, {
    id: string; name: string; budget: number; budget_days: number; tool_errors: number; turn_errors: number; refusals: number; reports: number;
    apps_need_token: number; apps_turned_off: number; last_at: string | null; app_refused_at: string | null;
  }>();
  const person = (id: string, name: string) => {
    const found = people.get(id) ?? {
      id, name, budget: 0, budget_days: 0, tool_errors: 0, turn_errors: 0, refusals: 0, reports: 0, apps_need_token: 0, apps_turned_off: 0, last_at: null, app_refused_at: null,
    };
    people.set(id, found);
    return found;
  };
  const byDay = new Map(span.rows.map(row => [row.day as string, { day: row.day as string, who: new Set<string>(), budget: 0, tool_errors: 0, turn_errors: 0, refusals: 0, reports: 0 }]));
  const add = (row: { person: string; name: string; day: string }, kind: BlockerKind, n: number, at: string | null) => {
    const entry = person(row.person, row.name);
    entry[kind] += n;
    if (kind === "budget") entry.budget_days++;
    entry.last_at = later(entry.last_at, at);
    const day = byDay.get(row.day);
    if (day) { day[kind] += n; day.who.add(row.person); }
  };
  const KINDS: Record<string, BlockerKind> = { budget: "budget", tool_error: "tool_errors", report: "reports" };
  for (const row of counted.rows) add(row, KINDS[row.kind], row.n, iso(row.last_at));
  for (const row of turns.rows) add(row, row.refusal === true || providerRefusal(row.error) ? "refusals" : "turn_errors", 1, iso(row.at));
  return {
    person,
    people: () => [...people.values()],
    days: () => [...byDay.values()].map(({ who, ...day }) => ({
      day: day.day, people: who.size, budget: day.budget, tool_errors: day.tool_errors, turn_errors: day.turn_errors, refusals: day.refusals, reports: day.reports,
    })),
  };
}
const later = (a: string | null, b: string | null) => (a && b ? (a > b ? a : b) : a ?? b);

/** What blocked outside builders each UTC day, the last `days` (`blockers` with `parts: days`): no people, no bots. */
export async function blockerDays(db: Db, team: string[], days: number) {
  return { days: (await blockerEvents(db, team, days)).days() };
}

/**
 * What stopped outside people building, the last `days` UTC days (today's so far the last), the team's accounts left
 * out: per person, the events `blockerEvents` counts and their own Discord apps that need a fix now, whenever that
 * began; each day's counts; and the outside bots failing a lot (FAILING_BOTS), with how many others failed too
 * (`bots_below`), and each one's most common reason for failing and its latest example of it: the line `errorLine`
 * keeps, through `text` (the team's tools pass `scrub`). ops_events are kept 14 days: `days` is 14 at most.
 */
export async function blockers(db: Db, team: string[], days: number, text: (value: unknown, chars: number) => string = clip) {
  const since = `((${UTC_TODAY} - ($2::int - 1))::timestamp at time zone 'utc')`;
  const [events, apps, bots] = await Promise.all([
    blockerEvents(db, team, days),
    db.query(`
      select a.owner as person, u.name, a.status, a.token_refused_at from discord_apps a join users u on u.id = a.owner
      where a.status in ('needs_token', 'disabled') and not ${TEAM_SQL("a.owner")}`, [team]),
    // The threshold before the cap, so a small broken bot isn't crowded out by busy ones failing now and then.
    db.query(`
      with failing as (
        select e.bot, count(*)::int as n, count(*) filter (where not e.ok)::int as failed, max(e.at) filter (where not e.ok) as last_failed
        from bot_events e join app_bots b using (bot)
        where e.at >= ${since} and not ${TEAM_SQL("b.owner")}
        group by e.bot having count(*) filter (where not e.ok) > 0
      ),
      broken as (select * from failing where failed >= $3 and failed::float / n >= $4::float),
      reasons as (
        select distinct on (g.bot) g.bot, g.reason, g.n, g.latest from (
          select e.bot, coalesce(e.reason, 'error') as reason, count(*)::int as n, max(e.id) as latest
          from bot_events e join broken using (bot) where not e.ok and e.at >= ${since} group by 1, 2
        ) g order by g.bot, g.n desc, g.latest desc
      ),
      counts as (select (select count(*)::int from failing) - (select count(*)::int from broken) as below)
      select c.below, r.* from counts c left join lateral (
        select k.bot, d.name, a.owner, u.name as owner_name, k.n, k.failed, k.last_failed, t.reason, t.n as reason_failed, x.error as example
        from broken k join app_bots a using (bot) left join discord_bots d using (bot) left join users u on u.id = a.owner
          left join reasons t using (bot) left join bot_events x on x.id = t.latest
        order by k.failed desc, k.failed::float / k.n desc, k.bot limit $5
      ) r on true
      order by r.failed desc nulls last, r.failed::float / r.n desc, r.bot`, [team, days, FAILING_BOTS.failed, FAILING_BOTS.share, FAILING_BOTS.most]),
  ]);
  for (const row of apps.rows) {
    const entry = events.person(row.person, row.name);
    if (row.status === "needs_token") entry.apps_need_token++;
    else entry.apps_turned_off++;
    entry.app_refused_at = later(entry.app_refused_at, iso(row.token_refused_at));
  }
  return {
    // Latest first; people with only an app to fix after, by when its token was refused.
    rows: events.people().sort((a, b) =>
      (b.last_at ?? "").localeCompare(a.last_at ?? "") || (b.app_refused_at ?? "").localeCompare(a.app_refused_at ?? "") || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    days: events.days(),
    bots: bots.rows.filter(row => row.bot).map(row => ({
      id: row.bot as string, name: row.name as string | null, owner: row.owner_name as string | null, owner_id: row.owner as string,
      events: row.n as number, failed: row.failed as number, last_failed_at: iso(row.last_failed),
      reason: row.reason as string | null, reason_failed: row.reason_failed as number | null, error: row.example ? errorLine(String(row.example), text) || null : null,
    })),
    bots_below: (bots.rows[0]?.below ?? 0) as number,
  };
}

/**
 * Bots in voice calls over the last `seconds` (voice_sessions_ended, voice_turns, bot_events' speech): per bot, its
 * calls ended (and how many failed: camelRun's `error` or `credentials`), their minutes and minutes of speech heard,
 * speech events, answers it said aloud and how soon (ms from the person stopping to its first audio: p50, p95; and how
 * many never played), and its calls live now. The totals across bots are in `total`.
 */
export async function voice(db: Db, seconds: number) {
  const [sessions, turns, heard, live] = await Promise.all([
    db.query(`
      select bot, count(*)::int as calls, count(*) filter (where reason in ('error', 'credentials'))::int as failed,
        round(sum(extract(epoch from ended_at - coalesce(started_at, ended_at))) / 60, 1)::float as minutes,
        round(sum(speech_seconds) / 60, 1)::float as speech_minutes, round(sum(cost_usd), 4)::float as cost_usd,
        jsonb_object_agg(reason_key, n) as reasons
      from (select *, coalesce(reason, 'unknown') as reason_key, count(*) over (partition by bot, coalesce(reason, 'unknown')) as n from voice_sessions_ended where ended_at > now() - make_interval(secs => $1)) s
      group by bot`, [seconds]),
    db.query(`
      select bot, count(*)::int as answers, count(*) filter (where first_audio_at is null and asked_at < now() - interval '1 minute')::int as unplayed,
        percentile_cont(0.5) within group (order by extract(epoch from first_audio_at - speech_end_at) * 1000) filter (where first_audio_at is not null) as p50,
        percentile_cont(0.95) within group (order by extract(epoch from first_audio_at - speech_end_at) * 1000) filter (where first_audio_at is not null) as p95
      from voice_turns where asked_at > now() - make_interval(secs => $1) group by bot`, [seconds]),
    db.query("select bot, count(*)::int as speech from bot_events where kind = 'speech' and at > now() - make_interval(secs => $1) group by bot", [seconds]),
    db.query("select bot, count(*)::int as live from voice_calls where state = 'live' group by bot"),
  ]);
  // Calls whose cost could not be charged or whose row could not be written as they ended (ops_events
  // voice_settlement_failed, src/app/voice-v2/spend.ts): a money path, so the newest 20 with their words.
  const { rows: failures } = await db.query<{ bot: string; step: string; session: string | null; error: string | null; at: Date; n: number }>(`
    select subject as bot, detail->>'step' as step, detail->>'session' as session, detail->>'error' as error, at,
      count(*) over ()::int as n
    from ops_events where kind = 'voice_settlement_failed' and at > now() - make_interval(secs => $1)
    order by id desc limit 20`, [seconds]);
  const bots = new Set([...sessions.rows, ...turns.rows, ...heard.rows, ...live.rows].map(row => row.bot as string));
  const names = new Map((await db.query("select bot, name from discord_bots where bot = any($1)", [[...bots]])).rows.map(row => [row.bot as string, row.name as string]));
  const by = <T extends { bot: string }>(rows: T[]) => new Map(rows.map(row => [row.bot, row]));
  const [s, t, h, l] = [by(sessions.rows), by(turns.rows), by(heard.rows), by(live.rows)];
  const ms = (value: unknown) => value === null || value === undefined ? null : Math.round(Number(value));
  const rows = [...bots].map(bot => ({
    bot, name: names.get(bot) ?? null, live: l.get(bot)?.live ?? 0,
    calls: s.get(bot)?.calls ?? 0, failed: s.get(bot)?.failed ?? 0, reasons: s.get(bot)?.reasons ?? {},
    minutes: s.get(bot)?.minutes ?? 0, speech_minutes: s.get(bot)?.speech_minutes ?? 0, cost_usd: s.get(bot)?.cost_usd ?? 0,
    speech_events: h.get(bot)?.speech ?? 0, answers: t.get(bot)?.answers ?? 0, unplayed: t.get(bot)?.unplayed ?? 0,
    latency_p50_ms: ms(t.get(bot)?.p50), latency_p95_ms: ms(t.get(bot)?.p95),
  })).sort((a, b) => b.calls - a.calls || b.answers - a.answers);
  const { rows: [all] } = await db.query(`
    select count(*)::int as answers,
      percentile_cont(0.5) within group (order by extract(epoch from first_audio_at - speech_end_at) * 1000) filter (where first_audio_at is not null) as p50,
      percentile_cont(0.95) within group (order by extract(epoch from first_audio_at - speech_end_at) * 1000) filter (where first_audio_at is not null) as p95
    from voice_turns where asked_at > now() - make_interval(secs => $1)`, [seconds]);
  // Released versions that listen, and the voice APIs their code and manifest use (realtime voice removed say,
  // converse, voiceReplies, speechEvents and followUpSeconds on 2026-10-19).
  const { rows: uses } = await db.query<{
    bot: string;
    name: string | null;
    speak: boolean;
    speech: boolean;
    blob_key: string | null;
    script: string | null;
    removed_keys: string[];
  }>(`
    select r.bot, d.name, (v.manifest->>'speak') = 'true' as speak, 'speech' = any(coalesce(v.handlers, '{}')) as speech,
      v.blob_key, v.script,
      array_remove(array[case when v.manifest ? 'voiceReplies' then 'voiceReplies' end, case when v.manifest ? 'speechEvents' then 'speechEvents' end,
        case when v.manifest ? 'followUpSeconds' then 'followUpSeconds' end], null) as removed_keys
    from bot_releases r join bot_versions v using (bot, version) left join discord_bots d on d.bot = r.bot
    where (v.manifest->>'listen') = 'true' order by r.released_at desc`);
  const objects = getVersionBlobStore(db);
  const listening = await Promise.all(uses.map(async row => {
    const script = row.script != null || row.blob_key
      ? (await loadVersionBlob(objects, row)).script
      : "";
    return {
      bot: row.bot,
      name: row.name,
      speak: row.speak,
      speech: row.speech,
      say: /voice\.say\(/.test(script),
      converse: /voice\.converse\(/.test(script),
      stop: /voice\.stop\(/.test(script),
      removedKeys: row.removed_keys,
    };
  }));
  const sum = (key: "live" | "calls" | "failed" | "minutes" | "speech_minutes" | "speech_events") => Math.round(rows.reduce((total, row) => total + row[key], 0) * 10) / 10;
  return {
    total: { bots: rows.length, live: sum("live"), calls: sum("calls"), failed: sum("failed"), minutes: sum("minutes"), speech_minutes: sum("speech_minutes"), speech_events: sum("speech_events"), answers: all.answers, latency_p50_ms: ms(all.p50), latency_p95_ms: ms(all.p95), settlement_failures: failures[0]?.n ?? 0 },
    bots: rows,
    settlement_failures: failures.map(row => ({ bot: row.bot, step: row.step, session: row.session, error: row.error, at: iso(row.at) })),
    listening,
  };
}

/** Announcement results survive ops_events' retention. Page adoption counts people, even if they made several pages. */
export async function announcements(db: Db, team: string[], includeTeam = false) {
  const { rows } = await db.query(`
    with shown as (
      select a.*,
        case when a.announcement = $3 then exists (
          select 1 from app_bots b where b.owner = a.user_id
            and b.page_made_at >= a.shown_at and b.page_made_at < a.shown_at + interval '7 days'
        ) end as made_page
      from user_announcements a where ($2 or not ${TEAM_SQL("a.user_id")}))
    select announcement, count(*)::int as shown,
      count(*) filter (where closed = 'tried')::int as tried,
      count(*) filter (where closed = 'dismissed')::int as dismissed,
      count(*) filter (where closed is null)::int as open,
      min(shown_at) as first_shown, max(shown_at) as last_shown,
      case when announcement = $3 then count(*) filter (where made_page)::int end as made_page_7d,
      case when announcement = $3 then count(*) filter (where made_page and shown_at <= now() - interval '7 days')::int end as made_page_7d_full,
      case when announcement = $3 then round(100.0 * count(*) filter (where made_page and shown_at <= now() - interval '7 days')
        / nullif(count(*) filter (where shown_at <= now() - interval '7 days'), 0), 1)::float8 end as made_page_7d_pct,
      case when announcement = $3 then count(*) filter (where shown_at <= now() - interval '7 days')::int end as full_window
    from shown group by announcement order by announcement`, [team, includeTeam, DASHBOARDS_ANNOUNCEMENT]);
  return rows;
}

/** Template-page assignments and their first seven days. Daily counters use the start's UTC day and six after. */
export async function templateStarts(db: Db, team: string[], days = 30, includeTeam = false) {
  const { rows } = await db.query(`
    with starts as (
      select s.*, (s.created_at at time zone 'utc')::date as day,
        u.created_at >= s.created_at - interval '1 day' and u.created_at <= s.created_at as new_account,
        case when s.arm = 'template' then s.bot else (
          select b.bot from app_bots b where b.owner = s.owner
            and b.created_at >= s.created_at and b.created_at < s.created_at + interval '1 day'
          order by b.created_at, b.bot limit 1) end as made_bot
      from template_starts s join users u on u.id = s.owner
      where s.created_at >= now() - make_interval(days => $2) and ($3 or not ${TEAM_SQL("s.owner")})),
    measured as (
      select s.*,
        exists (select 1 from bot_versions v where v.bot = s.made_bot) as published,
        exists (select 1 from discord_bindings g where g.bot = s.made_bot) as in_server,
        exists (select 1 from bot_events e where e.bot = s.made_bot and e.id between r.lo and r.hi
          and e.at >= s.created_at and e.at < s.created_at + interval '7 days'
          and e.user_id <> s.owner and ${USAGE_SQL("e")} = 'used') as others,
        (select coalesce(sum(d.messages), 0) from builder_daily d
          where d.owner = s.owner and d.day >= s.day and d.day < s.day + 7) as messages,
        (select count(*) from user_days d where d.owner = s.owner and d.day >= s.day and d.day < s.day + 7) >= 2 as active
      from starts s cross join lateral (select
        (select id from bot_events where at >= s.created_at - interval '1 minute' order by at limit 1) as lo,
        (select id from bot_events where at < s.created_at + interval '7 days 1 minute' order by at desc limit 1) as hi) r)
    select a.arm, count(m.id)::int as starts, count(distinct m.owner)::int as people,
      count(distinct m.owner) filter (where m.new_account)::int as new_accounts,
      count(distinct m.made_bot)::int as bots_made,
      count(distinct m.made_bot) filter (where m.published)::int as published,
      count(distinct m.made_bot) filter (where m.in_server)::int as in_server,
      count(distinct m.made_bot) filter (where m.others)::int as used_by_others_7d,
      percentile_cont(0.5) within group (order by m.messages) as builder_messages_7d,
      count(distinct m.owner) filter (where m.active)::int as active_2_days,
      case when a.arm = 'template' then coalesce((select jsonb_object_agg(c.answer, c.n) from (
        select answer, count(*)::int as n from starts where arm = 'template' and answer is not null group by answer) c), '{}'::jsonb) end as answers
    from (values ('template'), ('control')) a(arm) left join measured m on m.arm = a.arm
    group by a.arm order by a.arm desc`, [team, days, includeTeam]);
  return rows;
}

/**
 * The first-real-users test (src/api/first-users.ts, migrations/118): per arm, its owners outside the team, their bots'
 * first go-lives, the hello offered (shown) and what came of it, and the deciding metric: bots used by someone other
 * than their owner within 7 days of first going live, of those live 7 days or more, by bot and by owner. "Used by
 * someone other than its owner" is `usedByOthers`' rule (the bots tool's people_reached_others_7d): a visible use,
 * USAGE_SQL's 'used', by another Discord user; the 7 days run from this go-live (its first channel), not its first
 * version. A deleted bot's events go with it, so it reads as not used by others: `deleted` counts them.
 *
 * Each bot's events are read through bot_events_bot (bot, id) over its 7 days' ids alone, as usedByOthers reads them:
 * the first and last event id of that span, through bot_events_at, a minute wider each side (ids follow `at` closely,
 * not exactly), and `at` still decides.
 */
export async function firstUsers(db: Db, team: string[]) {
  const { rows } = await db.query(`
    with lives as (
      select l.*, not exists (select 1 from app_bots b where b.bot = l.bot) as deleted
      from bot_go_lives l where not l.prior and l.arm is not null and not ${TEAM_SQL("l.owner")}),
    bots as (
      select l.bot, l.owner, l.arm, l.deleted, l.hello_via, l.offered_at, l.posted_at, l.copied_at, l.dismissed_at, l.live_at < now() - interval '7 days' as matured,
        exists (select 1 from bot_events e where e.bot = l.bot and e.id between r.lo and r.hi and e.at >= l.live_at and e.at < l.live_at + interval '7 days'
          and e.user_id <> l.owner and ${USAGE_SQL("e")} = 'used') as others,
        f.sent as follow_up, f.answer as follow_up_answer, f.sent_at as follow_up_at, u.sent as first_user, coalesce(f.answer = 'stopped' or u.answer = 'stopped', false) as stopped
      from lives l cross join lateral (select
        (select id from bot_events where at >= l.live_at - interval '1 minute' order by at limit 1) as lo,
        (select id from bot_events where at < l.live_at + interval '7 days 1 minute' order by at desc limit 1) as hi) r
        left join lateral (select bool_or(n.result = 'sent') as sent, max(n.answer) as answer, min(n.at) filter (where n.result = 'sent') as sent_at from first_user_notices n where n.bot = l.bot and n.kind = 'follow_up') f on true
        left join lateral (select bool_or(n.result = 'sent') as sent, max(n.answer) as answer from first_user_notices n where n.bot = l.bot and n.kind = 'first_user') u on true)
    select a.arm,
      (select count(*)::int from first_users_owners o where o.arm = a.arm and not ${TEAM_SQL("o.user_id")}) as owners,
      count(b.bot)::int as bots,
      count(b.bot) filter (where b.deleted)::int as deleted,
      count(b.offered_at)::int as offers,
      count(b.offered_at) filter (where b.hello_via = 'builder')::int as offers_builder,
      count(b.offered_at) filter (where b.hello_via = 'elsewhere')::int as offers_elsewhere,
      count(b.posted_at) filter (where b.offered_at is not null)::int as posted,
      count(b.copied_at) filter (where b.offered_at is not null)::int as copied,
      count(b.dismissed_at) filter (where b.offered_at is not null)::int as dismissed,
      count(b.bot) filter (where b.matured)::int as bots_7d,
      count(b.bot) filter (where b.matured and b.others)::int as used_by_others_7d,
      round(100.0 * count(b.bot) filter (where b.matured and b.others) / nullif(count(b.bot) filter (where b.matured), 0), 1)::float as used_by_others_7d_pct,
      count(distinct b.owner) filter (where b.matured)::int as owners_7d,
      count(distinct b.owner) filter (where b.matured and b.others)::int as owners_used_by_others_7d,
      count(b.bot) filter (where b.others)::int as used_by_others_so_far,
      count(b.bot) filter (where b.follow_up)::int as follow_ups,
      count(b.bot) filter (where b.follow_up and (b.follow_up_answer = 'posted' or b.posted_at > b.follow_up_at))::int as follow_up_posted,
      count(b.bot) filter (where b.first_user)::int as first_user_notices,
      count(b.bot) filter (where b.stopped)::int as tips_stopped
    from (values ('test'), ('control')) as a (arm) left join bots b on b.arm = a.arm
    group by a.arm order by a.arm desc`, [team]);
  return rows;
}

/**
 * What happened in people's DMs with the shared app (dm_counts, src/discord/dm-counts.ts DM_KINDS): rows of UTC day,
 * kind and count over the last `days` UTC days, today's so far included, oldest first (a day or kind with none has no
 * row), and each kind's total over them. Counts only.
 */
export async function dms(db: Db, days: number) {
  const { rows } = await db.query(`
    select to_char(day, 'YYYY-MM-DD') as day, kind, count from dm_counts
    where day > (now() at time zone 'utc')::date - $1::int order by day, kind`, [days]);
  const counted = rows.map(row => ({ day: row.day as string, kind: row.kind as string, count: Number(row.count) }));
  const totals: Record<string, number> = {};
  for (const row of counted) totals[row.kind] = (totals[row.kind] ?? 0) + row.count;
  return { rows: counted, totals };
}

/**
 * Test channels that copy a server (test_server_counts, src/app/test-server-counts.ts): UTC days, today's so far
 * included, oldest first; each kind's counts and distinct owners and bots over the window. The team is left out
 * unless included. People who ran tests themselves are counted apart, once per day and once over the window.
 */
export async function testServers(db: Db, team: string[], days: number, includeTeam = false) {
  const window = `from test_server_counts where day > (now() at time zone 'utc')::date - $2::int
    and ($3::boolean or not ${TEAM_SQL("owner")})`;
  const counts = `sum(n) as n, coalesce(sum(n) filter (where actor = 'person'), 0) as person,
    coalesce(sum(n) filter (where actor = 'builder'), 0) as builder,
    count(distinct owner) as owners, count(distinct bot) as bots`;
  const people = `count(distinct owner) filter (where kind in ('run_copy_picked', 'run_copy_auto')) as on_copy,
    count(distinct owner) filter (where kind in ('run_made_up', 'run_gone', 'run_failed', 'run_not_manager')) as on_made_up,
    count(distinct owner) as ran`;
  const args = [team, days, includeTeam];
  const [daily, total, dailyPeople, totalPeople] = await Promise.all([
    db.query(`select to_char(day, 'YYYY-MM-DD') as day, kind, ${counts} ${window} group by day, kind order by day, kind`, args),
    db.query(`select kind, ${counts} ${window} group by kind order by kind`, args),
    db.query(`select to_char(day, 'YYYY-MM-DD') as day, ${people} ${window}
      and actor = 'person' and starts_with(kind, 'run_') group by day order by day`, args),
    db.query(`select ${people} ${window} and actor = 'person' and starts_with(kind, 'run_')`, args),
  ]);
  const countOf = (row: Record<string, unknown>) => ({ n: Number(row.n), person: Number(row.person), builder: Number(row.builder), owners: Number(row.owners), bots: Number(row.bots) });
  const peopleOf = (row: Record<string, unknown>) => ({ on_copy: Number(row.on_copy), on_made_up: Number(row.on_made_up), ran: Number(row.ran) });
  return {
    rows: daily.rows.map(row => ({ day: row.day as string, kind: row.kind as string, ...countOf(row) })),
    totals: Object.fromEntries(total.rows.map(row => [row.kind as string, countOf(row)])),
    people: { rows: dailyPeople.rows.map(row => ({ day: row.day as string, ...peopleOf(row) })), totals: peopleOf(totalPeople.rows[0]) },
  };
}

/**
 * The front door (front_door_days, src/api/front-door.ts; bots.camelai.com/ signed out) by UTC day over the last `days`
 * UTC days, today's so far included, oldest first. `views` and `sign_ins` are new visits' (direct, ref and referrer),
 * with `sign_in_rate` (sign-ins per view); each source's views and sign-ins beside them, retries (back from a sign-in
 * that didn't finish) among them but in no total; and the day's direct sign-ups outside the team (signed in with
 * Discord, with no ref and not made through an MCP client's sign-in, SIGNUP_SOURCE_SQL: an account made by DMing camelBot has no username until its first sign-in, and isn't one). Only
 * days with a count have a row (none before counting began); `totals` sums the same over them.
 */
export async function frontDoorDaily(db: Db, team: string[], days: number) {
  const [{ rows: counts }, { rows: signups }] = await Promise.all([
    db.query(`
      select to_char(day, 'YYYY-MM-DD') as day, event, source, count from front_door_days
      where day > (now() at time zone 'utc')::date - $1::int order by day`, [days]),
    db.query(`
      select to_char((u.created_at at time zone 'UTC')::date, 'YYYY-MM-DD') as day, count(*)::int as direct from users u
      where (u.created_at at time zone 'UTC')::date > (now() at time zone 'utc')::date - $2::int
        and ${SIGNUP_SOURCE_SQL("u")} = 'direct' and u.username is not null and not ${TEAM_SQL("u.id")}
      group by 1`, [team, days]),
  ]);
  type Counts = Record<`${"direct" | "ref" | "referrer" | "retry"}_${"views" | "sign_ins"}`, number>;
  const empty = (): Counts => ({ direct_views: 0, direct_sign_ins: 0, ref_views: 0, ref_sign_ins: 0, referrer_views: 0, referrer_sign_ins: 0, retry_views: 0, retry_sign_ins: 0 });
  const byDay = new Map<string, Counts>();
  for (const row of counts) {
    const key = `${row.source}_${row.event === "view" ? "views" : "sign_ins"}` as keyof Counts;
    if (!(key in empty())) continue;
    const day = byDay.get(row.day) ?? empty();
    day[key] += Number(row.count);
    byDay.set(row.day, day);
  }
  const shaped = (counted: Counts, directSignups: number) => {
    const views = counted.direct_views + counted.ref_views + counted.referrer_views;
    const signIns = counted.direct_sign_ins + counted.ref_sign_ins + counted.referrer_sign_ins;
    return { views, sign_ins: signIns, sign_in_rate: views ? Math.round((signIns / views) * 1000) / 1000 : null, ...counted, direct_signups: directSignups };
  };
  const direct = new Map(signups.map(row => [row.day as string, row.direct as number]));
  const rows = [...byDay].map(([day, counted]) => ({ day, ...shaped(counted, direct.get(day) ?? 0) }));
  const sum = empty();
  for (const counted of byDay.values()) for (const key of Object.keys(sum) as Array<keyof Counts>) sum[key] += counted[key];
  return { rows, totals: shaped(sum, rows.reduce((total, row) => total + row.direct_signups, 0)) };
}
