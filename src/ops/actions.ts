/**
 * The writes the team makes into production (docs/operations/observability.md), in one place: the operator API's POSTs
 * (src/ops/api.ts) and /ops/mcp's write tools (src/ops/mcp.ts) call the same code, so a guard, a ledger row or a record
 * of who did it can't differ between the two. Every one takes `by`: who asked, as their Discord user id on /ops/mcp
 * (the signed-in account), or `--as` (git's user name by default) on the operator API's token, which has no person.
 *
 * Reads stay where they are: this module is only what changes something, and each one records it when it does.
 */
import { transaction, type Db } from "../db.ts";
import type { DefinitionsSweep } from "../app/agents.ts";
import { botBucket, bucketSpent, type EndUserCredits } from "../app/credits.ts";
import type { Referrals } from "../app/referrals.ts";
import { ApiError } from "../api/http.ts";
import { sendTeamMessage } from "../api/team-messages.ts";
import { REWARDS } from "../shared/rewards.ts";
import { clip, opsEvent } from "./events.ts";
import * as Q from "./queries.ts";

/** The most a person's own daily AI budget may be, per bot: a guard against a typo ($200 for $20), not a policy. */
export const OWN_BUDGET_MAX_USD = 50;

export interface OpsActionsConfig {
  db: Db;
  node?: string;
  /** For `setBudget`: everyone's daily AI budget per bot (AI_DAILY_USD), what a person has without their own. */
  aiDailyUsd?: number;
  /** camelRun's end-user credits (src/app/credits.ts): `budget` reads each bot's day and the person's ledger from camelRun, which keeps them, and setting a person's own budget sets their allowance there too. */
  credits?: EndUserCredits;
  /** For `voidReferral` (src/app/referrals.ts). */
  referrals?: Referrals;
  /** For `sweepDefinitions`: camelRun's definitions sweep (src/app/agents.ts sweepDefinitions). */
  definitions?: (apply: boolean) => Promise<DefinitionsSweep>;
}

export interface Person { id: string; name: string }
/** A person's budget as `budget` answers it: their own or everyone's, each bot's day, and camelRun's count of it. */
export interface OpsBudget {
  user: Person;
  ownUsd: number | null;
  defaultUsd: number | null;
  dailyUsd: number | null;
  bots: Array<{ id: string; name: string | null; spentTodayUsd: number }>;
  [creditsFromCamelRun: string]: unknown;
}
export interface CodeRow {
  code: string; credits: number; max_uses: number; expires_at: Date; note: string | null; created_at: Date; disabled_at: Date | null;
}
export type TeamReply = Awaited<ReturnType<typeof sendTeamMessage>>;

export class OpsActions {
  readonly options: OpsActionsConfig;
  constructor(options: OpsActionsConfig) { this.options = options; }
  private get db() { return this.options.db; }

  /** The one user `user` (an id or a name) is; none or several is an error naming what was asked. */
  async person(user: string): Promise<Person> {
    const found = await Q.findUsers(this.db, user);
    if (!found.length) throw new ApiError(404, "no_user", `no user ${user}`);
    if (found.length > 1) throw new ApiError(409, "ambiguous_user", `${found.length} users are named ${user}: ask by id`);
    return found[0]!;
  }

  /** Their daily AI budget for each bot (their own, or everyone's), what each spent today, and camelRun's ledger. */
  async budget(person: Person): Promise<OpsBudget> {
    const { rows: [own] } = await this.db.query("select ai_daily_usd from users where id = $1", [person.id]);
    const { rows: bots } = await this.db.query(`
      select b.bot, d.name, coalesce(s.usd - s.decide_usd, 0) as spent from app_bots b
      left join discord_bots d on d.bot = b.bot
      left join bot_ai_spend s on s.bot = b.bot and s.day = (now() at time zone 'utc')::date
      where b.owner = $1 order by b.created_at`, [person.id]);
    const ownUsd = own?.ai_daily_usd === null || own?.ai_daily_usd === undefined ? null : Number(own.ai_daily_usd);
    const base = {
      user: person, ownUsd, defaultUsd: this.options.aiDailyUsd ?? null, dailyUsd: ownUsd ?? this.options.aiDailyUsd ?? null,
      bots: bots.map(row => ({ id: row.bot as string, name: row.name as string | null, spentTodayUsd: Math.round(Number(row.spent) * 1e4) / 1e4 })),
    };
    return this.options.credits ? { ...base, ...await this.creditsOf(this.options.credits, person.id, base.bots) } : base;
  }

