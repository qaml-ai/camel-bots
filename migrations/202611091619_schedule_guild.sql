-- Dynamic schedules and alarms retain the server that created them, including previews.
alter table bot_schedules add column guild text;
alter table preview_schedules add column guild text;
