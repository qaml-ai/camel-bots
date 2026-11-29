set local lock_timeout = '5s';

create table bot_transfers (
  id text primary key,
  bot text not null references app_bots(bot) on delete cascade,
  from_owner text not null,
  to_person text not null check (to_person <> from_owner),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days'),
  ended_at timestamptz,
  outcome text check (outcome in ('accepted', 'declined', 'cancelled', 'expired'))
);
create unique index bot_transfers_open on bot_transfers(bot) where ended_at is null;
create index bot_transfers_sent on bot_transfers(bot, created_at);
create index bot_transfers_received on bot_transfers(bot) where outcome = 'accepted';

alter table bot_secrets add column set_by text;
update bot_secrets s set set_by = b.owner from app_bots b where b.bot = s.bot;
-- Legacy inserts also record the current owner. Re-sealing a stored value keeps its setter.
create function stamp_secret_setter() returns trigger language plpgsql as $$
begin
  select owner into new.set_by from app_bots where bot = new.bot;
  return new;
end;
$$;
create trigger bot_secret_setter before insert on bot_secrets
  for each row execute function stamp_secret_setter();

-- Every editor deletion, including cascades and the ban fallback, cancels their offer and removes their keys.
-- Accept closes the offer and updates the owner before deleting the promoted editor's row.
create function end_editor_transfer() returns trigger language plpgsql as $$
declare
  removal jsonb := nullif(current_setting('camel.editor_removal', true), '')::jsonb;
  reason text;
begin
  update bot_transfers set ended_at = now(), outcome = 'cancelled'
    where bot = old.bot and to_person = old.person and ended_at is null;
  if exists (select 1 from app_bots where bot = old.bot and owner <> old.person) then
    reason := coalesce(removal->>'why', case
      when exists (select 1 from users where id = old.person and banned_at is not null) then 'editor_banned'
      when not exists (select 1 from bot_shares where bot = old.bot) then 'unshared'
      else 'editor_removed' end);
    with removed as (
      delete from bot_secrets where bot = old.bot and set_by = old.person returning name
    )
    insert into bot_changes (bot, person, via, kind, detail)
      select old.bot, removal->>'person', removal->>'via', 'secret_removed',
        jsonb_build_object('name', name, 'why', reason) from removed;
  end if;
  return old;
end;
$$;
create trigger bot_transfers_editor_left after delete on bot_collaborators
  for each row execute function end_editor_transfer();

-- The optional deleted-bot history note can fail; a deletion still excludes a concurrent transfer.
alter table app_bots add column deleting_at timestamptz;
alter table bot_agents add column subject text;
update bot_agents a set subject = coalesce((select b.owner from app_bots b where b.bot = a.bot), 'bot:' || a.bot);
-- The reward scan can still recognize prior use after bot_events forgets a member's id.
create table reward_past_people (
  bot text not null references app_bots(bot) on delete cascade,
  person bytea not null,
  first_at timestamptz not null,
  primary key (bot, person)
);
create index if not exists credit_rewards_bot_use on credit_rewards(bot, kind) where kind in ('person', 'server');
create index bot_transfers_sent_accepted on bot_transfers(from_owner, ended_at) where outcome = 'accepted';

-- Older install callbacks could record the signed-in bot owner without identifying the installer.
-- Those servers need a current Discord permission check before the ChatGPT app can add another bot.
alter table bot_installs add column installer_verified_at timestamptz;

-- Separate from the bot's ownership lock. Failed preflight checks consume an attempt too.
create table bot_transfer_limits (
  bot text not null references discord_bots(bot) on delete cascade,
  bucket text not null,
  started_at timestamptz not null default now(),
  attempts integer not null default 1,
  primary key (bot, bucket)
);

alter table made_with_off add column renew_from_credits boolean not null default true;

-- A successful permission lookup can have only a private binding, with no install receipt.
create table install_manage_verdicts (
  owner text not null references users(id) on delete cascade,
  app text not null,
  guild text not null,
  checked_at timestamptz not null default now(),
  primary key (owner, app, guild)
);
