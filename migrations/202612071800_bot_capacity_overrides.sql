-- The team's per-bot exceptions to the plan database capacity caps (src/app/dispatcher.ts botQuotaScope), set with the
-- ops MCP's bot_capacity tool (docs/operations/plan-capacity.md). `capacity`: plus or pro gives that bot the caps of
-- that plan when they are higher than its owner's; observe keeps its caps observed but never enforced. The row with
-- bot '*' applies to every bot: '*' observe turns enforcement off everywhere without a deploy (the rollback switch).
-- Expand-only: a new table that old code doesn't read.
create table if not exists bot_capacity_overrides (
  bot text primary key,
  capacity text not null check (capacity in ('plus', 'pro', 'observe')),
  reason text not null,
  set_by text not null,
  set_at timestamptz not null default now(),
  expires_at timestamptz
);
