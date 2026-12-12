import { CAPACITY_REFUSAL } from "../shared/tiers.ts";
import { healExample } from "./heal-verdict.ts";
import type { Db } from "../db.ts";
import type { BotEvent, Json } from "../types.ts";
import { providerRefusal } from "../app/refusal.ts";
import { clip, redactSecrets } from "./events.ts";
import { ERROR_KIND_SQL, TEAM_SQL } from "./queries.ts";

/**
 * Self-healing bots, phase 0 (docs/operations/self-heal.md): what a later fixer needs, and nothing that changes a bot
 * yet.
 *
 * - `capturePayload`: the event a handler received, kept with every failed event and a sample of successful ones
 *   (bot_event_payloads, written by Dispatcher.record), so a fix can be replayed against both.
 * - `classifyFailure`: whether a failure is one a change to the bot's code could fix, and of which kind.
 * - `healCandidates`: what an attempt would be made on now, and why not when not (`scripts/ops.ts heal --dry`).
 */

/** How long captured payloads are kept: a failed event's, for a fix to reproduce it. */
export const PAYLOAD_RETENTION_DAYS = 3;
/**
 * A successful message's (or edit's, or presence event's) payload, a sample holding what someone said that nothing failed on, is kept a day
 * (docs/operations/data-handling.md). It stays in the sample, not stripped of its text: a message handler's replay
 * without its content would check nothing, and a fix is attempted within hours of its failures (HEAL_RULES).
 */
export const MESSAGE_SAMPLE_RETENTION_HOURS = 24;
/** The kinds whose payload is what someone wrote: message content, and a custom status (a presence event's). */
export const MESSAGE_KINDS = ["message", "messageEdited", "presence"] as const;
/** Successful events kept per bot, kind and name a UTC day: the regression check's sample. */
export const SUCCESS_SAMPLE_PER_DAY = 2;

/** Bounds on a captured payload: each string, each array and object, the depth, and the whole as JSON. */
const LIMITS = { chars: 2_000, items: 50, depth: 8, bytes: 32_000 } as const;

/**
 * The event as its handler received it (BotVisibleEvent), fit to keep: without the interaction's token, the delivery
 * or an alarm's claim; an attachment as its metadata (id, name, type, size, a voice message's length), never its URL
 * (signed on Discord's CDN) or bytes; every string scrubbed of tokens, emails and keys (`redactSecrets`) and cut to
 * 2,000 characters; at most 50 items an array or object and 8 levels deep. Over 32 KB as JSON, only what identifies
 * it is kept (`truncated`).
 */
export function capturePayload(event: BotEvent): Json {
  if (event.kind === "webhook") return { kind: event.kind, bot: event.bot, name: event.name, at: event.at, truncated: true };
  // A page call's args are a viewer's input: never kept (docs/design/pages.md §7).
  if (event.kind === "page") return { kind: event.kind, bot: event.bot, op: event.op, name: event.name, at: event.at, rights: event.call.rights };
  const visible: Record<string, unknown> = { ...event };
  delete visible.delivery;
  delete visible.claim;
  if ("interaction" in event) visible.interaction = { id: event.interaction.id, ...(event.interaction.ephemeral ? { ephemeral: true } : {}) };
  const kept = scrubJson(visible, 0);
  const size = Buffer.byteLength(JSON.stringify(kept));
  if (size <= LIMITS.bytes) return kept;
  return { kind: event.kind, bot: event.bot, at: event.at, truncated: size };
}

const isAttachment = (value: Record<string, unknown>) =>
  typeof value.url === "string" && typeof value.id === "string" && typeof value.name === "string" && typeof value.size === "number";

function scrubJson(value: unknown, depth: number): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const text = redactSecrets(value.length > LIMITS.chars + 512 ? value.slice(0, LIMITS.chars + 512) : value);
    return text.length > LIMITS.chars ? `${text.slice(0, LIMITS.chars)}…` : text;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= LIMITS.depth) return "[too deep]";
  if (Array.isArray(value)) return value.slice(0, LIMITS.items).map(item => scrubJson(item, depth + 1));
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    const attachment = isAttachment(object);
    const out: Record<string, Json> = {};
    for (const [key, item] of Object.entries(object).slice(0, LIMITS.items)) {
      if (attachment && (key === "url" || key === "proxyUrl")) continue;
      if (item === undefined) continue;
      out[key] = scrubJson(item, depth + 1);
    }
    return out;
  }
  return null;
}

