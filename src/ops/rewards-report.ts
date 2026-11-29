import { hasTransferSchema, neverTransferred } from "../app/transfer-schema.ts";
import { hasRewardBot } from "../app/referrals.ts";
/** Earned credits, paid credits and the queue (docs/rewards.md). Team earnings stay apart from growth. */
import type { Db } from "../db.ts";
import { DEFAULT_REWARDS } from "../shared/rewards.ts";
import { TEAM_SQL } from "./queries.ts";

const empty = () => ({ earned: 0, paid: 0, earned_credits: 0, paid_credits: 0 });
export async function rewardsReport(db: Db, team: string[], days = 30, settings = DEFAULT_REWARDS, user?: string, now = new Date()) {
  const end = new Date(now); end.setUTCHours(0, 0, 0, 0); end.setUTCDate(end.getUTCDate() + 1);
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - days);
  const month = now.toISOString().slice(0, 7) + "-01";
  const transfers = await hasTransferSchema(db);
  const [daily, budget, waiting, top, person, touches, makers] = await Promise.all([
    db.query(`with events as (
      select user_id, kind, credits, earned_at as at, 'earned' as state from credit_rewards where earned_at >= $2 and earned_at < $3
      union all select user_id, kind, credits, granted_at, 'paid' from credit_rewards where granted_at >= $2 and granted_at < $3
    ) select to_char(e.at at time zone 'utc', 'YYYY-MM-DD') as day, ${TEAM_SQL("e.user_id")} as team, e.kind, e.state,
      count(*)::int as n, sum(e.credits)::int as credits from events e group by 1,2,3,4`, [team, start, end]),
    db.query("select coalesce(sum(credits),0)::int as credits from credit_rewards where month = $1", [month]),
    db.query(`select ${TEAM_SQL("r.user_id")} as team, count(*)::int as rewards, coalesce(sum(r.credits),0)::int as credits,
      coalesce(sum(r.credits) filter (where r.month is null),0)::int as unreserved_credits,
      coalesce(sum(r.credits) filter (where u.rewards_blocked_at is not null),0)::int as blocked_credits,
      min(r.earned_at) as oldest_at from credit_rewards r join users u on u.id = r.user_id
      where r.granted_at is null group by 1`, [team]),
    db.query(`with totals as (
      select u.id, u.name, u.rewards_blocked_at, ${TEAM_SQL("u.id")} as team,
        count(*) filter (where r.kind = 'person')::int as people, count(*) filter (where r.kind = 'server')::int as servers,
        sum(r.credits)::int as earned_credits, coalesce(sum(r.credits) filter (where r.granted_at is not null),0)::int as paid_credits
      from credit_rewards r join users u on u.id = r.user_id where r.earned_at >= $2 and r.earned_at < $3 group by u.id
    ), ranked as (select *, row_number() over (partition by team order by earned_credits desc, id) as rank from totals)
    select * from ranked where rank <= 20 order by team, rank`, [team, `${month}T00:00:00Z`, end]),
    user ? db.query(`select key, kind, subject, name, bot, credits, earned_at, month::text, granted_at, notified_at
      from credit_rewards where user_id = $1 order by earned_at desc, key desc`, [user]) : null,
    db.query("select count(*)::int as n from reward_touches"),
    db.query(`select to_char(u.created_at at time zone 'utc', 'YYYY-MM-DD') as day, ${TEAM_SQL("u.id")} as team,
      count(*)::int as total, count(*) filter (where t.person is not null or r.key is not null)::int as touched
      from users u left join reward_touches t on t.person = encode(sha256(('reward-touch-v1:' || u.id)::bytea), 'hex')
        and t.at <= u.created_at and t.owner <> u.id and ${neverTransferred(transfers, "t.bot", "t.at")}
      left join credit_rewards r on r.key = 'maker:' || encode(sha256(('reward-touch-v1:' || u.id)::bytea), 'hex')
      where u.created_at >= $2 and u.created_at < $3
        and ${hasRewardBot(transfers, "u.id")}
      group by 1,2`, [team, start, end]),
  ]);
  const kinds = [...new Set(["person", "server", "maker", "friend_bot", "code", ...daily.rows.map(row => row.kind as string)])];
  const byKind = () => Object.fromEntries(kinds.map(kind => [kind, empty()]));
  const makerCounts = () => ({ new_makers: 0, touched_makers: 0, team_new_makers: 0, team_touched_makers: 0 });
  const rows = Array.from({ length: days }, (_, i) => ({ day: new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10), kinds: byKind(), team: byKind(), ...makerCounts() }));
  const summary = { kinds: byKind(), team: byKind(), ...makerCounts() };
  for (const event of daily.rows) {
    const row = rows.find(row => row.day === event.day)!;
    for (const bucket of [row, summary]) {
      const counts = (event.team ? bucket.team : bucket.kinds)[event.kind];
      if (event.state === "earned") { counts.earned += event.n; counts.earned_credits += event.credits; }
      else { counts.paid += event.n; counts.paid_credits += event.credits; }
    }
  }
  for (const event of makers.rows) {
    const row = rows.find(row => row.day === event.day)!;
    for (const bucket of [row, summary]) {
      bucket[event.team ? "team_new_makers" : "new_makers"] += event.total;
      bucket[event.team ? "team_touched_makers" : "touched_makers"] += event.touched;
    }
  }
  const emptyWaiting = { rewards: 0, credits: 0, unreserved_credits: 0, blocked_credits: 0, oldest_at: null };
  return { days, rows, summary, touches: touches.rows[0].n,
    month: { month, mode: settings.mode, reserved_credits: budget.rows[0].credits, budget_credits: settings.monthlyCredits },
    waiting: { ...emptyWaiting, ...waiting.rows.find(row => !row.team), team: { ...emptyWaiting, ...waiting.rows.find(row => row.team) } },
    top_earners: top.rows.filter(row => !row.team), team_top_earners: top.rows.filter(row => row.team),
    ...(person ? { user: { id: user, rewards: person.rows } } : {}),
  };
}
