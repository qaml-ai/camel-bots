-- builder_agents.free_low_day: the UTC day the person was last told their camel-builder's free AI is nearly used up
-- (Builder.freeLow): once a day, whichever of the web chat and a DM gets there first.

alter table builder_agents add column free_low_day date;
