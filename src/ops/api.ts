import { createHash, timingSafeEqual } from "node:crypto";
import { transaction, type Db } from "../db.ts";
import type { CamelRun } from "../app/camelrun.ts";
import type { EndUserCredits } from "../app/credits.ts";
import { DM_KINDS } from "../discord/dm-counts.ts";
import { ApiError } from "../api/http.ts";
import { readBotCode, type BotFiles } from "./bot-code.ts";
import { clip, opsEvent } from "./events.ts";
import { fetchHosts } from "./fetch-hosts.ts";
import { healAttempt, healAttempts, healCandidates } from "./heal.ts";
import type { OwnerNotices } from "./owner-notices.ts";
import type { TemplateUpdates } from "../templates/update.ts";
import type { DefinitionsSweep } from "../app/agents.ts";
import { rewardsReport } from "./rewards-report.ts";
import type { RewardsSettings } from "../shared/rewards.ts";
import { referralsReport, type ReferralSettings } from "./referrals-report.ts";
import * as Q from "./queries.ts";
import { recentReports } from "../api/team-messages.ts";
import { OpsActions } from "./actions.ts";
import type { Triage } from "./triage.ts";

/**
 * The operator API (docs/operations/observability.md): JSON under /ops/, for scripts/ops.ts. Every request carries
 * `Authorization: Bearer <OPS_TOKEN>`; without OPS_TOKEN configured, /ops/ is not served at all (404). What it
 * answers is metadata: never tokens, client secrets, sessions or people's messages, except the builder's messages with
 * `content=1`, and every such read is recorded (ops_events `ops_content_read`), and a bot's files with `code`, recorded
 * too (`ops_code_read`, src/ops/bot-code.ts). It reads only, except `POST
 * /ops/reply`, which stores a reply from the team for a user (src/api/team-messages.ts): no turn, no AI, nothing sent;
 * and `POST /ops/budget`, which sets a person's own daily AI budget for their bots (users.ai_daily_usd); and `POST
 * /ops/definitions`, which deletes the camelRun definitions nothing uses (GET lists them); referral voids and
 * reward block/unblock and code new/disable are operator-only credit controls.
 */
export interface OpsApiConfig {
  db: Db;
  token?: string;
  /** For `budget`: everyone's daily AI budget per bot (AI_DAILY_USD), what a person has without their own. */
  aiDailyUsd?: number;
  /** For `builder`: camel-builder's history in camelRun. */
  camelRun?: CamelRun;
  node?: string;
  /** For `notices`: who would be told their app's bot is offline (a dry run: nothing is sent). */
  ownerNotices?: OwnerNotices;
  templateUpdates?: TemplateUpdates;
  /** For `triage`: what the alert-triage agent wrote, or would have (src/ops/triage.ts). */
  triage?: Triage;
  /** For `heal`: the team's Discord user ids (OPS_MCP_USERS), whose bots are never healed. */
  team?: string[];
  /**
   * camelRun's end-user credits (src/app/credits.ts): `budget` reads each bot's day and the person's ledger from
   * camelRun, which keeps them, and setting a person's own budget sets their allowance there too.
   */
  credits?: EndUserCredits;
  referralSettings?: ReferralSettings;
  rewardSettings?: RewardsSettings;
  referrals?: import("../app/referrals.ts").Referrals;
  /** For `definitions`: the camelRun definitions sweep (src/app/agents.ts sweepDefinitions). */
  definitions?: (apply: boolean) => Promise<DefinitionsSweep>;
  /** For `code`: a bot's files as the owner's API reads them (src/ops/bot-code.ts). */
  code?: BotFiles;
  /** For `prompt_categories`: the category graph of what people ask for (src/ops/prompt-categories.ts). */
  categories?: (days: number) => Promise<unknown>;
}

/** The most a person's own daily AI budget may be, per bot: a guard against a typo ($200 for $20), not a policy. */
export const OWN_BUDGET_MAX_USD = 50;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const digest = (value: string) => createHash("sha256").update(value).digest();

/** Whether `header` is `Bearer <token>`: compared as hashes, in constant time whatever either's length. */
export function opsAuthorized(header: string | null, token: string): boolean {
  const given = /^Bearer (.+)$/.exec(header ?? "")?.[1] ?? "";
  return timingSafeEqual(digest(given), digest(token)) && given.length > 0;
}

