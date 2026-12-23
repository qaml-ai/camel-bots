-- A disconnected call can still be waiting for camelRun to acknowledge its end.
-- Keep its session for retries without listing it or authorizing live voice tools.
set local lock_timeout = '5s';
alter table voice_calls
  drop constraint voice_calls_state_check,
  add constraint voice_calls_state_check check (state in ('joining', 'live', 'leaving'));
