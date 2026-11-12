-- Existing bots keep their storage mode. API-created bots require separate server databases.
ALTER TABLE app_bots ADD COLUMN server_storage_required boolean NOT NULL DEFAULT false;
