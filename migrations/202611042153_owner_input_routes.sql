create table bot_owner_input_routes (
  input_id text primary key,
  bot text not null references app_bots(bot) on delete cascade,
  requester text not null references users(id),
  agent text not null,
  request_id text not null
);
create index bot_owner_input_routes_requester on bot_owner_input_routes(bot,requester);
alter table bot_workers add column implementation_requester text references users(id) on delete set null;

alter table bot_authoring_requests add column files jsonb not null default '[]'::jsonb;

alter table bot_implementation_requests add column delivered_requests text[] not null default '{}';

alter table bot_owner_input_routes add column release boolean not null default false;
alter table bot_owner_input_routes add column saved_hash text;
alter table bot_owner_input_routes add column saved_snapshot text;
