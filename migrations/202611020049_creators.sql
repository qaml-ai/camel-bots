create table creators (
  user_id text primary key references users(id) on delete cascade,
  status text not null check (status in ('pending', 'approved', 'declined', 'removed')),
  code text not null unique check (code = upper(code)),
  social_url text not null,
  video_url text not null,
  disclosure_agreed_at timestamptz not null,
  applied_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by text,
  decline_reason text,
  active_until timestamptz,
  limits_on boolean not null default false,
  limits_dirty boolean not null default false,
  ending_notified_for timestamptz,
  ended_notified_for timestamptz,
  views integer not null default 0
);
create index creators_pending on creators(applied_at, user_id) where status = 'pending';
create index creators_approved on creators(active_until, user_id) where status = 'approved';

create table creator_makers (
  friend text primary key references users(id) on delete cascade,
  creator text not null references users(id) on delete cascade,
  counted boolean not null,
  at timestamptz not null default now()
);
create index creator_makers_creator on creator_makers(creator);

create table creator_videos (
  id bigserial primary key,
  creator text not null references users(id) on delete cascade,
  url text not null,
  url_key text not null unique,
  added_at timestamptz not null default now(),
  rejected_at timestamptz,
  rejected_by text,
  reject_reason text
);
create index creator_videos_creator on creator_videos(creator, added_at desc);
