-- A retry of a support MCP reply returns its original message; no second reply is queued.
create table support_reply_requests (
  key text primary key,
  content_hash text not null,
  -- Keep the retry tombstone when a message is deleted with its customer account.
  message text not null,
  created_at timestamptz not null default now()
);
