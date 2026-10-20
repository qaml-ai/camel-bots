-- First real users' notices (src/ops/first-user-notices.ts; docs/operations/owner-notices.md, "First real users"):
--   users.notify_tips: the account menu's "Tips for getting my bots used" (/api/me `notifyTips`), apart from
--     notify_offline ("Tell me when a bot has a problem"). Off (a notice's Stop these, or the menu), neither notice goes.
--   users.tips_at: when the owner was last sent a tip (by DM or email): one a day at most, the hello's DM card at
--     go-live (first_users_owners.hello_dm_at) counted too.
--   bot_go_lives.notices: the go-live came after these notices shipped (rows before are false). Only those bots get
--     the "first user besides you" ping.
--   bot_go_lives.first_other_at, first_other_event: when someone other than the bot's owner first used it (a 'used'
--     event, src/ops/queries.ts USAGE_SQL: a command, a button, or something the bot did that people see), and that
--     bot_events row: found by the notice loop, which reads recent events by time, for every bot not live before.
--   bot_go_lives.first_user_due_at: when its "first user besides you" notice may go, worked out once when found: then,
--     or when the owner's quiet hours end.
--   bot_go_lives.follow_up_due_at: when its day-3 follow-up is due, worked out once (the owner's usual hour then);
--     a day later each time the owner's day already had a tip.
--   first_user_notices: each notice, one row per bot, kind and channel: follow_up (the day-3 follow-up, the test arm
--     only) and first_user (its first user besides its owner, everyone), by dm, or by email when the DM didn't go.
--     Claimed `pending` before it is sent, so neither is ever sent twice; then sent, unreachable (a DM Discord won't
--     deliver), failed, skipped (tips turned off, or nothing to say), missed (too late: a first use found long after
--     it happened, a follow-up past its day) or capped (a follow-up the owner's other tips kept off its days). idea:
--     first_user's suggestion, by a small model call (null: none).
--     dm_channel and dm_message: the DM, to settle it once answered. answer and answered_at: what the owner clicked
--     (posted, dismissed, stopped, idea, other).

-- Adding columns takes an access exclusive lock on users and bot_go_lives for a moment (no rewrite: the defaults are
-- constants), and the foreign key a share row exclusive one on users: waiting 5 s at most for each, a deploy behind a
-- long transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table users add column notify_tips boolean not null default true, add column tips_at timestamptz;

alter table bot_go_lives add column notices boolean not null default false;
alter table bot_go_lives alter column notices set default true;
alter table bot_go_lives add column first_other_at timestamptz, add column first_other_event bigint,
  add column first_user_due_at timestamptz, add column follow_up_due_at timestamptz;

create table first_user_notices (
  bot text not null,
  user_id text not null references users (id) on delete cascade,
  kind text not null check (kind in ('follow_up', 'first_user')),
  via text not null check (via in ('dm', 'email')),
  result text not null check (result in ('pending', 'sent', 'unreachable', 'failed', 'skipped', 'missed', 'capped')),
  detail text,
  idea text,
  dm_channel text,
  dm_message text,
  answer text check (answer in ('posted', 'dismissed', 'stopped', 'idea', 'other')),
  answered_at timestamptz,
  at timestamptz not null default now(),
  primary key (bot, kind, via)
);
