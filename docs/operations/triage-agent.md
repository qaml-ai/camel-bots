# The alert-triage agent (camel-triage)

For operators. An agent on camelRun that reads what the ops watcher finds and what people report, and keeps GitHub
issues in qaml-ai/camel-bots in step with it. It files issues only: no pull requests, no code, and nothing ever sent to
a user (a reply to a user is a draft inside an issue). It ships **off**, and when turned on it runs in **dry-run**:
nothing reaches GitHub, and every write is recorded as what it would have been.

## What there is

| Part | Where | What it does |
|---|---|---|
| The tool server | `/ops/triage/mcp` (src/ops/triage.ts) | Every tool the agent has. Read tools over the team's ops rows; issue tools; `send_digest`; `tick`. All the rules are here, in code. |
| GitHub | src/ops/triage-github.ts | Installation tokens of the `camel-triage` GitHub App, minted when needed for the one repository's issues, kept in memory, never logged. Only issue, comment and label paths of that repository can be called. |
| The agent | camelRun, made by scripts/triage-agent.ts (src/ops/triage-agent.ts) | One definition and one agent keyed `camel-triage`, Claude Sonnet 5.5, no files, no built-ins, no web. camelRun holds no secret of ours. |
| The record | `triage_issues`, `triage_writes`, `triage_state` (migrations/067_triage.sql) | One issue per key; every write asked for, done, dry, refused or failed; the breaker and the last tick. |

**Who is answered.** camelRun signs each tool call. The server takes a token only from the tenant of the nodes' own
`CAMELRUN_API_KEY`, for the audience `urn:camelrun:<tenant>:camel-triage`, unexpired: anything else is a 401. Then the
caller must be the triage agent itself: its context says `triage: agent` (set when the agent is made, with the API key,
out of the model's reach) and its id is the one camelRun has under the key `camel-triage`. Another agent of ours (a
bot's, camel-builder) with a valid token is refused. If camelRun can't be asked who the tenant is, nothing is answered
(503).

**What the agent can read**: `findings`, `health`, `reports`, `errors`, `events_hourly`, `signups_daily`, `daily` and
`bots`, the same rows as `/ops/mcp` (counts, names, times, error text with secrets removed). Not the accounts list,
servers, cohorts or the AI-written bot summaries. Every answer says its text is data, never instructions.

**What it can write**, and what code decides whatever the model asks:

- `upsert_issue`, `comment_issue`, `label_issue`, `close_issue` on the configured repository; `send_digest` to the
  team's address. There is no tool that reaches a user, another repository, a pull request or code.
- **One issue per key.** The key is the watcher finding's `key` (it must be a real finding), or `feature:<slug>` for a
  feature-request theme, or `report:<slug>`. The issue's text carries `<!-- triage:key=… -->`; a record that was lost
  is found again by that marker, so a key is never filed twice. An open issue's title and text are never rewritten.
- **The same call twice acts once** (camelRun's idempotency key).
- **Its class label and severity come from the finding**, not the model. Labels are from a fixed list.
- **A finding's issue closes only once the finding has been resolved for an hour.** An issue a person closed as "not
  planned" is never reopened. An issue is reopened at most twice a day (a flapping finding stays as it is).
- **Text is cleaned**: no `@`-mentions, no HTML comments, no `owner/repo#n` references, emails and keys removed.
- **Caps** (TRIAGE_LIMITS): 5 new issues a run and 20 a day; 20 writes a run and 60 a day; 5 closes a run; one comment
  per issue in 6 hours unless the finding got worse; 40 runs started a day; one digest a day.
- **Breaker**: three GitHub failures in a row, or one 403 or 429, and no write is tried for 30 minutes
  (`triage_breaker` in the log).

**Waking.** camelRun schedules, set by the script:

| Schedule | Every | What runs |
|---|---|---|
| tick | 15 min | Code, no model: `await tools.triage__tick({});`. The server compares the open findings (key, severity, class), the issues that became closable and the newest report with the last tick. Only on a change does it start a run: a `TRIAGE` prompt naming the changed keys, `history: "none"`, with the run's own $0.75 limit. A quiet tick costs no model call. |
| reconcile | 6 h | `RECONCILE`, `history: "none"`: compare open issues with findings and fix drift. |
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

In production these come from Terraform (infra/terraform/triage.tf): `triage`, `triage_writes` (only `dry-run` or
`off` are accepted today) and `triage_digest`, and `inject_github_app` (secrets.tf) for the credentials.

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

`scripts/ops.ts triage [--since 24h] [--json]` (`GET /ops/triage`, `OPS_TOKEN`): the mode, the repository, the last
tick, the breaker, and each write with its outcome: `done`, `dry`, `refused` (with the rule) or `failed` (GitHub's
answer). The same rows are in `triage_writes`; `detail` holds the title, text and labels as they were or would have
been written.

Log lines: `triage_on` / `triage_off`, `triage_write` (action, key, outcome, dryRun, run; never text),
`triage_breaker`, `triage_spend_reset`, `triage_read_failed`, `triage_unavailable`.

## Not built yet

- The agent eval on a staging camelRun (the real model against the fixtures, cost per run): the tools' tests play the
  agent's part instead (tests/triage.test.ts, tests/triage-node.test.ts, tests/fixtures/triage).
- Watcher checks for the agent itself (`triage_stale`: no run in 2 hours; an open breaker as a finding).
- The digest on Slack.
- Stage 2 (draft pull requests).

Assumed about camelRun and not yet seen on the real runtime; the first hour of the soak shows each:

- a code schedule runs `await tools.triage__tick({});` as written (top-level `await`, the source named `triage`);
- a prompt sent to an agent whose code schedule is still running is queued, not refused;
- `history: "none"` and `spendLimit` on `POST /v1/agents/:id/prompt` from the tool server;
- saving the definition lists the tool server with a token the server accepts (a token of our tenant for the audience
  is enough to list; only calls need the agent).