/**
 * Which failures a change to the bot's code could fix (the memo's section 2):
 * - validation: the host refused what the code asked for (a message's shape: `ephemeral` outside a reply, an emoji in a
 *   layout). Replay reproduces it exactly.
 * - ai_timeout: the event ran past its 30 s while `ctx.ai` was still running. Replay reproduces it roughly.
 * - placement: the code used a channel or thread the host doesn't allow there (a thread inside a thread,
 *   fetchMessages outside its channels, a channel it isn't added to). Replay doesn't reproduce it yet.
 * - state: it depends on what the event or the bot's data held (an exception, SQL, CPU or memory, the AI's output).
 *   Missing SQL schema is attempted from phase 1 because replay uses a copy of that data.
 * - not_fixable: ours, Discord's, or a setting: permissions, the AI budget, the provider's filter, the runtime (host).
 */
export type FixClass = "validation" | "ai_timeout" | "placement" | "state" | "not_fixable";

export interface FailureClass { class: FixClass; kind: string }

/** Whole classes attempted from phase 1; `attempted` also admits missing SQL schema within state. */
export const ATTEMPTED_CLASSES: ReadonlySet<FixClass> = new Set(["validation", "ai_timeout"]);

/** Only missing schema is reproducible from a database copy; other state/SQL failures still wait. Keep it a
 * separate kind so merging candidates cannot admit a constraint or syntax error alongside a missing table. */
export const attempted = (found: FailureClass) => ATTEMPTED_CLASSES.has(found.class) || kindKey(found) === "state:sql_schema";

/** Dashboard review also covers adult content and reviewer instructions, neither of which establishes abuse.
 * Gate healing on the profiler's explicit abuse reasons, not that broad flag or a provider's refusal to profile. */
const ABUSE_REASONS = new Set(["mass_damage", "fake_accounts", "steals_logins", "spam", "harassment", "scam"]);

