import { createHash } from 'node:crypto';
import type { EndUserCredits } from './credits.ts';
import { CREDIT_MICRO_USD } from './credit-skus.ts';
import type { Teams } from './teams.ts';
import { ApiError, badRequest } from '../api/http.ts';
import { CamelRunError } from './camelrun.ts';
import type { TeamCreditRoutes } from '../api/teams.ts';

/** camelRun remains the ledger: transfers debit and credit together under its account locks. */
export class TeamCredits implements TeamCreditRoutes {
  readonly teams: Teams;
  readonly credits: EndUserCredits;
  constructor(teams: Teams, credits: EndUserCredits) { this.teams = teams; this.credits = credits; }

  async get(user: string, id: string) {
    const team = await this.teams.requireTeam(user, id);
    const [balance, personal, history] = await Promise.all([
      this.credits.get(team.billingSubject), this.credits.get(user), this.credits.ledger(team.billingSubject, { limit: 50 }),
    ]);
    const lots = (balance as typeof balance & { lots?: Array<{ remaining: number; expiresAt: number | null }> }).lots;
    return {
      balance: balance.balance / CREDIT_MICRO_USD, held: balance.held / CREDIT_MICRO_USD,
      transferableCredits: Math.floor(Math.max(0, personal.balance - personal.held) / CREDIT_MICRO_USD),
      lots: (lots ?? [{ remaining: balance.balance, expiresAt: null }]).map(lot => ({ credits: lot.remaining / CREDIT_MICRO_USD, expiresAt: lot.expiresAt === null ? null : new Date(lot.expiresAt).toISOString() })),
      history: history.entries.map(entry => ({ id: String(entry.id), at: new Date(entry.createdAt).toISOString(), credits: entry.amount / CREDIT_MICRO_USD, label: (entry as typeof entry & { description?: string }).description ?? entry.reference ?? null })),
    };
  }

  async transfer(user: string, id: string, input: { credits: number; requestId: string }) {
    if (!Number.isSafeInteger(input.credits) || input.credits <= 0 || !Number.isSafeInteger(input.credits * CREDIT_MICRO_USD)) throw badRequest('Choose a positive whole number of credits');
    if (!input.requestId || input.requestId.length > 128) throw badRequest('A transfer needs a request ID');
    const team = await this.teams.requireTeam(user, id);
    await this.credits.applyTeamAllowances(team.billingSubject);
    const key = `team:${createHash('sha256').update(`${user}\0${input.requestId}`).digest('hex')}`;
    try {
      await this.credits.camelRun.transferCredits(user, { to: team.billingSubject, amount: input.credits * CREDIT_MICRO_USD, key, description: `Transfer to ${team.name}`.slice(0, 200) });
    } catch (error) {
      if (error instanceof CamelRunError && error.status === 409) throw new ApiError(409, error.code === 'IDEMPOTENCY_CONFLICT' ? 'transfer_conflict' : 'insufficient_credits', error.code === 'IDEMPOTENCY_CONFLICT' ? 'This request ID was already used for a different transfer' : 'Those credits are spent or held by work in progress. Choose a smaller amount');
      if (error instanceof CamelRunError && error.status === 404) throw new ApiError(503, 'transfers_unavailable', 'Credit transfers need the camelRun atomic transfer update');
      throw error;
    }
    // Repeatable audit key: retrying after a lost response posts no duplicate audit entry.
    await this.teams.db.query(`insert into team_audit(id,team_id,bot,actor,action,detail)
      select $4,$1,null,$2,'credits.transferred',$3::jsonb where not exists
      (select 1 from team_audit where team_id=$1 and actor=$2 and action='credits.transferred' and detail->>'key'=$4) on conflict(id) do nothing`,
      [id, user, JSON.stringify({ key, credits: input.credits }), key]);
    return this.get(user, id);
  }
}
