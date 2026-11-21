alter table builder_agents add column runtime text not null default 'v1'
  check (runtime in ('v1', 'hold', 'v2'));
