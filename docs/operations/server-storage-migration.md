# Moving existing bots to separate server databases

This is a review plan, not an executable migration. No live bot has been moved by this work.
Illiana must approve the plan and each proposed batch before a production move.

New bots use `storage: "server"`. Template version 21 supplies compatible code for new starts;
updating a live bot's `lib/` files must not switch its storage mode. Version 21 follows Thread A's
version 20 and preserves its moderation dashboard handlers, Actor and Result shapes, and tables.

## Candidates for the first dry runs

Illiana's dashboards lead reported these on 2026-11-11. Recheck live state before selecting a batch.
Thread B's page-access change leaves one-database own-app bots with generated Settings in other
people's servers. A successful storage migration can restore their custom pages.

| Bot | Other people's servers reported | Note |
| --- | ---: | --- |
| `b6520e830dac47996` | 37 | Largest impact; inspect the mixed database before proposing a move. |
| `b3d4634a393743d79` | 6 | Inspect table ownership and code. |
| `b313eaf2c54445bc9` | 3 | Inspect table ownership and code. |
| `b89749a124bffa07e` | 2 | Reported to already filter to its own server; verify. |
| `bba8fdc5b270bc8b1` | 2 | Reported to already filter to its own server; verify. |
| `b32185b75a5b10984` | 1 | Inspect table ownership and code. |
| `b002bfa5a2f8a59fb` | 1 | Inspect table ownership and code. |
| `b0cfd0885e1c30eb1` | 1 | Static member page; added by the dashboards lead's recount. |

The dashboards lead's reconciled snapshot reports eight bots in 53 affected servers. This includes
servers owned by someone else and 28 with a missing or null owner row. The largest bot grew from
36 to 37 servers between the two counts. Recount before a dry run and verify ownership; these
figures do not prove that all eight bots can be moved safely. Bots `b0e3f64cb0c410192` and
`b4245445d1c751552` have owner-only pages and are excluded from this candidate list.
Choose the simplest verified candidate for the first canary, then consider impact when ordering
later batches. Moving the 37-server bot first without understanding its tables would be premature.

## Per-bot review and dry run

1. Record the live release, source snapshot, database snapshot, installed servers, schedules and
   storage mode. Inventory tables and identify server ownership keys, shared data, orphaned rows,
   and rows whose ownership cannot be established. Do not infer ownership merely from which
   server installed the bot first.
2. Classify every table and code path. Server tables need an unambiguous server key or a reviewed
   mapping. Deliberately shared tables need explicit `ctx.shared` use and access checks. Inspect
   DMs, appeals, webhooks, feeds, agent tools and schedules as well as server commands and pages.
   Unclassified rows or inaccessible DM flows block that bot's move.
3. Work from a copy of the snapshot. Write a deterministic per-bot split/copy specification. Keep
   the original database intact. Do not alias it to the first server: that would mix server and
   shared migrations, and leave ambiguous ownership in place.
4. Reconcile row counts and ownership per table. Record excluded rows explicitly. Run migrations
   against every resulting store and check constraints, indexes and sequence values. Module
   migrations keep their own order and checksums; do not flatten them into manifest migrations.
5. Replay representative flows in an isolated preview: two different servers, a user in both,
   custom pages, staff permissions, DMs, appeals, scheduled work and shared integrations. Prove
   that one server cannot read or change another's data. Verify shared flows still work.
6. Compare old null-guild schedules and new server schedules. Specify exactly which jobs are
   retained, cancelled or replaced so no daily job, timer or notification runs twice. Include
   in-flight work and queues in the cutover plan.
7. Present the source change, counts, dry-run evidence, expected behavior changes, cutover and
   rollback commands to Illiana. Obtain approval before the production batch.

## Production cutover and rollback requirements

The implementation must quiesce dispatch, drain or account for in-flight events, and take a final
snapshot before copying. Validate the new stores while dispatch is stopped. Switch the release,
stores and schedules together; resume only when all validation succeeds. A failure before the
switch leaves the old release and database active.

Retain the old release, snapshots and schedule state. Rollback must stop dispatch and explicitly
account for writes accepted after cutover: switching only the code back would silently lose them.
Define the rollback window and whether new writes are replayed, reconciled or require operator
review before approving the batch. Keep an audit record of input/output counts and every step.

After the canary, check real page, command, DM and schedule behavior and error rates before the
next batch. Owners need plain language if behavior changes: "Each server keeps its own data."
Do not ask them to choose a database mode.
