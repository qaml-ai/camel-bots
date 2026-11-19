# Template updates

Every 30 minutes, the holder of `ops:template-updates` checks 20 live bots.
It applies pending safety fixes together, only to template files the owner has not edited.
It checks the code before publishing; drafts in progress wait.
Other fixes need the owner's request; data fixes need a manual update.
Owners hear through the existing problem DM and email, with their opt-out and quiet hours.

`TEMPLATE_AUTO_UPDATES=on` enables automatic updates. Anything else, including unset, is off.
`TEMPLATE_AUTO_UPDATES_BATCH` changes the number per pass; a positive integer, default 20.
The loop reads both settings each pass. In production, change `app_env` in `prod.tfvars` through
`infra/apply.sh`, as in [Changing production settings](README.md#changing-production-settings-infraapplysh).
The apply rolls the tasks onto the new settings.

Read first, then turn on:

1. Run `scripts/ops.ts template-updates` (`--json` for JSON; `--bot <id>` for one bot).
   One command reads every page and combines the totals and bot lines, including in JSON. It reads only.
   Even while off, it shows what turning automation on would do, with `enabled: false`.
2. Set `TEMPLATE_AUTO_UPDATES=on` through the settings procedure above.
3. Watch `scripts/ops.ts template-updates` and `scripts/ops.ts notices`. Check `template_updates.notice`
   and `permission_notices` for delivery results. Template notices are delivered by the owner-notices poll.
4. To turn it off, remove `TEMPLATE_AUTO_UPDATES` through the same procedure. Pending notices can still be delivered.

`GET /ops/template-updates` requires the usual ops token. `?limit=<n>` defaults to 50, capped at 200.
Bots are ordered by id; `?after=<bot id>` starts after that bot. `next` is the last bot id when more remain,
or null at the end. Totals by action and reason cover that page. `?bot=<id>` selects one bot.
It creates no decisions, releases or snapshots and takes no update locks. It is not an MCP tool.

| Reason code | Meaning |
|---|---|
| `ready` | Untouched files with safety fixes. Would apply after checks |
| `current` | Already uses the current template files |
| `not_template_bot` | No `lib/core/index.ts` in the live sources |
| `no_source` | Live sources were not recorded, or no app bot row exists |
| `unreadable` | Reading the live sources or draft failed |
| `edited` | The owner edited or deleted a file. Needs a manual merge |
| `normal_fix` | Other fixes come with the safety fixes. The owner must request them together |
| `manifest_changed` | A safety fix changes commands or permissions. The owner must approve it |
| `manual_data` | A fix changes stored data. This path cannot apply it |
| `draft_in_progress` | Saved or unsaved changes, a builder open in the last 30 minutes (automatic only), or a busy worker. Checked again after six hours |
| `already_tried` | This bot and template target already have a decision, including a failure or undo. No automatic retry |
| `auto_off` | Automation is off. Used by apply and the ordinary dry run; the ops dry run assumes it is on |
| `changed_meanwhile` | The live version moved during checks. Publication stopped |
| `check_failed` | Checks or publication failed before the live pointer moved |
| `applied` | The fix is live |

An owner asks camel-builder to “update @bot”. It reads `template_updates`, explains the pending changes, then calls
`update_templates`. The card is the owner's yes. Edited files need a manual merge first.

On request only, an update also adds the dashboard page of each installed module the bot never had (`ui/<module>.tsx`),
and the two lines bot.ts needs for it. Automatic updates never add a page. Where the bot's data is kept doesn't change;
the page shows the module's data on the web to the people it lets in (server managers, or members, as the module's
README says), and bot.ts's export hands the pages every composed module's page handlers. `template_updates` lists each page a request adds, and why any is not added (`templates/README.md`,
“Updating live bots”). A page never holds a fix: if the update wouldn't fit with its pages but does as its fixes alone,
the fixes are applied without them (`detail.pagesTooBig`). If the check refuses a page, the fixes are applied without it and `detail.pagesDropped` says
why. The owner may say no to the pages and still get every fix: `update_templates` takes `pages`, the module ids
they said yes to, and adds only those (left out or `[]`, the fixes alone). The dry run's `pages`, on each bot, and
`totals.byPages` (counted in bots) say what requests would add.
“Undo the update on @bot” uses `undo_template_update`, with approval. It releases the previous code as a new version:
the whole update goes, its fixes too, and the sweep doesn't apply that templates version again. The fixes come back
only when the owner asks for the update again.
Undo refuses if the owner has published since or has a draft in progress. A later template target can still update it.

`bot_template_files` keeps the original hashes and template versions of copied files. Legacy copies are also
recognized against `templates/released.json`. `template_updates` keeps each decision, source and target versions,
fix versions, files, reason, undo and notice result. `permission_notices` records each delivery channel with
`kind = 'template_update'` and the update row id as `incident`.

Notices cover automatic applications, failures, blocks with a pending safety fix, held safety fixes
(`normal_fix` or `manifest_changed`) and the first draft wait per target. Normal-only blocks and `manual_data`
rows are marked notified silently. On-request updates need no notice.
Held notices say “It comes with other updates” for `normal_fix`, or “It changes what the bot is allowed to do”
for `manifest_changed`, followed by “so we didn't apply it by ourselves.”
Draft waits use the subject “A safety fix is ready for @bot”. They explain that unpublished changes or an open
camel-builder mean work is in progress; once done we'll apply it, or the owner can ask camel-builder to “update @bot”.

They expire after three days. Each round tries at most ten; each owner gets at most one bot per quiet window.
Template notices wait on any other notice. They never hold up a problem notice, including when skipped for opt-out.
`notify_offline` is the existing “Tell me when a bot has a problem” switch.

Known limits:

- camelRun restore has no expected-sequence condition. A draft can change between the last check and restore.
- A publish that fails after the live pointer moved is recorded applied, with a warning.
- A crash between publish and recording can leave a live release without its update row.
- A failed or raced attempt can leave an unreleased version and a pinned snapshot.
- A template bot is any bot with `lib/core/index.ts`; a hand-built core is judged as edited.

A templates tree that disagrees with `released.json` disables this feature on that node and logs
`template_updates_off`. A sweep error logs `template_updates_failed`; the next pass still runs.
