-- Starting from an idea (src/api/ideas.ts): a link such as /new?prompt=<idea>&ref=<source>, from the sales site, say.
-- Signed out, the idea waits in the sign-in's row (oauth_states.idea_prompt, idea_ref) until Discord sends the person
-- back; signed in, it becomes a bot_ideas row, and the web app's /new?idea=<id> makes its bot, once.
--   bot_ideas.id: random, 32 characters (base64url of 24 bytes).
--   bot_ideas.prompt: the idea as plain text (2,000 characters at most); ref: where the link came from, or null.
--   bot_ideas.claimed_at: when its bot started being made; made_at: when it was; bot: that bot (null after it is deleted).

create table bot_ideas (
  id text primary key,
  owner text not null references users (id) on delete cascade,
  prompt text not null,
  ref text,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  made_at timestamptz,
  bot text references app_bots (bot) on delete set null
);
create index bot_ideas_owner on bot_ideas (owner);
create index bot_ideas_created on bot_ideas (created_at);

alter table oauth_states add column idea_prompt text;
alter table oauth_states add column idea_ref text;