export function opsHandler(config: OpsApiConfig): (request: Request) => Promise<Response | null> {
  const { db } = config;
  const actions = new OpsActions(config);
  return async request => {
    const url = new URL(request.url);
    // Not /ops itself: that's the team's dashboard page, the web app's (signed in with Discord, GET /api/ops/:tool).
    if (!url.pathname.startsWith("/ops/")) return null;
    if (!config.token) return null;
    if (!opsAuthorized(request.headers.get("authorization"), config.token)) return json({ error: "unauthorized" }, 401);
    const [, , command, ...rest] = url.pathname.split("/");
    if (command === "reply") return request.method === "POST" ? await reply(request) : json({ error: "POST /ops/reply" }, 405);
    if (command === "referral" && rest[0] === "void" && request.method === "POST") {
      const body = await request.json().catch(() => null) as { friend?: unknown; reason?: unknown; author?: unknown } | null;
      if (!body || typeof body.friend !== "string" || !body.friend || typeof body.reason !== "string") return json({ error: "friend and reason required" }, 400);
      return attempt("referral", async () => { await actions.voidReferral(body.friend as string, body.reason as string, authorOf(body)); return json({ friend: body.friend, state: "void" }); });
    }
    if (command === "reward" && rest[0] === "code") {
      if (rest[1] === "list" && request.method === "GET") {
        const rows = await db.query(`select c.*, (select count(*)::int from credit_rewards r where r.kind='code' and r.subject=c.code) as uses
          from reward_codes c order by c.created_at desc, c.code`);
        return json({ codes: rows.rows });
      }
      if ((rest[1] === "new" || rest[1] === "disable") && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || typeof body.code !== "string" || !body.code.trim()) return json({ error: "code required" }, 400);
        if (rest[1] === "new" && body.note !== undefined && typeof body.note !== "string") return json({ error: "positive integer credits, uses and days, and optional note required" }, 400);
        return attempt("reward code", async () => json(rest[1] === "new"
          ? await actions.newCode({ code: body.code, credits: body.credits ?? undefined, uses: body.uses ?? undefined, days: body.days ?? undefined, note: body.note ?? null }, authorOf(body))
          : await actions.disableCode(body.code, authorOf(body))));
      }
      return json({ error: "GET reward/code/list, POST reward/code/new or reward/code/disable" }, 405);
    }
    if (command === "reward" && (rest[0] === "block" || rest[0] === "unblock") && request.method === "POST") {
      const body = await request.json().catch(() => null) as { user?: unknown; reason?: unknown; author?: unknown } | null;
      if (!body || typeof body.user !== "string" || !body.user || (body.reason !== undefined && typeof body.reason !== "string")) return json({ error: "user and optional reason required" }, 400);
      const blocked = rest[0] === "block";
      return attempt("reward", async () => {
        const person = await actions.person(body.user as string);
        const at = await actions.setRewardsBlocked(person, blocked, (body.reason as string | undefined) ?? null, authorOf(body));
        return json({ user: person.id, rewards_blocked_at: at });
      });
    }
    if (command === "budget" && request.method === "POST") return await setBudget(request);
    if (command === "definitions" && (request.method === "GET" || request.method === "POST")) return await definitions(request.method === "POST");
    if (request.method !== "GET") return json({ error: "read-only: GET only, but for POST /ops/reply, /ops/budget, /ops/referral/void, /ops/reward/block, /ops/reward/unblock, /ops/reward/code/new, /ops/reward/code/disable and /ops/definitions" }, 405);
    const arg = rest.length ? decodeURIComponent(rest.join("/")) : "";
    const query = url.searchParams;
    try {
      switch (command) {
        case "rewards": {
          const days = Number(query.get("days") ?? 30);
          if (!Number.isInteger(days) || days < 1 || days > 90) return json({ error: "days must be an integer from 1 to 90" }, 400);
          const user = query.get("user");
          const person = user ? await onePerson(user) : undefined;
          if (person instanceof Response) return person;
          return json(await rewardsReport(db, config.team ?? [], days, config.rewardSettings, person?.id));
        }
        case "referrals": {
          const days = Number(query.get("days") ?? 30);
          if (!Number.isInteger(days) || days < 1 || days > 90) return json({ error: "days must be an integer from 1 to 90" }, 400);
          const user = query.get("user");
          const person = user ? await onePerson(user) : undefined;
          if (person instanceof Response) return person;
          return json(await referralsReport(db, config.team ?? [], days, config.referralSettings, person?.id));
        }
        case "users": return json({ users: await Q.users(db, Math.min(Number(query.get("limit")) || 100, 500)) });
        case "bots": {
          if (!arg) return json({ error: "which bot: /ops/bots/<id or name>" }, 400);
          const ids = await Q.findBots(db, arg);
          if (!ids.length) return json({ error: `no bot ${arg}` }, 404);
          if (ids.length > 1) return json({ error: `${ids.length} bots are named ${arg}: ask by id`, matches: ids }, 409);
          return json({ bot: await Q.bot(db, ids[0]) });
        }
        case "errors": return json(await Q.errors(db, Q.sinceSeconds(query.get("since"), "1h")));
        case "fetch_hosts": {
          const days = Number(query.get("days") ?? 7);
          if (!Number.isInteger(days) || days < 1 || days > 30) return json({ error: "days must be an integer from 1 to 30" }, 400);
          return json({ rows: await fetchHosts(db, config.team ?? [], days) });
        }
        case "apps": return json({ apps: await Q.apps(db) });
        // Whether the base templates are used and earn their keep (docs/operations/templates.md): counts only.
        case "templates": return json(await Q.templates(db));
        case "signups": return json(await Q.signups(db, Q.sinceSeconds(query.get("since"), "24h")));
        case "prompt_samples": {
          // What people asked for, in their words: the one read here that keeps content (approved 2026-11-01). A reason
          // is required, and the read is recorded, as `builder --content` is.
          const limit = Number(query.get("limit") ?? 10);
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json({ error: "limit must be an integer from 1 to 100" }, 400);
          const reason = (query.get("reason") ?? "").trim().slice(0, 200);
          if (!reason) return json({ error: "a reason is required: the read is recorded (reason)" }, 400);
          // Only the ideas the job can still read: older ones are out of its 7 days (src/api/ideas.ts).
          const { rows } = await db.query(`
            select i.prompt, to_char(i.created_at at time zone 'utc', 'YYYY-MM-DD') as day, c.slug, c.confidence, c.fits
            from bot_ideas i left join prompt_categorized c on c.ref = 'idea:' || i.id
            where i.created_at > now() - interval '7 days'
            order by i.created_at desc limit $1`, [limit]);
          await opsEvent(db, "ops_content_read", null, { kind: "prompt_samples", count: rows.length, reason }, config.node ?? null);
          return json({ ideas: rows });
        }
        case "prompt_categories": {
          const days = Number(query.get("days") ?? 30);
          if (!config.categories) return json({ error: "the category graph is off on this node" }, 404);
          if (!Number.isInteger(days) || days < 1 || days > 365) return json({ error: "days must be an integer from 1 to 365" }, 400);
          return json(await config.categories(days));
        }
        case "inbox": return json(await Q.inbox(db));
        case "health": return json(await Q.health(db));
        case "voice": return json(await Q.voice(db, Q.sinceSeconds(query.get("since"), "24h")));
        case "dms": {
          // UTC days, today's included: 30 by default (as the connector's), up to a year.
          const days = Math.min(Math.max(Math.trunc(Number(query.get("days"))) || 30, 1), 365);
          return json({ days, kinds: DM_KINDS, ...await Q.dms(db, days) });
        }
        case "findings": return json({ findings: await Q.findings(db, Math.min(Number(query.get("days")) || 7, 30), undefined, query.get("include_waiting") === "true") });
        case "builder": return await builder(arg, query);
        case "budget": return await budget(arg);
        case "code": return await code(arg, query);
        case "reports": return json({ reports: await recentReports(db, Q.sinceSeconds(query.get("since"), "7d")) });
        case "triage": return config.triage ? json(await config.triage.written(Q.sinceSeconds(query.get("since"), "24h"))) : json({ error: "the triage tool server is off on this node" }, 404);
        case "heal": {
          if (rest[0] === "attempts" && rest[1]) {
            const attempt = await healAttempt(db, rest[1]);
            return attempt ? json({ attempt }) : json({ error: `no attempt ${rest[1]}` }, 404);
          }
          if (rest[0] === "attempts") return json(await healAttempts(db, Q.sinceSeconds(query.get("since"), "7d")));
          return json(await healCandidates(db, Q.sinceSeconds(query.get("since"), "3d"), config.team ?? []));
        }
        case "notices": return config.ownerNotices ? json(await config.ownerNotices.plan()) : json({ error: "own apps are off on this node" }, 404);
        case "template-updates": {
          if (!config.templateUpdates) return json({ error: "template updates are off on this node" }, 404);
          const limit = Number(query.get("limit") ?? 50);
          if (!Number.isInteger(limit) || limit < 1) return json({ error: "limit must be a positive integer" }, 400);
          const { bots, next } = await config.templateUpdates.dryRun({ assumeEnabled: true, limit: Math.min(limit, 200),
            ...(query.has("bot") ? { bot: query.get("bot")! } : {}), ...(query.has("after") ? { after: query.get("after")! } : {}) });
          const totals = { byWouldDo: { apply: 0, notice: 0, nothing: 0 }, byReason: {} as Record<string, number> };
          for (const bot of bots) {
            totals.byWouldDo[bot.wouldDo]++;
            totals.byReason[bot.reasonCode] = (totals.byReason[bot.reasonCode] ?? 0) + 1;
          }
          return json({ enabled: config.templateUpdates.enabled, templatesVersion: config.templateUpdates.templatesVersion, bots, totals, next });
        }
        default: return json({ error: "unknown command", commands: ["rewards", "POST reward/block", "POST reward/unblock", "referrals", "users", "bots/<bot>", "errors", "fetch_hosts", "apps", "signups", "prompt_categories", "prompt_samples", "builder/<user>", "budget/<user>", "code/<bot>", "inbox", "health", "voice", "dms", "findings", "notices", "template-updates", "heal", "heal/attempts", "heal/attempts/<id>", "reports", "triage", "definitions", "POST reply", "POST budget", "POST definitions"] }, 404);
      }
    } catch (error) {
      if ((error as Error).message.startsWith("since ")) return json({ error: (error as Error).message }, 400);
      console.error(JSON.stringify({ type: "ops_api_failed", command, error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  };

  /**
   * GET /ops/definitions: camelRun's definitions for the tenant, which are in use, and which nothing uses (issue #311);
   * POST deletes those. Recorded (ops_events `definitions_swept`).
   */
  async function definitions(apply: boolean): Promise<Response> {
    return attempt("definitions", async () => json(await actions.sweepDefinitions(apply, "operator")));
  }

  /**
   * POST /ops/reply {to, text, author}: a reply from the team for a report's sender (`to`: the report's id) or a user.
   * `{to, draft: true, author}` instead of `text`: the triage agent's draft for that report (triage_report_drafts), as
   * it is, once; the draft records who sent it, when, and the message.
   */
  async function reply(request: Request): Promise<Response> {
    const body = await request.json().catch(() => null) as { to?: unknown; text?: unknown; draft?: unknown; author?: unknown } | null;
    const fromDraft = body?.draft === true;
    if (!body || typeof body.to !== "string" || (fromDraft ? body.text !== undefined : typeof body.text !== "string") || typeof body.author !== "string") {
      return json({ error: "a JSON body: {\"to\": \"<report id, user id or name>\", \"text\": \"…\", \"author\": \"<who>\"}, or {\"to\": \"<report id>\", \"draft\": true, \"author\": \"<who>\"}" }, 400);
    }
    return attempt("reply", async () => json({ message: fromDraft
      ? await actions.replyFromDraft(body.to as string, body.author as string)
      : await actions.reply(body.to as string, body.text as string, body.author as string) }, 201));
  }

  /** GET /ops/budget/<user>: their daily AI budget for each bot (their own, or everyone's), and what each spent today. */
  async function budget(user: string): Promise<Response> {
    if (!user) return json({ error: "who: /ops/budget/<user id or name>" }, 400);
    return attempt("budget", async () => json(await actions.budget(await actions.person(user))));
  }

  /**
   * POST /ops/budget {user, usd, author}: a person's own daily AI budget, for each of their bots, until their next AI
   * call; `usd: null` gives them everyone's again.
   */
  async function setBudget(request: Request): Promise<Response> {
    const body = await request.json().catch(() => null) as { user?: unknown; usd?: unknown; author?: unknown } | null;
    const usd = body?.usd;
    if (!body || typeof body.user !== "string" || typeof body.author !== "string" || !(usd === null || (typeof usd === "number" && Number.isFinite(usd)))) {
      return json({ error: "a JSON body: {\"user\": \"<user id or name>\", \"usd\": <dollars a day for each bot, or null for everyone's>, \"author\": \"<who>\"}" }, 400);
    }
    return attempt("budget", async () => json(await actions.setBudget(await actions.person(body.user as string), usd as number | null, authorOf(body))));
  }

  /** Who asked: the body's `author` where the caller sends one, else the token's own word (`operator`). */
  function authorOf(body: { author?: unknown }): string {
    return typeof body.author === "string" && body.author.trim() ? body.author.trim().slice(0, 100) : "operator";
  }

  /** One handler's answer, or the failure as this API says it: an ApiError's own status and words, else 500 and the log. */
  async function attempt(command: string, go: () => Promise<Response>): Promise<Response> {
    try { return await go(); }
    catch (error) {
      if (error instanceof ApiError) return json({ error: error.message }, error.status);
      console.error(JSON.stringify({ type: "ops_api_failed", command, error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  }

  /** The one user `user` (an id or a name) is, or the answer that says there is none, or more than one. */
  async function onePerson(user: string): Promise<{ id: string; name: string } | Response> {
    const found = await Q.findUsers(db, user);
    if (!found.length) return json({ error: `no user ${user}` }, 404);
    if (found.length > 1) return json({ error: `${found.length} users are named ${user}: ask by id`, matches: found }, 409);
    return found[0];
  }

  /**
   * GET /ops/code/<bot id or name>: its live version's files, as paths and sizes; `version=N` a released one's, `saved=1`
   * the saved code's; `path=` one file's content. `by=` is who's reading, on a token the team shares. Recorded.
   */
  async function code(bot: string, query: URLSearchParams): Promise<Response> {
    if (!bot) return json({ error: "which bot: /ops/code/<id or name>" }, 400);
    if (!config.code) return json({ error: "the web API is off on this node" }, 404);
    const version = query.get("version");
    if (version !== null && !/^[1-9]\d{0,8}$/.test(version)) return json({ error: "version must be a version's number" }, 400);
    try {
      return json(await readBotCode(db, config.code, {
        bot, saved: query.get("saved") === "1", ...(version !== null ? { version: Number(version) } : {}), ...(query.has("path") ? { path: query.get("path")! } : {}),
        by: (query.get("by") ?? "").slice(0, 100) || "operator", via: "operator", node: config.node ?? null,
      }));
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message, code: error.code }, error.status);
      throw error;
    }
  }

  async function builder(user: string, query: URLSearchParams): Promise<Response> {
    if (!user) return json({ error: "whose builder: /ops/builder/<user id or name>" }, 400);
    const found = await Q.findUsers(db, user);
    if (!found.length) return json({ error: `no user ${user}` }, 404);
    if (found.length > 1) return json({ error: `${found.length} users are named ${user}: ask by id`, matches: found }, 409);
    const [person] = found;
    const content = query.get("content") === "1";
    const { rows: [agent] } = await db.query("select agent, open_bot, spend_day from builder_agents where owner = $1", [person.id]);
    // The last 24 hours and the last one's time from ops_events (kept 14 days); in all and the last day from builder_daily (for good).
    const { rows: [sends] } = await db.query(`
      select count(*) filter (where at > now() - interval '24 hours')::int as day, max(at) as last_at,
        (select coalesce(sum(messages), 0)::int from builder_daily where owner = $1) as total,
        (select to_char(max(day), 'YYYY-MM-DD') from builder_daily where owner = $1) as last_day
      from ops_events where kind = 'builder_send' and subject = $1`, [person.id]);
    const { rows: budget } = await db.query(
      "select at from ops_events where kind = 'builder_budget' and subject = $1 and at > now() - interval '7 days' order by id desc limit 5", [person.id]);
    const base = {
      user: person, agent: agent?.agent ?? null, openBot: agent?.open_bot ?? null,
      sends: {
        last24h: sends.day as number, total: sends.total as number, lastAt: sends.last_at ? (sends.last_at as Date).toISOString() : null,
        lastDay: sends.last_day as string | null,
      },
      budgetHits: budget.map(row => (row.at as Date).toISOString()),
    };
    if (!agent) return json({ ...base, turns: [] });
    if (!config.camelRun) return json({ ...base, turns: null, turnsError: "camelRun is not configured on this node" });
    if (content) await opsEvent(db, "ops_content_read", person.id, { reason: (query.get("reason") ?? "").slice(0, 200) || null }, config.node ?? null);
    const limit = Math.min(Math.max(Number(query.get("messages")) || 60, 10), 300);
    try {
      const page = await config.camelRun.history(agent.agent, limit, AbortSignal.timeout(20_000));
      const turns = Q.builderTurns((page?.entries ?? []).map(entry => entry.message), content);
      return json({ ...base, content, turns: turns.reverse().slice(0, Number(query.get("turns")) || 15) });
    } catch (error) {
      return json({ ...base, turns: null, turnsError: clip(error) });
    }
  }
}
