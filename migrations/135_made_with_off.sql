-- No "Made with camelAI" line on a bot's About me (docs/paid-credits.md; src/app/made-with-off.ts). Only read while
-- paid credits are on (CREDIT_SKUS): off, every bot has the line as before, whatever these hold.
--   made_with_off: one row per bot whose owner switched the line off, or that waits for its own app's About me to be
--     sent again. `off`: switched off (renewed while it is); `paid_through`: the end of the last 30 days paid for, which
--     stays when it's switched back on (no refund: switching off again before then costs nothing); `renewing_from`: a
--     period being paid for now, its start, kept until the spend's answer is recorded, so a retry or a second click
--     spends with the same key; `short_at`: when a renewal found too few credits and the line came back (shown until
--     it's switched off again); `app_due`: its own app's About me still has to be sent with or without the line (its
--     token didn't work, or Discord didn't answer), tried again each round; `off_at`: when it was last switched off
--     (the oldest take camelBot Plus's bots first when a plan starts); `plan_at`: since when it is one of the bots
--     camelBot Plus covers (MADE_WITH_PLAN_BOTS of them per person, at no charge while it's off and the plan lasts;
--     cleared when it's switched on or the plan ends). Goes with the bot.
--   made_with_owners: what a person's wallet last said about camelBot Plus (`plan`: up to MADE_WITH_PLAN_BOTS of their
--     bots go without the line at no charge), when the plan renews or ends (`plan_through`, looked at again then), and
--     when the read kept started (`checked_at`: an answer from a read that started earlier counts for nothing). Goes
--     with the person.

-- The foreign keys take a share row exclusive lock on app_bots and users for a moment: waiting 5 s at most, a deploy
-- behind a long transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table made_with_off (
  bot text primary key references app_bots (bot) on delete cascade,
  off boolean not null default false,
  paid_through timestamptz,
  renewing_from timestamptz,
  short_at timestamptz,
  app_due boolean not null default false,
  off_at timestamptz,
  plan_at timestamptz,
  updated_at timestamptz not null default now()
);
create index made_with_off_renewals on made_with_off (paid_through) where off;
create index made_with_off_app_due on made_with_off (bot) where app_due;

create table made_with_owners (
  owner text primary key references users (id) on delete cascade,
  plan boolean not null default false,
  plan_through timestamptz,
  checked_at timestamptz not null default now()
);
create index made_with_owners_checked on made_with_owners (checked_at);
