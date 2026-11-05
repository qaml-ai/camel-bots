-- Weekly videos wait for the team (docs/creators.md#weekly-videos). A video is waiting while approved_at and
-- rejected_at are both null; approving one starts the creator's next week. note: the team's own words, sent in the DM.
alter table creator_videos add column approved_at timestamptz, add column approved_by text, add column note text;
-- Until now every video counted when it was added.
update creator_videos set approved_at = added_at where rejected_at is null;
create index creator_videos_waiting on creator_videos(added_at, id) where approved_at is null and rejected_at is null;
-- The team's own words with an application's approval or decline, sent in the DM.
alter table creators add column decision_note text;
