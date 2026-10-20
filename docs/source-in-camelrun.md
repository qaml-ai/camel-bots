# Bot source lives in camelRun only

Decision (Miguel, 2026-10-09): a bot's source is stored in camelRun projects only. A saved draft and a released
version are camelRun snapshots of the bot's draft volume. camel-bots keeps the built bundle each version runs
(`bot_versions.script`, `manifest`), so running bots never need camelRun. `bot_files` and `bot_version_files` go, after
a verified one-time migration.

## Schema

Phase 1 (migration 016, additive):

- `app_bots.saved_snapshot text`: the snapshot that is the bot's saved code (the last `save`, or a rollback's).
  `saved_seq` and `saved_at` stay (unsaved changes = the volume's seq moved since).
- `app_bots.saved_hash text`: `sourceHash` of the saved code, computed at save. It replaces the `DRAFT_HASH` SQL over
  `bot_files`, so `draftChanged` (saved code ≠ released code) needs no camelRun call.
- `bot_versions.snapshot text`: the pinned snapshot a version was built from (label `v<N>`); null for versions with
  no recorded source. `source_hash` stays.

Phase 2 (migration 017, once `scripts/migrate-source.ts --verify` was clean on prod): `bot_files` and
`bot_version_files` are dropped, with the fallback reads and the migration code.

## What reads what

| | phase 1 (fallback while unmigrated) | after phase 2 |
| --- | --- | --- |
| live events, schedules, agents | `bot_versions.script` | same: no camelRun |
| `save` (publishTool) | writes the snapshot id, seq and hash to `app_bots`; nothing to `bot_files` | same |
| saved code: web files/view/download, owner preview, `check` without a draft | `saved_snapshot` via `readAll({snapshot})`, else `bot_files`, else the template | snapshot, else the template |
| release (new version) | bundles the saved snapshot's files, keeps them as a pinned snapshot (`release: v<N>`), stores script + manifest + `snapshot` | same |
| release of an earlier version, rollback's new version | its stored script; the copy points at the same pinned snapshot | same |
| version files, file view, download (zip), `versions` and `read_version_file` tools | `bot_versions.snapshot`, else `bot_version_files` | snapshot only |
| rollback | `restore(snapshot)` into the draft, and it becomes the saved snapshot | same |
| incompatible rollback | a `before-restore:` snapshot, then `restore(snapshot)` into the draft; the saved code stays | same |
| new bot | `saved_snapshot` null = the template (in code); the project is made from it when first opened or released | same |

A release pins the saved snapshot it read and bundled, so it never needs to upload the sources again. The snapshot
may also hold scratch files, which the build ignores. A never-saved template gets a new pinned snapshot. Publish's
pruning (last 20 saves) never deletes pinned snapshots.

## When camelRun is down

- Running bots: unaffected. Events, schedules and agent turns load `bot_versions.script`. Releasing an *earlier*
  version, a rollback whose draft restore fails (logged, as now) and pausing also keep working.
- Degraded, with a 503 `source_unavailable` and a clear message: viewing or downloading source, saving, previews,
  `check`, a new release (it bundles the saved snapshot), the builder's file tools.
- `draftChanged` and the versions list still answer (from `saved_hash`, `source_hash`, and `bot_versions`). The
  `versions` tool lists a version's files only when camelRun answers; otherwise it says so.

## One-time migration (done; `scripts/migrate-source.ts` and `Drafts.migrate` are in git history)

Per bot, idempotent and resumable; the node also runs it for a bot the first time that bot's source is needed, so from
the phase 1 deploy on, nothing writes the legacy tables and nothing reads two stores for one bot.

1. The draft project: the bot's `draft_volume`, or a keyed one made now (`draftKey`, seeded from `bot_files`).
2. Each version with rows in `bot_version_files` and no `bot_versions.snapshot`: a snapshot made from exactly those
   files (camelRun's snapshot-from-contents: the live draft is untouched), pinned, labelled `release: v<N>`.
3. The saved code (`bot_files`), when `saved_snapshot` is null: the latest version snapshot with the same files, else a
   snapshot of its own (`published:migrated`), so a draft that differs from its volume keeps both.
4. Verify before recording: `readAll({snapshot})` must list exactly the expected paths, each with the sha256 of the
   Postgres content. Only then is the id written. A mismatch force-deletes that snapshot, records nothing for it, and
   the bot is reported.

The script: a dry run by default (what it would do per bot: project new or existing, versions, saved reuse/own, and
no writes); `--apply` moves; `--verify` re-checks every bot that had legacy rows (each version's snapshot against
`bot_version_files` by sha256; legacy saved code has a saved snapshot). `--bot <id>` limits it to one bot. The old
tables stay until `--verify` passes on prod; then phase 2 drops them. Prod runs, and the phase 1 deploy (which moves
bots lazily), need Miguel's OK.

## camelRun (camelrun-dx-2's pinned-snapshots PR)

Snapshots from given contents (`files`), `pinned` (publish's pruning skips them; their own cap of 10,000 per volume),
`labels`, and a forced delete of a pinned one. A release snapshots what it bundled from contents, pinned, so no PATCH
is needed; a rollback's copy shares its version's snapshot.
