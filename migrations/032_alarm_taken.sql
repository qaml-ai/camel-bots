-- A one-time alarm its owner has started running (src/app/schedules.ts, `take`): kept, under its claim, until the
-- handler has committed (`done`), so an owner that dies mid-handler leaves it for the inbox's retry (src/app/inbox.ts)
-- instead of losing it. No claim is made on a taken alarm; one never done is dropped an hour after it was taken.
alter table bot_schedules add column taken_at timestamptz;