  /**
   * A person's own daily AI budget, for each of their bots, from their next AI call; `null` gives them everyone's
   * again. camelRun first: when it refuses, nothing has changed here either. Recorded (`ai_budget_set`).
   */
  async setBudget(person: Person, usd: number | null, by: string): Promise<OpsBudget> {
    if (usd !== null && (!Number.isFinite(usd) || usd <= 0 || usd > OWN_BUDGET_MAX_USD)) {
      throw new ApiError(400, "invalid_request", `usd: more than 0 and at most ${OWN_BUDGET_MAX_USD}`);
    }
    if (this.options.credits) {
      try { await this.options.credits.setBotAllowance(person.id, usd); }
      catch (error) { throw new ApiError(502, "camelrun_refused", `camelRun refused the allowance, nothing was changed: ${clip(error)}`); }
    }
    const { rows: [before] } = await this.db.query("update users u set ai_daily_usd = $2 from users old where u.id = $1 and old.id = u.id returning old.ai_daily_usd", [person.id, usd]);
    if (!before) throw new ApiError(404, "no_user", "user deleted");
    await opsEvent(this.db, "ai_budget_set", person.id, { usd, before: before.ai_daily_usd === null ? null : Number(before.ai_daily_usd), author: by.slice(0, 100) }, this.options.node ?? null);
    return this.budget(person);
  }

  /**
   * A reply from the team for a report's sender (`to`: the report's id) or a user: kept in their camel-builder chat,
   * shown as the camel team's, given to camel-builder with their next message. No turn, no AI, nothing sent now.
   * Recorded (`team_reply`); never its text.
   */
  async reply(to: string, text: string, by: string): Promise<TeamReply> {
    const sent = await this.send(to, text, by);
    await this.record(sent);
    return sent;
  }

  /** `reply`, with the alert-triage agent's draft for that report as it is (triage_report_drafts), once. */
  async replyFromDraft(to: string, by: string): Promise<TeamReply> {
    const { rows: [found] } = await this.db.query("select report, text, sent_at from triage_report_drafts where lower(report) = lower($1)", [to.trim()]);
    if (!found) throw new ApiError(404, "no_draft", `no draft reply for report ${to}: scripts/ops.ts triage lists the drafts`);
    if (found.sent_at) throw new ApiError(409, "draft_sent", `report ${found.report}'s draft was sent already, ${(found.sent_at as Date).toISOString()}`);
    const sent = await this.send(found.report, found.text, by);
    await this.db.query("update triage_report_drafts set sent_message = $2, sent_at = now(), sent_by = $3 where report = $1", [found.report, sent.id, sent.author]);
    await this.record(sent, true);
    return sent;
  }

  /** Stop (`blocked`) or resume a person's earned credits: no earning, and nothing paid to them meanwhile. Recorded. */
  async setRewardsBlocked(person: Person, blocked: boolean, reason: string | null, by: string): Promise<string | null> {
    const changed = await this.db.query("update users set rewards_blocked_at = case when $2 then now() else null end where id = $1 returning rewards_blocked_at", [person.id, blocked]);
    if (!changed.rowCount) throw new ApiError(404, "no_user", "user deleted");
    await opsEvent(this.db, blocked ? "reward_blocked" : "reward_unblocked", person.id, { reason: (reason ?? "").slice(0, 1000), by: by.slice(0, 100) }, this.options.node ?? null);
    return (changed.rows[0].rewards_blocked_at as Date | null)?.toISOString() ?? null;
  }

  /**
   * A free-credit code anyone signed in can redeem once (docs/rewards.md, Free-credit codes), within its uses and
   * expiry. Recorded (`reward_code_created`). A code cannot be replaced by making it again.
   */
  async newCode(input: { code: string; credits?: number; uses?: number; days?: number; note?: string | null }, by: string): Promise<CodeRow> {
    const code = input.code.trim().toUpperCase();
    if (!code) throw new ApiError(400, "invalid_request", "code required");
    const credits = input.credits ?? REWARDS.code.credits, uses = input.uses ?? REWARDS.code.uses, days = input.days ?? REWARDS.code.days;
    if (![credits, uses, days].every(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647)) {
      throw new ApiError(400, "invalid_request", "positive integer credits, uses and days required");
    }
    const expires = new Date(Date.now() + days * 86_400_000);
    if (!Number.isFinite(expires.getTime())) throw new ApiError(400, "invalid_request", "days: a date that exists");
    return transaction(this.db, async sql => {
      const { rows: [row] } = await sql.query(`insert into reward_codes(code,credits,max_uses,expires_at,note) values($1,$2,$3,$4,$5)
        on conflict do nothing returning *`, [code, credits, uses, expires, input.note ?? null]);
      if (!row) throw new ApiError(409, "code_exists", "code already exists");
      await sql.query("insert into ops_events(kind,subject,detail,node) values($1,$2,$3,$4)",
        ["reward_code_created", code, { credits, uses, days, note: input.note ?? null, by: by.slice(0, 100) }, this.options.node ?? null]);
      return row as CodeRow;
    });
  }

