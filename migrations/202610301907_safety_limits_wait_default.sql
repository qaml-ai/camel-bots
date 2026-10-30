-- "Wait instead of failing" is on by default now (src/shared/safety-limits.ts), so a stored `queue: false` has to mean its
-- owner turned it off. Before, it was also what every raise saved without touching the switch: those go to true. Only a
-- bot whose history has it on (bot_safety_limit_changes) chose off, and stays off. Each change is kept, by `camel`; who
-- set the limits and when stay as they are. A rate below the new default needs nothing here: safetyLimitsFrom reads it
-- as the default.
with defaulted as (
  update bot_safety_limits s set limits = jsonb_set(s.limits, '{queue}', 'true')
  where s.limits->'queue' = 'false' and not exists (
    select 1 from bot_safety_limit_changes c where c.bot = s.bot and c.limits->'queue' = 'true'
  )
  returning s.bot, s.limits
)
insert into bot_safety_limit_changes (bot, limits, set_by) select bot, limits, 'camel' from defaulted;
