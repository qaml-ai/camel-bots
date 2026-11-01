# Proposal: how template fixes reach existing bots (2026-10-30)

Recommendation: build option 3 (automatic update of untouched files, for fixes marked safety), with option 2 (update on request, with preview) for everything else. Option 1 (notice to owner) comes free. About 2-3 days plus tests.

Facts from code (read-only, via Codex):
- Each bot owns copied lib/core, lib/<module>, bot.ts, NOTES.md (templates/README.md:14). Only CORE_VERSION=2 is recorded (version.ts:1, assemble.ts:216). No module versions, no per-file original hashes (aggregate source hash only, bots.ts:211).
- Each use_template call reconsiders core files: missing copied, identical skipped, differing = conflict, left alone (assemble.ts:229, 268, 277). Existing modules skipped by index.ts.
- Release is owner-triggered (builder.ts:2589, api.ts:1054, builder.ts:3237); bots.ts:2115 builds and activates.
- No safety/normal classification of fixes exists (assemble.ts:18 `offered` is module availability only).

Options:
1. Notice to owner. Sees one message. Breaks nothing, but most will ignore it.
2. Update on request with preview. Sees "here's what changes" + Yes. Risk: half-applied fix when files edited; restart.
3. Automatic for untouched files, safety fixes only, told afterward, can undo. Risk: behavior change, hence safety/permission only.

Which fixes: safety, crisis, permission go to all bots (edited files get a notice). Bug fixes via option 2. Features and new modules stay opt-in.

Needed for option 3: record each copied file's original hash at build time; tag fixes safety/normal in a changelog; an "apply fixes" step on next release or on request.

Gap: already-built bots have no original hashes; treat a file as untouched only if it exactly matches an older template version. Start recording hashes now.
