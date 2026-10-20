-- Announcements (src/shared/announcements.ts, src/api/announcements.ts): a bar above the message box in the chat with
-- camel-builder about something new, the first being voice bots (voice-2026-10). One row per person and announcement,
-- from the first time it showed them; kept past ops_events' 14 days, so it can be read later. The next announcement
-- takes a new id and the same table.
--   shown_at: when it first showed.
--   closed: tried (its button, Try it) or dismissed (×), and closed_at when: it never shows again after either.

-- The foreign key takes a share row exclusive lock on users for a moment: waiting 5 s at most, a deploy behind a long
-- transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table user_announcements (
  user_id text not null references users (id) on delete cascade,
  announcement text not null,
  shown_at timestamptz not null default now(),
  closed text check (closed in ('tried', 'dismissed')),
  closed_at timestamptz,
  primary key (user_id, announcement)
);
