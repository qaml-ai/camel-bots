create table picture_blocks (
  sha256 text unique check (sha256 ~ '^[a-f0-9]{64}$'),
  user_id text unique,
  reason text not null,
  at timestamptz not null default now(),
  "by" text not null,
  check ((sha256 is null) <> (user_id is null))
);
