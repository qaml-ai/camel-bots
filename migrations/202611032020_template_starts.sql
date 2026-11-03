-- A page's template start, its assignment, bot and first answer. Keep the experiment after the link expires.
create table template_starts (
  id text primary key,
  owner text not null references users (id) on delete cascade,
  slug text not null,
  picks text[] not null default '{}',
  arm text not null check (arm in ('template', 'control')),
  bot text references app_bots (bot) on delete set null,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  made_at timestamptz,
  delivered_at timestamptz,
  answer text,
  templated boolean not null default false,
  -- The web resolves add-on ids to sentences; the server compares the first message to these exact words.
  picked_message text,
  -- A control redirect is consumed once by the create page, without enrolling it again.
  landed_at timestamptz
);
create index template_starts_owner on template_starts (owner);
create index template_starts_created on template_starts (created_at);
