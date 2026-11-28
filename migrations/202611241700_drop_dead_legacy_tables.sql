-- Drop dead legacy tables (verified 0 code references and safe on production RDS):
--   bot_log:                dead pre-workerd WAL rows
--   voice_speech_costs:     dead v1 voice speech cost rows
--   bot_workers:            dead v1 interactive worker rows
--   preview_voice_sessions: dead live voice preview session rows
DROP TABLE IF EXISTS bot_log, voice_speech_costs, bot_workers, preview_voice_sessions;
