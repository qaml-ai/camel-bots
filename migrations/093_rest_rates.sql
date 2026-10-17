-- Each node's rate of requests against the shared app's global REST limit, published every 5 s, so the others know
-- what is left of Discord's 50 a second (src/app/node.ts, globalAllowance in src/discord/rest.ts). Expand-only: nodes
-- from before this neither write nor read it, and are taken to use an even split.
alter table app_nodes add column if not exists rest_per_second real;
alter table app_nodes add column if not exists rest_at timestamptz;
