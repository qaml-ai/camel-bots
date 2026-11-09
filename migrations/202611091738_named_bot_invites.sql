-- Named editor invites (src/api/sharing.ts): one Discord username, one use. Making an invite does not share the bot;
-- its first editor joining does. Old links stop working, and each username can have one pending invite per bot.
alter table bot_invites
  add column for_username text,
  add column used_by text references users (id) on delete set null,
  add column used_at timestamptz;

alter table bot_invites drop constraint bot_invites_bot_fkey;
alter table bot_invites add constraint bot_invites_bot_fkey foreign key (bot) references app_bots (bot) on delete cascade;

update bot_invites set revoked_at = now() where revoked_at is null and for_username is null;

create unique index bot_invites_pending_username on bot_invites (bot, for_username)
  where revoked_at is null and used_at is null;
