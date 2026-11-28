-- Drop verified dead columns on app_bots (0 code references across src/, scripts/, tests/, web/):
--   app_bots.draft_volume: retired v1 CamelRun draft volume id (replaced by repo_id)
--   app_bots.voice_v2:     retired voice v2 opt-in flag (voice v2 is now universal)
alter table app_bots
  drop column if exists draft_volume,
  drop column if exists voice_v2;