  /** Stop a code's redemptions (`disabled_at`); credits already earned stay. Recorded (`reward_code_disabled`). */
  async disableCode(code: string, by: string): Promise<CodeRow> {
    const upper = code.trim().toUpperCase();
    return transaction(this.db, async sql => {
      const { rows: [row] } = await sql.query("update reward_codes set disabled_at=coalesce(disabled_at,now()) where code=$1 returning *", [upper]);
      if (!row) throw new ApiError(404, "unknown_code", "code not found");
      await sql.query("insert into ops_events(kind,subject,detail,node) values($1,$2,$3,$4)", ["reward_code_disabled", upper, { by: by.slice(0, 100) }, this.options.node ?? null]);
      return row as CodeRow;
    });
  }

  /**
   * Remove a referred friend's referral credits (`referral void`, src/app/referrals.ts): at most their available
   * balance, the rest refunded. Recorded by the service.
   */
  async voidReferral(friend: string, reason: string, by: string): Promise<void> {
    if (!this.options.referrals) throw new ApiError(404, "referrals_unavailable", "referrals are off on this node");
    try { await this.options.referrals.void(friend, `${reason} (${by.slice(0, 100)})`.slice(0, 1000)); }
    catch { throw new ApiError(500, "void_failed", "referral void failed; retry to finish any pending refunds"); }
    await opsEvent(this.db, "referral_voided", friend, { reason: reason.slice(0, 1000), by: by.slice(0, 100) }, this.options.node ?? null);
  }

  /** camelRun's definitions sweep: with `apply`, delete those nothing uses (src/app/agents.ts). Recorded when it applies. */
  async sweepDefinitions(apply: boolean, by: string): Promise<DefinitionsSweep> {
    if (!this.options.definitions) throw new ApiError(404, "agents_off", "agents are off on this node");
    const swept = await this.options.definitions(apply);
    if (apply) await opsEvent(this.db, "definitions_swept", null, { total: swept.total, deleted: swept.deleted, failed: swept.failed.length, by: by.slice(0, 100) }, this.options.node ?? null);
    return swept;
  }

  /** `sendTeamMessage`, whose refusals (an empty text, an unknown report, too long) come out as ApiError with the status it gave. */
  private async send(to: string, text: string, by: string): Promise<TeamReply> {
    try { return await sendTeamMessage(this.db, { to, text, author: by }); }
    catch (error) {
      const status = (error as { status?: number }).status;
      if (status) throw new ApiError(status, status === 404 ? "not_found" : "invalid_request", (error as Error).message);
      throw error;
    }
  }

  /** The event that says the team replied: metadata only, never the text. */
  private async record(sent: TeamReply, draft = false) {
    await opsEvent(this.db, "team_reply", sent.user.id, { message: sent.id, report: sent.report?.id ?? null, author: sent.author, chars: sent.text.length, ...(draft ? { draft: true } : {}) }, this.options.node ?? null);
  }

  /**
   * What camelRun counts: each bot's day (its bucket's spend, allowance and balance alike), the person's own allowance
   * there, their balance, and their latest ledger entries. A read that fails says so, and the day's records here stand.
   */
  private async creditsOf(credits: EndUserCredits, owner: string, bots: Array<{ id: string; name: string | null; spentTodayUsd: number }>) {
    const usd = (micro: number) => Math.round(micro / 100) / 1e4;
    try {
      const [user, ledger] = await Promise.all([credits.today(owner, bots.map(bot => botBucket(bot.id))), credits.ledger(owner, { limit: 10 })]);
      const own = user.overrides.allowances["bot:*"];
      return {
        source: "camelRun",
        bots: bots.map(bot => ({ ...bot, spentTodayUsd: Math.round(bucketSpent(user, botBucket(bot.id)) * 1e4) / 1e4 })),
        credit: { ownUsd: own === undefined ? null : usd(own), balanceUsd: usd(user.balance), day: user.today.day },
        ledger: ledger.entries.map(entry => ({
          at: new Date(entry.createdAt).toISOString(), kind: entry.kind, bucket: entry.bucket, amountUsd: usd(entry.amount), rawUsd: usd(entry.raw),
          allowanceUsd: usd(entry.allowance), call: typeof entry.metadata?.kind === "string" ? entry.metadata.kind : null,
        })),
      };
    } catch (error) {
      return { source: "camel-bots", creditError: clip(error) };
    }
  }
}
