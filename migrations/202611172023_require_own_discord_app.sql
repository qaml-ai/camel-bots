-- Existing bots keep their current app. New API-created bots require their own Discord application.
ALTER TABLE app_bots ADD COLUMN own_app_required boolean NOT NULL DEFAULT false;
