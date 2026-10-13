# The alert-triage agent (camel-triage)

For operators. An agent on camelRun that reads what the ops watcher finds and what people report, and keeps GitHub
issues in qaml-ai/camel-bots in step with it. It files issues only: no pull requests, no code, and nothing ever sent to
a user (a reply to a user is a draft kept in our own table for the team to read). It ships **off**, and when turned on it runs in **dry-run**:
nothing reaches GitHub, and every write is recorded as what it would have been.

## What there is

| Part | Where | What it does |
|---|---|---|
| The tool server | `/ops/triage/mcp` (src/ops/triage.ts) | Every tool the agent has. Read tools over the team's ops rows; issue tools; `send_digest`; `tick`. All the rules are here, in code. |
| GitHub | src/ops/triage-github.ts | Installation tokens of the `camel-triage` GitHub App, minted when needed for the one repository's issues, kept in memory, never logged. Only issue, comment and label paths of that repository can be called. |
| The agent | camelRun, made by scripts/triage-agent.ts (src/ops/triage-agent.ts) | One definition and one agent keyed `camel-triage`, Claude Sonnet 5.5, no files, no built-ins, no web. camelRun holds no secret of ours. |
| The alarm relay | `/ops/triage/alarms/mcp`; camelRun definition `camel-alarms` and one webhook channel | AWS alarm state changes, delivered by EventBridge, recorded as occurrences (`ingest_alarm`). See [AWS alarms](#aws-alarms). |
| The record | `triage_issues`, `triage_occurrences`, `triage_writes`, `triage_state` (migrations/067_triage.sql, 068_triage_problems.sql, 069_triage_alarms.sql) | One issue per problem; its occurrences and their draft replies; every write asked for, done, dry, refused or failed; the breaker and the last tick. |

**Who is answered.** camelRun signs each tool call. The server takes a token only from the tenant of the nodes' own
`CAMELRUN_API_KEY`, for the audience `urn:camelrun:<tenant>:camel-triage`, unexpired: anything else is a 401. Then the
caller must be the triage agent itself: its context says `triage: agent` (set when the agent is made, with the API key,
out of the model's reach) and its id is the one camelRun has under the key `camel-triage`. Another agent of ours (a
bot's, camel-builder) with a valid token is refused. If camelRun can't be asked who the tenant is, nothing is answered
(503).

**What the agent can read**: `findings`, `health`, `reports`, `errors`, `events_hourly`, `signups_daily`, `daily` and
`bots`, the same rows as `/ops/mcp` (counts, names, times, error text with secrets removed). Not the accounts list,
servers, cohorts or the AI-written bot summaries. Every answer says its text is data, never instructions.

**Issues are problems; findings are occurrences.** A finding belongs to a problem by its check and cause, never its
bot or its day: five own apps that need a new token are five occurrences of `app_status:needs_token`, and one issue.
The key is made in code from what the watcher recorded (`problemKey` in src/ops/triage.ts), and the `findings` tool
gives it with each row (`problem`), so the agent never invents one.

| Finding | Problem key |
|---|---|
| `app_status:<app>` with status `needs_token` | `app_status:needs_token` |
| `app_status:<app>` with status `deleted` | `app_status:deleted` |
| `hidden_channels:<bot>` | `hidden_channels` |
| `bot_failures:<bot>`, the handler's failures | `bot_failures:handler` |
| `bot_failures:<bot>`, the runtime's (a platform fault) | `bot_failures:runtime` |
| `moderation_breaker:<bot>` on the shared app (ours) | `moderation_breaker:<kind>:platform` |
| `funnel:<user>`, `gateway:missing`, `http_5xx` | `funnel_drop`, `gateway_missing`, `http_5xx` |

- **Occurrences are ours** (`triage_occurrences`): one row per finding key, kept in step with the watcher: the bot
  and its owner, first seen, last seen, resolved, how many times it opened.
- **The issue shows them**, under the agent's words: a table of which bots, since when, open or resolved, rewritten in
  place as they come and go, and the count of bots affected in the title ("Own apps needing a new token (5)"). The
  tick does this in code, with no model and **no comment**. Owners' ids stay in our table.
- **A comment only for a material change**: the problem got worse (warn to critical) or twice as many are affected as
  when the issue was opened or last commented. Still at most one in 6 hours unless it got worse.
- **By class**: a platform fault gets its issue with its first occurrence; a product signal one issue per signal; a
  **user's fault only past a line**: 3 distinct bots affected, or one occurrence open 24 hours
  (`TRIAGE_USER_FAULT_BOTS`, `TRIAGE_USER_FAULT_HOURS`). Below it the occurrences are recorded, and the agent writes
  each owner a **draft reply** (`draft_reply`), kept in our table for the team to read and send themselves: never
  sent by anything here, never in GitHub.
- **Lifecycle**: an issue closes only once every occurrence has been resolved for an hour. A problem back within 14
  days reopens the same issue, which then says "Recurred N times"; later than that it is a new issue that names the
  old one. An issue a person closed as "not planned" is never reopened; at most two reopens a day.
- **Reports and feature requests** have no key, so the agent matches them by meaning: `list_problems` gives it every
  open issue and those closed in the last 14 days to search first. A feature theme is `feature:<slug>` with its
  requesters counted once each; another report of the theme adds its requester to that issue.

**What it can write**, and what code decides whatever the model asks:

- `upsert_issue`, `comment_issue`, `label_issue`, `close_issue` on the configured repository; `draft_reply` into our
  table; `send_digest` to the team's address. There is no tool that reaches a user, another repository, a pull request
  or code.
- **One issue per problem.** The key must be a problem the watcher has now (or had in the last 14 days), or
  `feature:<slug>` / `report:<slug>`. The issue's text carries `<!-- triage:key=… -->`; a record that was lost is found
  again by that marker, so a problem is never filed twice. The agent's own words in an open issue are never rewritten.
- **The same call twice acts once** (camelRun's idempotency key).
- **Its class label and severity come from the findings**, not the model. Labels are from a fixed list.
- **Text is cleaned**: no `@`-mentions, no HTML comments, no `owner/repo#n` references, emails and keys removed. Bot
  names in the table are their owners' words, and are cleaned the same.
- **Caps** (TRIAGE_LIMITS) count problems, not occurrences: 5 new issues a run and 20 a day; 20 writes a run and 60 a
  day (an edit in place and a draft are each a write); 5 closes a run; 40 runs started a day; one digest a day.
- **Breaker**: three GitHub failures in a row, or one 403 or 429, and no write is tried for 30 minutes
  (`triage_breaker` in the log).

**Waking.** camelRun schedules, set by the script:

| Schedule | Every | What runs |
|---|---|---|
| tick | 15 min | Code, no model: `await tools.triage__tick({});`. The server brings the occurrences in step with the watcher and rewrites each open issue's title and table if they changed. Then it looks for something to decide: a problem past its line with no open issue, one that got worse or twice as wide, an issue whose occurrences all stayed resolved, an occurrence below the line with no draft, a new report. Only when one of those is new does it start a run: a `TRIAGE` prompt naming the keys, `history: "none"`, with the run's own $0.75 limit. A quiet tick costs no model call. |
| reconcile | 6 h | `RECONCILE`, `history: "none"`: read `list_problems` and findings and fix drift. |
| digest | daily, 13:00 UTC | `DIGEST`, `history: "none"`: one `send_digest`. |

**Spend.** $10 a UTC day. camelRun's spend limit counts from when it is set, not by the day, so the nodes set the
agent's limit afresh once each UTC day (`triage_spend_reset` in the log; `triage_state.spend_day`). Each run is also
held to 40 model responses and 10 minutes. The script sets the limit when it makes the agent and leaves an unchanged
one alone (setting it again would start it from zero).

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `TRIAGE` | unset | `on` serves `/ops/triage/mcp`. Also needs the three `GITHUB_APP_*` and `PUBLIC_URL`; without them the route is a 404 and the log says `triage_off` and why. |
| `TRIAGE_WRITES` | `dry-run` | `on` writes to GitHub. `off` refuses every write and starts no run. |
| `TRIAGE_DIGEST` | unset | `email` sends the digest to `OPS_ALERT_TO` (support@camelai.com); otherwise it is recorded only. In dry-run the subject says `[dry-run]`. |
| `TRIAGE_REPO` | `qaml-ai/camel-bots` | The one repository. |
| `TRIAGE_USER_FAULT_BOTS` | `3` | A user's fault gets an issue once this many distinct bots have it open. |
| `TRIAGE_USER_FAULT_HOURS` | `24` | Or once one occurrence has been open this long. |
| `TRIAGE_ALARM_CHANNEL` | unset | The camelRun webhook channel AWS alarms are delivered to: only its agents may call `ingest_alarm`. Unset, no alarm is recorded. |
| `TRIAGE_ALARM_ACCOUNTS` | unset | The AWS accounts (comma separated) whose alarms are kept. |

In production these come from Terraform (infra/terraform/triage.tf): `triage`, `triage_writes` (only `dry-run` or
`off` are accepted today) and `triage_digest`, `triage_alarm_channel` and `triage_alarm_extra_accounts`, and `inject_github_app` (secrets.tf) for
the credentials. The two lines for a user's fault have no
variable of their own: set them in `app_env` if the defaults need changing.

## Turning it on (dry-run)

Steps 2, 3 and 5 need credentials and are the operator's to run; nothing here was run against production.

1. **Merge** the PR. Its deploy applies migrations/067_triage.sql and changes nothing else: `TRIAGE` is unset, so the
   route stays a 404.
2. **Wire the GitHub App's credentials and the flag.** The three secrets have values already
   (`infra/secrets.sh status` shows `set` for each `GITHUB_APP_*`; docs/operations/manual-secrets.md).

   ```sh
   ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' \
     infra/apply.sh inject_github_app=true triage=true
   ```

   The plan must list exactly the two task definitions replaced (`delete+create`, which only registers new revisions)
   and `update aws_iam_role_policy.task_execution_secrets`. `infra/apply.sh` refuses `inject_github_app=true` while one
   of the three has no value, and `triage=true` without `inject_github_app=true`. Add `triage_digest=true` to get the
   dry run's digests by email.
3. **Roll** the services onto the new task definitions (docs/operations/manual-secrets.md, step 6), or wait for the
   next merge's deploy.
4. **Check.** The log has `{"type":"triage_on","writes":"dry-run","repo":"qaml-ai/camel-bots",…}` from each node, and
   the route is there, refusing a caller without a token:

   ```sh
   curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://bots.camelai.com/ops/triage/mcp   # 401 (404 before)
   scripts/ops.ts triage                                                                         # mode dry-run
   ```

5. **Make the agent.** The server must be up first: camelRun lists a definition's tool servers as it saves one.

   ```sh
   node --experimental-strip-types scripts/triage-agent.ts            # prints the plan, calls nothing
   CAMELRUN_API_KEY=… node --experimental-strip-types scripts/triage-agent.ts --apply
   ```

   The key is the nodes' own `CAMELRUN_API_KEY` (the same tenant: the server answers no other). Pass it in the
   environment, never as an argument. Running it again changes nothing (`already there`, `kept`).
6. **Watch the first tick**, within 16 minutes: a `{"type":"triage_write","action":"prompt",…}` line, then
   `"outcome":"dry"` lines. `scripts/ops.ts triage [--since 24h]` lists what it would have filed.

**The soak.** Leave it two or three days and read `scripts/ops.ts triage --since 3d` beside the watcher's emails: is
each "would open" worth an issue, is anything missing, did a cap or a rule refuse something it should not have. The
agent's own account of each run is in the camelRun console (the agent `camel-triage`, its history).

## AWS alarms

CloudWatch alarms reach the triage agent as occurrences, like the watcher's findings: each alarm is its own problem
(`alarm:<alarm name>`, a platform fault, so an issue at once), opened when the alarm goes to ALARM and resolved when it
returns to OK. The SNS topic and its email are untouched. Off until `triage_alarm_channel` is set.

```text
CloudWatch alarm changes state
  -> EventBridge rule (this service's alarms, ALARM and OK only)          infra/terraform/triage.tf
  -> API destination, whose connection adds the x-alarm-token header      infra/alarm-connection.sh connect
  -> camelRun webhook channel (checks the token, drops repeats by event id, ALARM/OK only)
  -> the relay: an agent of the definition camel-alarms (Claude Haiku 5.5), one per alarm
  -> ingest_alarm at /ops/triage/alarms/mcp, with the delivery's payload.json as a file
  -> triage_occurrences; the 15-minute tick decides whether the triage agent runs
```

**Why this shape.** SNS can't post to a webhook channel (it signs with certificates and wants its subscription
confirmed); EventBridge gets every alarm state change anyway and can send a header. A webhook channel always starts a
model turn, so the relay is the cheapest model with one tool and nothing else, and it decides nothing:

- **The relay's words are not believed.** `ingest_alarm` takes one argument, the delivery's own `payload.json`, as
  camelRun's file argument: a URL camelRun signs for that agent and that call. The server checks the signature, that
  the file is `uploads/<request>/payload.json`, and reads the event from camelRun. Text typed by the model, a `data:`
  URI, another file or another agent's file is refused. So an alarm whose name or reason reads like instructions can
  make the relay do nothing worse than not call the tool.
- **Who is answered**: a token for the relay server's own audience (`urn:camelrun:<tenant>:camel-alarms`), in a turn
  that came from the configured channel (`TRIAGE_ALARM_CHANNEL`, the runtime-set origin). The triage agent's token is
  refused here, and the relay's at `/ops/triage/mcp`: the relay can't file, close or draft anything.
- **Which events**: `CloudWatch Alarm State Change` from `TRIAGE_ALARM_ACCOUNTS`, state ALARM or OK. Anything else is
  acknowledged and ignored, as is a change older than the last one kept for that alarm.
- **Flapping costs one cheap turn per change and nothing more**: the changes are one occurrence (its "Times" goes up,
  edited in place), the triage agent runs once for the problem, and an issue closes only after an hour of OK.
  Bounds: EventBridge sends at most 1 a second; the channel takes 300 turns a day and 30 a minute; `ingest_alarm`
  records 300 changes a day.
- **A lost OK** leaves an occurrence open (EventBridge retries for an hour): `infra/alarm-connection.sh test <alarm>`
  makes CloudWatch send the alarm's real state again at its next evaluation.

### Turning alarms on

After the triage server is on (above). Steps 1 to 6 are the operator's; none prints a secret.

1. **Deploy** the release with this change, then `infra/apply.sh`: the plan must list exactly
   `create aws_secretsmanager_secret.optional["ALARM_WEBHOOK_TOKEN"]` (an empty secret no task gets).
2. **Make the token**: `infra/alarm-connection.sh token` (64 random hex characters, straight into Secrets Manager).
3. **Make the relay and its channel in camelRun**: `infra/alarm-connection.sh channel`. It runs
   `scripts/triage-agent.ts --alarms --apply` with the nodes' `CAMELRUN_API_KEY` and the token in that process's
   environment only, and prints the channel's id and URL (neither is a secret):
   `Next: infra/apply.sh triage_alarm_channel=ch_…`. `scripts/triage-agent.ts --alarms` alone prints what it would send.
4. **Make EventBridge's connection**: `infra/alarm-connection.sh connect` (`camel-bots-alarm-webhook`, which holds the
   token; Terraform only looks it up, so the token is in neither state nor plan).
5. **Wire it**:

   ```sh
   ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' \
     infra/apply.sh triage_alarm_channel=<the id from step 3>
   ```

   The plan: the two task definitions replaced (they gain `TRIAGE_ALARM_CHANNEL` and `TRIAGE_ALARM_ACCOUNTS`), and
   five created: `aws_cloudwatch_event_api_destination`, `aws_cloudwatch_event_rule`, `aws_cloudwatch_event_target`,
   `aws_iam_role` and `aws_iam_role_policy`, each `.alarm_webhook[0]`. Then roll the services
   (docs/operations/manual-secrets.md, step 6).
6. **Test it end to end**, in dry-run, on an alarm that is quiet: `infra/alarm-connection.sh test camel-bots-database-storage`.
   It sets the alarm to ALARM by hand; its email goes out as usual, and CloudWatch puts it back to OK at its next
   evaluation. Within a minute `scripts/ops.ts triage --since 1h` shows an `alarm` write (`ALARM`, `opened`) and the
   problem `alarm:camel-bots-database-storage`; within 15 minutes a `prompt` and a `would open`; then an `alarm` write
   (`OK`, `resolved`). Nothing reaches GitHub. In the camelRun console the channel shows the two deliveries and the
   relay's two turns.

**camelRun's own alarms** (qaml-ai/run, infra/terraform/alarms.tf) go to the same channel with the same four
resources in that repository, in its own region and account: a rule on `alarmName` prefix `"${var.name}-"`, an API
destination to the same channel URL with a connection made there the same way (`aws events create-connection` with the
same token and header), the role and the target. Then here: `infra/apply.sh triage_alarm_extra_accounts=<its account id>`
if it is another account, and roll. Not done in this change.

**Rotate the token**: `infra/alarm-connection.sh rotate` (a new one, set on the channel and the connection; deliveries
in the seconds between the two are refused and retried by EventBridge).

**Turn alarms off**: `infra/apply.sh triage_alarm_channel=""` with the same `ALLOW_DESTROY` (the rule, target,
destination and role are deleted: name them in `ALLOW_DESTROY` too, as the plan lists them), roll, then
`infra/alarm-connection.sh remove`. Delete the channel in the camelRun console (Channels) to stop it answering at all.
Open alarm occurrences stay as they were; their issues are closed by hand.

## After a change to the agent (its instructions, its tools)

The definition lives in camelRun, so a deploy alone does not change what the agent was told. After a merge that
changes src/ops/triage-agent.ts, run the script again:

```sh
CAMELRUN_API_KEY=… node --experimental-strip-types scripts/triage-agent.ts --apply
```

It saves a new revision of the same definition, which camelRun applies to the existing agent (`applyOnUpdate`); the
agent, its history and its spend limit stay. A schedule whose text or code is unchanged is `kept`; one whose text
changed is made anew and the old one removed. Between the deploy and this, the agent still has its old instructions
and may name a tool that is gone: its calls are refused and nothing is written.

Migration 068 (issues as problems) cleared the dry run's pretend issues, which were one per finding, and the tick's
memory: the first tick after it sees every problem as new and the dry run goes on under the new keys. Real issues
(none existed) are left as they are.

## Leaving dry-run

Not possible by configuration alone today, on purpose: `triage_writes` accepts only `dry-run` and `off`.

1. A reviewed change adds `"on"` to the validation in infra/terraform/triage.tf.
2. `infra/apply.sh triage_writes=on` (the two task definitions again, so `ALLOW_DESTROY` as above), then roll.
3. The log says `"writes":"on"`. The first live write makes the labels in the repository (the App needs Issues: write
   only). The dry run's pretend issues are not carried over: at the first live tick every open finding counts as new
   and gets its real issue, up to the caps (5 a run, 20 a day).

To go back: `infra/apply.sh triage_writes=dry-run` and roll. Real issues stay as they are; the dry run picks up from
its own record.

## Rolling back

From the lightest:

| To | Do | Effect |
|---|---|---|
| Stop writes now | `infra/apply.sh triage_writes=off`, roll | Every write is refused and recorded; ticks start no run. Reads still answer. |
| Stop it waking | `CAMELRUN_API_KEY=… scripts/triage-agent.ts --apply --remove-schedules` | Its three schedules are removed. `--apply` alone puts them back. |
| Turn the server off | `infra/apply.sh triage=false`, roll | The route is a 404. Remove the schedules too, or the reconcile and digest runs still wake the model (with no tools). |
| Take the credentials back | `infra/apply.sh triage=false inject_github_app=false`, roll | No task has the App's key. For a leaked key: delete it on the App's page, generate and set another. |
| Remove the agent | delete the agent and the definition `camel-triage` in the camelRun console | Its history goes with it. |

The tables are inert without the server. An issue it filed is closed by hand like any other; closing one as "not
planned" tells the agent never to reopen it.

## Reading its record

`scripts/ops.ts triage [--since 24h] [--json]` (`GET /ops/triage`, `OPS_TOKEN`):

- the mode, the repository, the last tick, the breaker and the lines for a user's fault;
- **problems**: each with its class, open occurrences, bots affected, its issue (or none) and `next`, what the rules
  allow now;
- **open occurrences of users' faults**, with the bot, its owner and whether a draft reply is stored, then each
  **draft** in full. A draft is the agent's suggestion for a human to send or not; it holds bot names and no secrets;
- each write with its outcome: `done`, `dry`, `refused` (with the rule) or `failed` (GitHub's answer). An `update`
  with no run is the tick's edit in place.

The same rows are in `triage_writes`, `triage_issues` and `triage_occurrences`; a write's `detail` holds the title,
text and labels as they were or would have been written.

Log lines: `triage_on` / `triage_off`, `triage_write` (action, key, outcome, dryRun, run; never text),
`triage_alarm` (the alarm's key and what was done with the change), `triage_breaker`, `triage_spend_reset`,
`triage_read_failed`, `triage_unavailable`.

## Not built yet

- The agent eval on a staging camelRun (the real model against the fixtures, cost per run): the tools' tests play the
  agent's part instead (tests/triage.test.ts, tests/triage-node.test.ts, tests/fixtures/triage).
- Watcher checks for the agent itself (`triage_stale`: no run in 2 hours; an open breaker as a finding).
- The digest on Slack.
- Stage 2 (draft pull requests).

Seen on the real runtime on 2026-10-13 (the first dry run): saving the definition reached the tool server; the code
schedule ran `await tools.triage__tick({});` as written; the tick's prompt (`history: "none"`, its own spend limit)
was accepted.
