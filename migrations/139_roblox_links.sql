-- Roblox accounts people linked to their Discord accounts (src/app/roblox-links.ts), on camel's link page
-- (/roblox/link, src/api/roblox-link.ts): one per Discord user, read by every bot in a server they share
-- (ctx.roblox.linked) until they unlink it there. `via`: how they proved the account is theirs, `oauth` (Roblox's sign-in)
-- or `profile` (a code put in its profile description). No Roblox tokens are kept.

create table roblox_links (
  discord_user text primary key,
  roblox_user bigint not null,
  roblox_name text not null,
  display_name text not null,
  via text not null check (via in ('oauth', 'profile')),
  linked_at timestamptz not null default now()
);
create index roblox_links_roblox_user on roblox_links (roblox_user);
