-- ops_findings.hits: how many times what a finding found happened, for the checks that count it (Finding.hits): a
-- person's refusals that day, a breaker's trips. One row per key kept only the first sight of them (59 breaker notices
-- in 30 days read as a handful of rows). Null: the check doesn't count them.

alter table ops_findings add column hits integer;
