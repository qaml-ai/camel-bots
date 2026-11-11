-- When a bot first had a ui/ file, for the dashboards announcement and its seven-day readout. Released pages have
-- been stored since 2026-11-08; src/ops/pages-backfill.ts fills in saved code from camelRun before the window starts.
-- Both hashes are generated Settings sources (before and after access="guildAdmin"); pages-integration.test.ts guards them.
set local lock_timeout = '5s';

-- Read versions before taking app_bots' ACCESS EXCLUSIVE lock, which lasts until this transaction commits.
create temp table first_bot_pages on commit drop as
  select v.bot, min(v.created_at) as created_at from bot_versions v
  where exists (
    select 1 from jsonb_array_elements(v.pages) p
    where (p->>'id', p->>'sourceHash') is distinct from ('index', 'be10f038197b9ee9')
      and (p->>'id', p->>'sourceHash') is distinct from ('index', 'ea66914f68905f22')
  )
  group by v.bot;

alter table app_bots add column page_made_at timestamptz;
comment on column app_bots.page_made_at is 'When the bot first had a page of its own (a ui/ file), in its saved code or its draft';

update app_bots b set page_made_at = first_page.created_at
from first_bot_pages first_page
where b.bot = first_page.bot and b.page_made_at is null;
