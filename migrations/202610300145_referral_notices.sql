alter table users add column notify_referrals boolean not null default true;
alter table referrals add column referrer_notified_at timestamptz;
