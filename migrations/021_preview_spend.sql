-- What previews' AI costs (src/app/ai.ts): paid from the bot owner's camel-builder budget, never the bot's.
--   builder_preview_spend: each person's preview AI spend per UTC day, which counts towards their camel-builder budget
--     with their builder's own turns (Builder.admit, Builder.previewBudget).
--   preview_runs.cost_usd: what a run's AI cost.

create table builder_preview_spend (
  owner text not null references users (id) on delete cascade,
  day date not null,
  usd numeric not null default 0,
  primary key (owner, day)
);

alter table preview_runs add column cost_usd numeric not null default 0;
