-- When a bot first had a page of its own (a ui/ file), in saved code or a draft. Used by the dashboards announcement
-- and its seven-day readout. Stored versions have pages only since 2026-11-08. Earlier draft-only pages cannot be
-- backfilled: their files live in camelRun. be10f038197b9ee9 is compilePages' generated Settings page's sourceHash
-- (FNV-1a of GENERATED_PAGE in src/api/pages.ts); tests/pages-integration.test.ts guards it.
set local lock_timeout = '5s';

alter table app_bots add column page_made_at timestamptz;
comment on column app_bots.page_made_at is 'When the bot first had a page of its own (a ui/ file), in its saved code or its draft';

update app_bots b set page_made_at = first_page.created_at
from (
  select v.bot, min(v.created_at) as created_at from bot_versions v
  where exists (
    select 1 from jsonb_array_elements(v.pages) p
    where (p->>'id', p->>'sourceHash') is distinct from ('index', 'be10f038197b9ee9')
  )
  group by v.bot
) first_page
where b.bot = first_page.bot and b.page_made_at is null;
