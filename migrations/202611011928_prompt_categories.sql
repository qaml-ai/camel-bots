-- What people ask for, as a category graph, for the team's dashboard (src/ops/prompt-categories.ts; the ops tool
-- `prompt_categories`): the ideas a create-flow link carried (`bot_ideas.prompt`), each put in one node of the graph by
-- the decision model (TypeSafe's Jev, through camelRun's POST /v1/decisions), on whichever node holds
-- `ops:categories`. Reading the ideas for this was approved by the founder on 2026-11-01, lifting the 2026-10-12
-- restriction (docs/operations/data-handling.md, "Who can read it"). The ideas are the ones a `/new?prompt=` link
-- carried, which is all `bot_ideas` holds: the create flow's own words go to camel-builder and never here.
--   prompt_categories: the graph: a slug (stable, what the model chooses), a label, whose parent is another node (null at
--     the top), and what the model judges the option by ("" judges it by its label alone). Seeded from the profiler's
--     categories and their children; nodes nothing is put in may be retired rather than deleted, so a day's counts keep
--     their node: a node with either is retired (retired_at), never deleted, so the day's counts keep it.
--   prompt_category_days: counts by UTC day, node and source: how many prompts, how many the model was unsure fit the
--     graph (fits < 0.5: candidates for a new node), and the mean confidence of the choice.
--   prompt_categorized: one row per prompt read, which is also what keeps one from being read twice (its ref: 'idea:<id>';
--     'builder:<agent>:<index>' when builder conversations are read too). No prompt's text is kept: its node, how sure the
--     model was, and when.
-- The month's spend is ops_state 'prompt_category_spend'.

create table prompt_categories (
  -- A slug is an option's name in a decision: letters, digits and _ (camelRun: at most 64 characters).
  slug text primary key check (slug ~ '^[a-z0-9_]{1,64}$'),
  label text not null check (label <> ''),
  parent text references prompt_categories (slug) on delete restrict,
  description text not null default '',
  seeded boolean not null default false,
  -- Set instead of deleting a node: nothing is put in it from then on, and the days it counted stay.
  retired_at timestamptz,
  created_at timestamptz not null default now(),
  -- What the model judges the option by: camelRun refuses a criterion over 1,000 characters, and one bad node would fail
  -- every call, every round.
  check (char_length(label) + char_length(description) <= 1000)
);

create table prompt_category_days (
  day date not null,
  -- Restrict, not cascade: a day's counts are the reason a node is retired rather than deleted.
  slug text not null references prompt_categories (slug) on delete restrict,
  source text not null check (source in ('idea', 'builder')),
  prompts integer not null,
  unsure integer not null default 0,
  confidence numeric,
  primary key (day, slug, source)
);

create table prompt_categorized (
  ref text primary key,
  source text not null check (source in ('idea', 'builder')),
  day date not null,
  -- No foreign key: a node retired from the graph keeps the rows that were put in it.
  slug text not null,
  confidence numeric,
  fits numeric,
  at timestamptz not null default now()
);
create index prompt_categorized_at on prompt_categorized (at);

insert into prompt_categories (slug, label, parent, description, seeded) values
  ('moderation', 'Moderation', null, 'Warns, kicks, bans, timeouts, deletes or filters messages. Use it when the idea names moderation as a whole, not one of its sub-options.', true),
  ('moderation_automod', 'Auto-moderation', 'moderation', 'Catches spam, raids or nukes automatically, and logs what it caught.', true),
  ('moderation_verify', 'Verification and gated roles', 'moderation', 'A Verify button, or a check before someone gets a role and sees the server.', true),
  ('staff', 'Staff tools', null, 'Tools for a server''s staff team as a whole, not one of its sub-options.', true),
  ('staff_applications', 'Staff applications', 'staff', 'A form or form flow to apply for a position, reviewed by staff.', true),
  ('roleplay', 'Roleplay', null, 'Character-driven servers: roleplay systems, characters, in-character actions and dice.', true),
  ('support', 'Support and tickets', null, 'A help desk, a contact form or a report to staff, as a whole; not one of its sub-options.', true),
  ('support_tickets', 'Ticket systems', 'support', 'A private channel or thread per request, closed and archived.', true),
  ('economy', 'Economy and progression', null, 'Currency, shops, XP, levels, inventories and rewards, as a whole; not one of its sub-options.', true),
  ('economy_cards', 'Collectible cards', 'economy', 'Collecting, trading or opening packs of cards, player or character cards.', true),
  ('economy_currency', 'Currency and shops', 'economy', 'A balance, earning and spending it in a shop, gambling or daily rewards.', true),
  ('games', 'Games and minigames', null, 'Games people play in the server, as a whole; not one of its sub-options.', true),
  ('games_trivia', 'Trivia and quizzes', 'games', 'Questions with answers, scores and a leaderboard.', true),
  ('games_minigames', 'Minigames and tournaments', 'games', 'Rolls, duels, tournaments, brackets, pick''em and betting games (not trivia).', true),
  ('games_game_servers', 'Game-server lookups', 'games', 'Reading a Minecraft, Roblox, FiveM or Source server''s status or players.', true),
  ('ai_chat', 'AI chat and characters', null, 'Bots that talk with memory or a personality, in chat or voice, as a whole; not one of its sub-options.', true),
  ('ai_chat_voice', 'Voice characters', 'ai_chat', 'Joining a voice call, speaking aloud, recaps or notes of a call.', true),
  ('community', 'Community', null, 'Welcome messages, announcements, events, giveaways, confessions, birthdays, as a whole; not one of its sub-options.', true),
  ('community_welcome', 'Welcome and roles', 'community', 'A greeting when someone joins, and giving them roles or a colour.', true),
  ('community_giveaways', 'Giveaways', 'community', 'A prize, a button to enter, a random draw and winner announcements.', true),
  ('community_events', 'Events and birthdays', 'community', 'Scheduled event posts and sign-ups, birthdays and countdowns (not a plain timer: utility_reminders).', true),
  ('community_confessions', 'Anonymous posts', 'community', 'Confessions or anonymous messages with no sender shown, and replies in threads.', true),
  ('utility', 'Utilities', null, 'Plain tools, as a whole: alerts, logs, archives, search, translations; not one of its sub-options.', true),
  ('utility_alerts', 'Feeds and alerts', 'utility', 'Watching a page, feed or stream and posting when something changes.', true),
  ('utility_logging', 'Logging and archives', 'utility', 'Saving messages, edits or deletions, and showing them back on request.', true),
  ('utility_reminders', 'Reminders and timers', 'utility', 'Timed messages, countdowns and recurring posts.', true),
  ('other', 'Everything else', null, 'Anything no other option covers: a kind of bot none of them names.', true);
