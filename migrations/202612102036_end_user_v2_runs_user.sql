-- Outstanding runs for one user's help request, and a bucket's newest runs during admission.
set local lock_timeout = '5s';
create index if not exists end_user_v2_runs_user_bucket on end_user_v2_runs (end_user, bucket, created_at desc);