/** In order: the first that matches decides. `reason` is bot_events.reason, `error` its text. */
const RULES: Array<[FailureClass, (reason: string, error: string) => boolean]> = [
  [{ class: "not_fixable", kind: "capacity" }, (_, error) => CAPACITY_REFUSAL.test(error)],
  [{ class: "not_fixable", kind: "host" }, reason => reason === "host"],
  [{ class: "not_fixable", kind: "discord_permissions" }, (_, error) => /\(50013\)|Missing Permissions|lacks the .{1,60} permission/.test(error)],
  [{ class: "not_fixable", kind: "ai_budget" }, (_, error) => /used (?:today's|this month's) (?:AI budget|free AI)|used all their AI credits|daily AI budget/i.test(error)],
  [{ class: "not_fixable", kind: "content_filter" }, (_, error) => /\bcontent_filter\b/.test(error) || providerRefusal(error)],
  [{ class: "not_fixable", kind: "rate_limited" }, (_, error) => /rate.?limit/i.test(error)],
  [{ class: "not_fixable", kind: "discord_timeout" }, (_, error) => /Discord .{0,200} timed out after \d+ ?ms/.test(error)],
  [{ class: "not_fixable", kind: "not_in_server" }, (_, error) => /only in servers it is added to/.test(error)],
  [{ class: "not_fixable", kind: "not_saved" }, (_, error) => /^The event's writes were not saved/.test(error) && !/SQLITE|constraint|syntax/i.test(error)],
  [{ class: "ai_timeout", kind: "ai_wall" }, (reason, error) => reason === "wall" && /while (?:[\w.]+, )*ai\b.{0,40} still running/.test(error)],
  [{ class: "state", kind: "wall" }, reason => reason === "wall"],
  [{ class: "state", kind: "cpu" }, reason => reason === "cpu"],
  [{ class: "state", kind: "memory" }, reason => reason === "memory"],
  [{ class: "validation", kind: "ephemeral" }, (_, error) => /ephemeral is only for replies/.test(error)],
  [{ class: "validation", kind: "emoji" }, (_, error) => /emoji must be a unicode emoji/.test(error)],
  [{ class: "validation", kind: "invalid_message" }, (_, error) => /^(?:\w*Error: )?invalid (?:message|modal|components?|layout|embed)\b/i.test(error)],
  [{ class: "placement", kind: "thread_in_thread" }, (_, error) => /makes threads in its own channels .{0,40}not in a thread/.test(error)],
  [{ class: "placement", kind: "fetch_messages" }, (_, error) => /fetchMessages reads the bot's own channels/.test(error)],
  [{ class: "placement", kind: "not_added" }, (_, error) => /isn't added to channel \d+/.test(error)],
  [{ class: "state", kind: "ai_output" }, (_, error) => /without calling final_output|has no output in its schema/.test(error)],
  [{ class: "not_fixable", kind: "ai_failed" }, (_, error) => /The AI run failed/.test(error)],
  // Discord refusing what the host passed on (a 4xx the host has no words of its own for), or failing (5xx).
  [{ class: "not_fixable", kind: "discord_5xx" }, (_, error) => /Discord .{0,200} failed: 5\d\d/.test(error)],
  [{ class: "not_fixable", kind: "discord_4xx" }, (_, error) => /Discord .{0,200} failed: 4\d\d|Discord refused it:/.test(error)],
  [{ class: "state", kind: "sql_schema" }, (_, error) => /^(?:(?:\w*Error|SQLITE_ERROR):\s*)*(?:no such (?:table|column): .+|table .+ has no column named .+)$/i.test(error.split("\n")[0].trim())],
  [{ class: "state", kind: "sql" }, (_, error) => /SQLITE_|no such (?:table|column)|constraint failed|syntax error/i.test(error)],
  [{ class: "state", kind: "exception" }, reason => reason === "code"],
];

/** A failed event's class and kind, from its reason and error text (bot_events). A pure function. */
export function classifyFailure(reason: string | null | undefined, error: string | null | undefined): FailureClass {
  const r = reason ?? "", text = error ?? "";
  for (const [found, matches] of RULES) if (matches(r, text)) return found;
  return { class: "not_fixable", kind: "unknown" };
}

/** `class:kind`, as candidates and the audit name an error kind. */
export const kindKey = (found: FailureClass) => `${found.class}:${found.kind}`;

/** Remove payloads past their retention (a successful message's sooner). */
export async function prunePayloads(db: Db): Promise<void> {
  await db.query(`delete from bot_event_payloads where at < now() - interval '${PAYLOAD_RETENTION_DAYS} days'
    or (ok and kind = any($1) and at < now() - interval '${MESSAGE_SAMPLE_RETENTION_HOURS} hours')`, [MESSAGE_KINDS]);
}

/** Remove self-healing attempts past their retention (src/ops/heal-verdict.ts HEAL_LIMITS.keepDays). */
export async function pruneHealAttempts(db: Db, keepDays = 30): Promise<void> {
  await db.query(`delete from heal_attempts where started_at < now() - make_interval(days => $1)`, [keepDays]);
}

/** The thresholds an attempt waits for (the memo's section 3 and 4). */
export const HEAL_RULES = Object.freeze({
  /** No builder activity on the bot (messages, saves, previews, publishes, its worker) for this long. */
  idleMin: 30,
  /** A moderation breaker tripped this recently rules a bot out. */
  breakerDays: 7,
  /** Failures of one kind before it's worth an attempt. */
  minFailures: 2,
});

export interface HealCandidate {
  bot: string;
  name: string | null;
  owner: string | null;
  ownerName: string | null;
  /** `class:kind` (classifyFailure). */
  kind: string;
  class: FixClass;
  version: number;
  liveVersion: number | null;
  count: number;
  /** The events' payloads captured (bot_event_payloads), of `count`. */
  captured: number;
  firstAt?: string;
  lastAt: string;
  example: string;
  /** Minutes since the owner or their camel-builder last touched the bot; null when never. */
  ownerIdleMin: number | null;
  eligible: boolean;
  /** Why not, when not eligible; empty when it is. */
  reasons: string[];
  eventIds: string[];
}

/**
 * What a self-healing attempt would be made on now, and why not when not: failed events since `seconds` ago grouped
 * by bot, version and error kind (classifyFailure). Nothing is attempted or written. `team`: the team's Discord user
 * ids (OPS_MCP_USERS), whose bots are never attempted.
 */
export async function healCandidates(db: Db, seconds: number, team: string[] = []): Promise<{ since: string; rules: typeof HEAL_RULES; candidates: HealCandidate[]; payloads: { failed: number; sampled: number } }> {
  const { rows: groups } = await db.query(`
    select e.bot, e.version, coalesce(e.reason, 'error') as reason, ${ERROR_KIND_SQL("e.error")} as error_kind, count(*)::int as n,
      count(p.event_id)::int as captured, min(e.at) as first_at, max(e.at) as last_at, (array_agg(e.error order by e.id desc))[1] as example,
      (array_agg(e.id::text order by e.id desc))[1:20] as ids
    from bot_events e left join bot_event_payloads p on p.event_id = e.id
    where not e.ok and e.at > now() - make_interval(secs => $1)
    group by 1, 2, 3, 4 order by n desc limit 2000`, [seconds]);
  // Groups of one bot, version and class:kind merge (their texts differ only in ids the SQL didn't fold).
  const merged = new Map<string, { bot: string; version: number; found: FailureClass; count: number; captured: number; firstAt: Date; lastAt: Date; example: string; ids: string[] }>();
  for (const row of groups) {
    const found = classifyFailure(row.reason, row.example);
    const key = `${row.bot}\n${row.version}\n${kindKey(found)}`;
    const entry = merged.get(key);
    if (!entry) {
      merged.set(key, { bot: row.bot, version: row.version, found, count: row.n, captured: row.captured, firstAt: row.first_at, lastAt: row.last_at, example: row.example ?? row.reason, ids: row.ids });
      continue;
    }
    entry.count += row.n;
    entry.captured += row.captured;
    if (row.first_at < entry.firstAt) entry.firstAt = row.first_at;
    if (row.last_at > entry.lastAt) entry.lastAt = row.last_at;
    entry.ids = [...entry.ids, ...row.ids].slice(0, 20);
  }
  const bots = [...new Set([...merged.values()].map(entry => entry.bot))];
  const facts = bots.length ? (await db.query(`
    with target as materialized (
      select x.bot, b.bot is not null as exists, b.owner, coalesce(b.paused, false) as paused, b.updated_at, b.saved_at
      from unnest($2::text[]) as x(bot)
      left join app_bots b on b.bot = x.bot
    ),
    owners as materialized (
      select distinct owner from target where owner is not null
    ),
    breakers as (
      select bot, max(tripped_at) as tripped_at from moderation_breakers where bot = any($2::text[]) group by bot
    ),
    previews as (
      select bot, max(at) as last_at from preview_runs where bot = any($2::text[]) group by bot
    ),
    versions as (
      select bot, max(created_at) as last_at from bot_versions where bot = any($2::text[]) group by bot
    ),
    sends as (
      select owner, max(at) as last_at from builder_sends where owner in (select owner from owners) group by owner
    ),
    refusals as (
      select distinct o.subject as owner from ops_events o
      where o.kind = 'builder_turn_error' and o.subject in (select owner from owners) and (o.detail->>'refusal')::boolean
    )
    select t.bot, d.name, t.exists, t.owner, u.name as owner_name, t.paused,
      coalesce(${TEAM_SQL("t.owner")}, false) as team, r.version as live_version, i.risk_reasons,
      m.tripped_at as breaker_at,
      (rf.owner is not null) as refusals,
      greatest(t.updated_at, t.saved_at, p.last_at, v.last_at, s.last_at) as touched_at
    from target t
    left join discord_bots d on d.bot = t.bot left join users u on u.id = t.owner
    left join bot_releases r on r.bot = t.bot left join bot_insights i on i.bot = t.bot
    left join breakers m on m.bot = t.bot
    left join previews p on p.bot = t.bot left join versions v on v.bot = t.bot
    left join sends s on s.owner = t.owner left join refusals rf on rf.owner = t.owner`, [team, bots])).rows : [];
  const factOf = new Map(facts.map(row => [row.bot as string, row]));
  const now = Date.now();
  const candidates: HealCandidate[] = [...merged.values()].map(entry => {
    const fact = factOf.get(entry.bot) ?? {};
    const reasons: string[] = [];
    if (!attempted(entry.found)) reasons.push(entry.found.class === "not_fixable" ? "not fixable by code" : `${entry.found.class}: not attempted yet`);
    if (!fact.exists) reasons.push("bot deleted");
    if (fact.paused) reasons.push("paused");
    if (fact.team) reasons.push("team bot");
    if (fact.live_version === null || fact.live_version === undefined) reasons.push("not released");
    else if (fact.live_version !== entry.version) reasons.push(`failed on v${entry.version}, live is v${fact.live_version}`);
    if ((fact.risk_reasons ?? []).some((reason: string) => ABUSE_REASONS.has(reason))) reasons.push("abuse flag (bot_insights)");
    if (fact.breaker_at && now - new Date(fact.breaker_at).getTime() < HEAL_RULES.breakerDays * 86_400_000) reasons.push(`moderation breaker in ${HEAL_RULES.breakerDays} d`);
    if (fact.refusals) reasons.push("owner had builder refusals");
    if (entry.count < HEAL_RULES.minFailures) reasons.push(`${entry.count} failure${entry.count === 1 ? "" : "s"} (< ${HEAL_RULES.minFailures})`);
    const ownerIdleMin = fact.touched_at ? Math.floor((now - new Date(fact.touched_at).getTime()) / 60_000) : null;
    if (ownerIdleMin !== null && ownerIdleMin < HEAL_RULES.idleMin) reasons.push(`owner active ${ownerIdleMin} min ago (< ${HEAL_RULES.idleMin})`);
    return {
      bot: entry.bot, name: fact.name ?? null, owner: fact.owner ?? null, ownerName: fact.owner_name ?? null,
      kind: kindKey(entry.found), class: entry.found.class, version: entry.version, liveVersion: fact.live_version ?? null,
      count: entry.count, captured: entry.captured, firstAt: entry.firstAt.toISOString(), lastAt: entry.lastAt.toISOString(), example: healExample(entry.example),
      ownerIdleMin, eligible: reasons.length === 0, reasons, eventIds: entry.ids,
    };
  });
  // Eligible first, then the fixable classes, then by count.
  const rank = (candidate: HealCandidate) => (candidate.eligible ? 0 : 2) + (attempted({ class: candidate.class, kind: candidate.kind.split(":")[1] }) ? 0 : 1);
  candidates.sort((a, b) => rank(a) - rank(b) || b.count - a.count);
  const { rows: [payloads] } = await db.query(`
    select count(*) filter (where not ok)::int as failed, count(*) filter (where ok)::int as sampled from bot_event_payloads where at > now() - make_interval(secs => $1)`, [seconds]);
  return { since: new Date(now - seconds * 1000).toISOString(), rules: HEAL_RULES, candidates, payloads };
}

/** One self-healing attempt as the ops views list it (src/ops/healer.ts), without its diff and replays. */
export interface HealAttemptRow {
  id: string; bot: string; name: string | null; version: number; fixedVersion: number | null; kind: string; mode: string; state: string;
  reason: string | null; costUsd: number; filesChanged: number | null; linesAdded: number | null; linesRemoved: number | null;
  checkOk: boolean | null; summary: string | null; startedAt: string; finishedAt: string | null;
}

const attemptRow = (row: Record<string, any>): HealAttemptRow => ({
  id: row.id, bot: row.bot, name: row.name ?? null, version: row.version, fixedVersion: row.fixed_version ?? null, kind: row.kind,
  mode: row.mode, state: row.state, reason: row.reason ?? null, costUsd: Number(row.cost_usd), filesChanged: row.files_changed ?? null,
  linesAdded: row.lines_added ?? null, linesRemoved: row.lines_removed ?? null, checkOk: row.check_ok ?? null, summary: row.summary ?? null,
  startedAt: (row.started_at as Date).toISOString(), finishedAt: row.finished_at ? (row.finished_at as Date).toISOString() : null,
});

/**
 * Self-healing attempts since `seconds` ago, newest first, with the day's spend and counts by state: what `heal
 * --attempts` and /ops/heal/attempts show.
 */
export async function healAttempts(db: Db, seconds: number): Promise<{ since: string; attempts: HealAttemptRow[]; states: Record<string, number>; spentTodayUsd: number }> {
  const { rows } = await db.query(`
    select a.*, a.id::text as id, d.name from heal_attempts a left join discord_bots d on d.bot = a.bot
    where a.started_at > now() - make_interval(secs => $1) order by a.id desc limit 500`, [seconds]);
  const { rows: [today] } = await db.query(`
    select coalesce(sum(cost_usd), 0)::float8 as usd from heal_attempts where started_at >= (now() at time zone 'utc')::date at time zone 'utc'`);
  const attempts = rows.map(attemptRow);
  const states: Record<string, number> = {};
  for (const attempt of attempts) states[attempt.state] = (states[attempt.state] ?? 0) + 1;
  return { since: new Date(Date.now() - seconds * 1000).toISOString(), attempts, states, spentTodayUsd: Number(today.usd) };
}

/** One attempt with its diff, replays and the failed events it was about; null when there is none. */
export async function healAttempt(db: Db, id: string): Promise<(HealAttemptRow & { signature: string; eventIds: string[]; prompt: string | null; diff: string | null; replay: Json | null }) | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const { rows: [row] } = await db.query(`
    select a.*, a.id::text as id, a.event_ids::text[] as event_ids, d.name from heal_attempts a left join discord_bots d on d.bot = a.bot where a.id = $1`, [id]);
  if (!row) return null;
  return { ...attemptRow(row), signature: row.signature, eventIds: row.event_ids, prompt: row.prompt ?? null, diff: row.diff ?? null, replay: row.replay ?? null };
}

/** An attachment as an example input shows it: its name, type and size (never its URL). */
const fileMeta = (file: unknown): Json => {
  const { name, contentType, size, voice } = (file ?? {}) as { name?: unknown; contentType?: unknown; size?: unknown; voice?: { seconds?: unknown } };
  return { file: typeof name === "string" ? name : null, contentType: typeof contentType === "string" ? contentType : null, size: typeof size === "number" ? size : null, ...(voice ? { voiceSeconds: typeof voice.seconds === "number" ? voice.seconds : null } : {}) };
};
const isFile = (value: unknown) => !!value && typeof value === "object" && "size" in (value as object) && "name" in (value as object);

/**
 * A captured event's input as its bot's owner and their agents may see it (the `failures` tool;
 * docs/operations/data-handling.md): what the bot was asked, never who asked or what a message said.
 * - a command: its group and name (`giveaway create`) and options (an attachment option as its file's name, type and size);
 * - a button, select or form: its customId, the values chosen, the form's fields and choices, files as metadata;
 * - a schedule: its name and data; a reaction: its emoji; a member event: its action;
 * - a message (or an edit): its length, whether it mentioned the bot, came from a bot or replied, and its attachments'
 *   metadata. Never its text;
 * - an agent's tool call: the tool and its arguments' names; anything else: its kind.
 * No user, member or channel names or ids.
 */
export function safeInput(payload: Json): Record<string, Json> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { kind: null };
  const event = payload as Record<string, any>;
  if ("truncated" in event) return { kind: event.kind ?? null, truncated: true };
  switch (event.kind) {
    case "command":
      return { kind: "command", command: event.group ? `${event.group} ${event.name}` : event.name, options: Object.fromEntries(Object.entries(event.options ?? {}).map(([key, value]) => [key, isFile(value) ? fileMeta(value) : value as Json])) };
    case "interaction":
      return {
        kind: "interaction", customId: event.group && event.customId ? `${event.group} ${event.customId}` : event.customId ?? null,
        ...(event.values ? { values: event.values } : {}), ...(event.modal ? { modal: event.modal } : {}), ...(event.fields ? { fields: event.fields } : {}),
        ...(event.selected ? { selected: event.selected } : {}), ...(event.checked ? { checked: event.checked } : {}),
        ...(event.files ? { files: Object.fromEntries(Object.entries(event.files as Record<string, unknown[]>).map(([key, files]) => [key, (files ?? []).map(fileMeta)])) } : {}),
      };
    case "schedule": return { kind: "schedule", schedule: event.name, ...(event.data !== undefined ? { data: event.data } : {}), ...(event.once ? { once: true } : {}) };
    case "message": case "messageEdited": {
      const message = event.message ?? {};
      return {
        kind: event.kind, length: typeof message.content === "string" ? message.content.length : null, mentionsBot: !!message.mentionsBot,
        fromBot: !!message.fromBot, reply: !!message.replyTo, attachments: (message.attachments ?? []).map(fileMeta),
      };
    }
    case "tool": return { kind: "tool", tool: event.name, args: Object.keys(event.args ?? {}) };
    case "reaction": return { kind: "reaction", action: event.action ?? null, emoji: event.emoji ?? null };
    case "member": case "voice": return { kind: event.kind, action: event.action ?? null };
    default: return { kind: event.kind ?? null };
  }
}

/** A failure's error, its first line with numbers folded: what one group of failures shares. */
export const errorShape = (error: string | null | undefined) => (error ?? "").split("\n")[0].replace(/\d+/g, "N").replace(/\s+/g, " ").trim().slice(0, 300);

export interface FailureGroup {
  version: number;
  /** Whether that version is the one live now. */
  live: boolean;
  /** The event's kind and name (a command's name, a component's customId, a schedule's name). */
  event: string;
  name: string | null;
  /** The newest one's error, first line, and its `class:kind` (classifyFailure). */
  error: string;
  class: string;
  count: number;
  firstAt: string;
  lastAt: string;
  /** Up to 2 of their inputs (safeInput), newest first, of those whose event was kept (3 days). */
  examples: Array<Record<string, Json>>;
}

/**
 * A bot's failed events in the last `hours`, grouped by version, event kind and name, and error (first line, numbers
 * folded), most failures first: what camel-builder, its workers and self-healing read with the `failures` tool. Only
 * safe inputs (safeInput), never raw payloads.
 */
export async function failureGroups(db: Db, bot: string, hours = 72, limit = 10): Promise<{ since: string; groups: FailureGroup[] }> {
  const { rows } = await db.query(`
    select e.id, e.version, e.kind, e.name, e.reason, e.error, e.at, p.payload, r.version as live
    from bot_events e left join bot_event_payloads p on p.event_id = e.id left join bot_releases r on r.bot = e.bot
    where e.bot = $1 and not e.ok and e.at > now() - make_interval(hours => $2) order by e.id desc limit 1000`, [bot, hours]);
  const groups = new Map<string, FailureGroup>();
  for (const row of rows) {
    const key = `${row.version}\n${row.kind}\n${row.name ?? ""}\n${errorShape(row.error ?? row.reason)}`;
    let group = groups.get(key);
    if (!group) {
      groups.set(key, group = {
        version: row.version, live: row.live === row.version, event: row.kind, name: row.name ?? null,
        error: clip(redactSecrets((row.error ?? row.reason ?? "").split("\n")[0]), 300), class: kindKey(classifyFailure(row.reason, row.error)),
        count: 0, firstAt: (row.at as Date).toISOString(), lastAt: (row.at as Date).toISOString(), examples: [],
      });
    }
    group.count++;
    group.firstAt = (row.at as Date).toISOString();
    if (row.payload && group.examples.length < 2) group.examples.push(safeInput(row.payload));
  }
  return { since: new Date(Date.now() - hours * 3600_000).toISOString(), groups: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, limit) };
}
