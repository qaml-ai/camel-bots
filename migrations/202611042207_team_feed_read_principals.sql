-- This short-lived quota now belongs to a person or a team billing subject.
-- Expired rows are pruned by Feeds; a polymorphic subject cannot reference users alone.
alter table feed_reads drop constraint feed_reads_owner_fkey;
