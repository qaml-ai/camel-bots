-- A bot belongs to one person or one team. The creator is history, never an access grant.
create table teams (
  id text primary key,
  name text not null check (length(trim(name)) between 1 and 100),
  billing_subject text not null unique,
  created_by text not null references users(id),
  policy_epoch bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table team_members (
  team_id text not null references teams(id) on delete cascade,
  user_id text not null references users(id) on delete cascade,
  role text not null check (role in ('owner','admin','member')),
  -- Reserved for a future atomic spend policy. NULL means no member cap; no UI sets this yet.
  spend_limit_credits bigint check (spend_limit_credits >= 0),
  created_at timestamptz not null default now(),
  primary key (team_id,user_id)
);
create index team_members_user on team_members(user_id,team_id);

create table team_invites (
  id text primary key,
  team_id text not null references teams(id) on delete cascade,
  token_hash text not null unique,
  user_id text,
  role text not null check (role in ('admin','member')),
  created_by text not null references users(id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_by text references users(id),
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check ((accepted_at is null) = (accepted_by is null))
);
create index team_invites_pending on team_invites(team_id,expires_at) where accepted_at is null and revoked_at is null;

alter table app_bots alter column owner drop not null;
alter table app_bots add column team_id text references teams(id);
alter table app_bots add column created_by text references users(id);
update app_bots set created_by=owner;
alter table app_bots alter column created_by set not null;
-- New personal bots already set owner; keep existing insertion callers compatible.
create function app_bot_creator() returns trigger language plpgsql as $$
begin
  if new.created_by is null then new.created_by := new.owner; end if;
  return new;
end;
$$;
create trigger app_bot_creator before insert on app_bots for each row execute function app_bot_creator();
alter table app_bots add constraint app_bots_one_principal check ((owner is not null) <> (team_id is not null));
alter table app_bots add column team_visibility text not null default 'team' check (team_visibility in ('team','restricted'));
create index app_bots_team on app_bots(team_id) where team_id is not null;

create table team_bot_members (
  bot text not null references app_bots(bot) on delete cascade,
  user_id text not null references users(id) on delete cascade,
  primary key (bot,user_id)
);

-- Audit survives removal of a member and deletion of a bot; never store message bodies or tokens.
create table team_audit (
  id text primary key,
  team_id text references teams(id),
  bot text,
  actor text not null,
  action text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index team_audit_bot on team_audit(bot,created_at desc);
create index team_audit_team on team_audit(team_id,created_at desc);
