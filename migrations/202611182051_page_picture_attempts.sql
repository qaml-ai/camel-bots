-- Charged before checking or redrawing an upload; refusals keep their attempt.
-- No bot key or foreign key: one person's rolling hour spans bots, servers and previews.
set local lock_timeout = '5s';
create table page_picture_attempts (
  uploader text not null,
  attempted_at timestamptz not null default clock_timestamp()
);
create index page_picture_attempts_user on page_picture_attempts (uploader, attempted_at);
