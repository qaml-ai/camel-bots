# Drafts as camelRun projects

Since superseded in part: bot source now lives in camelRun only, as snapshots (docs/source-in-camelrun.md);
`bot_files` and `bot_version_files` below are the legacy tables it migrates from.

camelRun projects (`@camelai/run`: `runtime.projects`, `publishTool`) are a volume per project, a snapshot-and-check
publish step, and a tool the model calls to publish. A bot's draft already was a volume of its own; this moves the
plumbing around it onto the SDK's.

## What changes

- **A bot's draft is a project.** `app_bots.draft_volume` stays the record of it, and `projects.get(draft_volume)` is
  its project. A bot with none yet gets one from `projects.create({ key, template })`: the key is `bot-<id>` in
  production and `bot-<8 hex of sha256(host)>-<id>` anywhere else (environments share a camelRun tenant, as
  `userAgentKey` says), and the template is the bot's saved code. The key makes creation idempotent, so the row-lock
  transaction that kept two nodes from making two volumes goes.
- **`save` is `publishTool`.** It takes no arguments: the project is the draft camelRun has at `/bot` for the calling
  agent (its signed identity, then its mounts), and must be one of its owner's bots. `validate` is camel-bots' own
  check (paths, sizes, bundle, typecheck), with problems as `file:line: message`, and hands the draft and its handlers on
  to `store` (`{ problems, data }`), which writes `bot_files` and
  `saved_seq` (the snapshot's seq) in one transaction, unless the saved code is from a later snapshot already (two
  saves crossing, or a retried call re-storing its version). What was checked is exactly what was stored: the
  snapshot. A failed save is the tool's error, its problems one a line; the chat's step says "Found N problems".
- **`check` and `preview`** read the draft with `volume.readAll()`: one read at one seq. `Drafts.read`'s
  re-read-if-seq-moved loop goes.
- **Mounting stays `mountDraft`** (PUT mounts under the owner's lock). There is one camel-builder per user and
  `open_bot` swaps `/bot` mid-turn; `project.mount()` is for an upsert, and `remount: true` applies only between turns.
  The workspace already stays beside `/bot`.
- **Releases, rollbacks and Postgres storage are unchanged**: `bot_files` is the saved code, `bot_version_files` a
  release's sources. Project snapshots are save points (the last 20 kept), never what runs.

## Existing drafts

No data migration. A keyed volume's id is derived from its key (`vol_<sha256(tenant:key)>`), so an existing draft
volume can't take a key, and copying every draft into a keyed volume would move files under live builders for nothing.
Existing bots keep their `draft_volume` id, which is already a project's id; only bots without a draft get a keyed one.
`saved_seq` keeps its meaning (a snapshot doesn't move a volume's seq), so "unsaved changes" is unaffected.

## Rollback of an incompatible version

Rollback refuses a version whose script no longer loads (409 `version_incompatible`). Its sources (`bot_version_files`)
then go into the draft instead (`Drafts.bringBack`), after a `before-restore:v<version>:<time>` snapshot of the draft
(the last 5 kept), and the 409 says camel-builder can fix it; the saved code stays as it was. Project snapshots can't
be the source of an old version: releases are built from `bot_files`, and save snapshots are pruned at 20, so the
version's files are written (camelRun's in-place `restore` is for going back to a snapshot of the draft itself).

## Dead code

`Drafts.read`, its `Draft` type and retry loop, the row-lock creation transaction, and `save`'s `bot` argument.
