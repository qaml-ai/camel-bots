create table creator_profiles (
  user_id text not null references creators(user_id) on delete cascade,
  platform text not null,
  handle text not null,
  url text not null,
  key text not null unique,
  added_at timestamptz not null default now(),
  primary key(user_id, key)
);

alter table creators add column video_author text;
alter table creators add column video_check text check (video_check in ('link', 'lookup', 'unchecked'));
alter table creator_videos add column author text;
alter table creator_videos add column author_check text check (author_check in ('link', 'lookup', 'unchecked'));
update creators set video_check = 'unchecked';
update creator_videos set author_check = 'unchecked';

-- Older applications supplied one link. Removal frees profiles; keep the earliest remaining duplicate claim.
with urls as (
  select user_id, applied_at,
    regexp_replace(regexp_replace(btrim(social_url), '^((?:https://)?[^/:?#]+):443([/?#]|$)', '\1\2', 'i'),
      '^(http://[^/:?#]+):80([/?#]|$)', '\1\2', 'i') as url
  from creators where status <> 'removed'
), links as (
  select user_id, applied_at,
    regexp_replace(regexp_replace(regexp_replace(url, '^https?://', '', 'i'), '[?#].*$', ''), '/+$', '') as link
  from urls
), matches as (
  select *,
    regexp_match(link, '^(?:www\.|m\.)?tiktok\.com/@([A-Za-z0-9._-]{1,50})$', 'i') as tiktok,
    regexp_match(link, '^(?:www\.|m\.)?youtube\.com/(@[A-Za-z0-9._-]{1,50}|(?:c|user|channel)/[A-Za-z0-9._-]{1,50})$', 'i') as youtube,
    regexp_match(link, '^(?:www\.|m\.)?instagram\.com/([A-Za-z0-9._-]{1,50})$', 'i') as instagram,
    regexp_match(link, '^(?:www\.|m\.)?(?:x|twitter)\.com/([A-Za-z0-9._-]{1,50})$', 'i') as x
  from links
), profiles as (
  select *, case when tiktok is not null then 'tiktok' when youtube is not null then 'youtube'
    when instagram is not null and lower(instagram[1]) not in ('p','reel','reels','explore') then 'instagram'
    when x is not null and lower(x[1]) not in ('home','i','search') then 'x' else 'other' end as platform
  from matches
), handles as (
  select *, case platform when 'tiktok' then tiktok[1] when 'youtube' then ltrim(youtube[1], '@')
    when 'instagram' then instagram[1] when 'x' then x[1]
    else lower(split_part(link, '/', 1)) || substr(link, length(split_part(link, '/', 1)) + 1) end as handle
  from profiles
)
insert into creator_profiles(user_id, platform, handle, url, key, added_at)
select user_id, platform, handle,
  case platform when 'tiktok' then 'https://www.tiktok.com/@' || handle
    when 'youtube' then 'https://www.youtube.com/' || case when youtube[1] like '@%' then '@' else '' end || handle
    when 'instagram' then 'https://www.instagram.com/' || handle
    when 'x' then 'https://x.com/' || handle else 'https://' || handle end,
  platform || ':' || lower(handle), applied_at
from handles order by applied_at, user_id
on conflict do nothing;

-- Creators' extra now goes to camel-builder alone (875 credits on top of everyone's 175): post every active creator's
-- allowances again, which also clears the raised bot amount the first version set.
update creators set limits_dirty = true where status = 'approved' or limits_on;
