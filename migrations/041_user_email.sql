-- Reaching people by email (src/api/user-email.ts): owner notices, and the team's replies when an operator asks. The
-- address is the verified one Discord gives at sign-in (users.email, 036).
--   users.email_off_at: when they unsubscribed from all camel bots email (the link in every email, or the account menu).
--   team_messages.emailed_at: when the reply was emailed too (scripts/ops.ts reply --email).

alter table users add column email_off_at timestamptz;
alter table team_messages add column emailed_at timestamptz;
