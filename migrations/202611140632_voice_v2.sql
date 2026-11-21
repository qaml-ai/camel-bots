alter table app_bots add column if not exists voice_v2 boolean not null default false;
alter table voice_calls add column if not exists v2 boolean not null default false;
