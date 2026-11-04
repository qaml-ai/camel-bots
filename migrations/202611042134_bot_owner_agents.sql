-- One fixed-principal coordinator per bot; only its implementation child shares the draft.
alter table bot_workers drop constraint bot_workers_owner_fkey;
alter table bot_workers add column implementation_agent text;
alter table bot_workers add column requester text references users(id) on delete set null;
alter table bot_workers add column generation integer not null default 1;
create table bot_authoring_requests (
  id text primary key, bot text not null references app_bots(bot) on delete cascade,
  requester text not null references users(id), parent_agent text not null,
  billing_subject text not null, task text not null, created_at timestamptz not null default now()
);
create index bot_authoring_requests_bot on bot_authoring_requests(bot,created_at desc);

-- HTTP mutations enter the same owner queue; command payloads are set by authenticated code.
create table bot_owner_commands (
 id text primary key, bot text not null references app_bots(bot) on delete cascade,
 requester text not null references users(id), agent text not null, implementation_agent text,
 action text not null check(action in ('check','rollback','reset-preview','release')),
 payload jsonb not null, result jsonb, created_at timestamptz not null default now()
);

-- A completion is routed back to the front that requested it, never another member's chat.
create table bot_implementation_requests (
 request_id text primary key, bot text not null references app_bots(bot) on delete cascade,
 requester text not null references users(id), front_agent text not null, implementation_agent text not null,
 delivered_at timestamptz, created_at timestamptz not null default now()
);
