# The alert-triage agent (camel-triage)

For operators. An agent on camelRun that reads what the ops watcher finds and what people report, and keeps GitHub
issues in qaml-ai/camel-bots in step with it. It files issues only: no pull requests, no code, and nothing ever sent to
a user (a reply to a user is a draft kept in our own table for the team to read).

**Production is live since 2026-10-14** (PR #193, `triage_writes = "on"`): it files real issues in qaml-ai/camel-bots
as `camel-triage[bot]`, under the rules and caps below. To stop it, see [The kill switch](#the-kill-switch). The code's
defaults are unchanged, for any other environment: off without `TRIAGE=on`, and in **dry-run** once on (nothing reaches
GitHub, and every write is recorded as what it would have been) until `TRIAGE_WRITES=on`: see
[Going live](#going-live). Coding agents working on its issues: [AGENTS.md](../../AGENTS.md#triage-where-to-find-work-and-what-is-known).

## What there is

| Part | Where | What it does |
|---|---|---|
| The tool server | `/ops/triage/mcp` (src/ops/triage.ts) | Every tool the agent has. Read tools over the team's ops rows; issue tools; `send_digest`; `tick`. All the rules are here, in code. |
| GitHub | src/ops/triage-github.ts | Installation tokens of the `camel-triage` GitHub App, minted when needed for the one repository's issues, kept in memory, never logged. Only issue, comment and label paths of that repository can be called, and, with a token of its own for Pull requests read, its merged pull requests (to link issues to their fixes). |
| The agent | camelRun, made by scripts/triage-agent.ts (src/ops/triage-agent.ts) | One definition and one agent keyed `camel-triage`, Claude Sonnet 5.5, no files, no built-ins, no web. camelRun holds no secret of ours. |
| AWS alarms (optional) | src/ops/triage-alarms.ts, read on each tick | CloudWatch alarms by name prefix, kept as occurrences. See [AWS alarms](#aws-alarms). |
| Reading the code (optional) | GitHub's hosted MCP server, a second source of the definition | Read-only: seven tools over our repositories' files, commits and pull requests. On in production since 2026-10-13. See [Reading the code](#reading-the-code). |
| The record | `triage_issues`, `triage_occurrences`, `triage_writes`, `triage_state`, `triage_report_drafts` (migrations/067 to 071, 075, 076, 078 and 085: triage, problems, alarms, status, alarm history, status checks, live, people, report drafts) | One issue per problem; its occurrences and their draft replies; every write asked for, done, dry, refused or failed; the breaker, the last tick and the labels GitHub would not let it make; draft replies to people's reports; the pull request that last named each issue. |

**Who is answered.** camelRun signs each tool call. The server takes a token only from the tenant of the nodes' own
`CAMELRUN_API_KEY`, for the audience `urn:camelrun:<tenant>:camel-triage`, unexpired: anything else is a 401. Then the
caller must be the triage agent itself: its context says `triage: agent` (set when the agent is made, with the API key,
out of the model's reach) and its id is the one camelRun has under the key `camel-triage`. Another agent of ours (a
bot's, camel-builder) with a valid token is refused. If camelRun can't be asked who the tenant is, nothing is answered
(503).

**What the agent can read**: `findings`, `health`, `reports`, `errors`, `events_hourly`, `signups_daily`, `daily` and
`bots`, the same rows as `/ops/mcp` (counts, names, times, error text with secrets removed). Not the accounts list,
servers, cohorts (people's or bots'), actives or the AI-written bot summaries. Every answer says its text is data, never
instructions.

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
| `paying_person_limited:<person>:<signal>:<day>` | `paying_person_limited:<signal>` |
| `funnel:<user>`, `gateway:missing`, `http_5xx` | `funnel_drop`, `gateway_missing`, `http_5xx` |

- **Occurrences are ours** (`triage_occurrences`): one row per finding key, kept in step with the watcher: the bot
  and its owner, first seen, last seen, resolved, how many times it opened.
- **The issue shows them**, under the agent's words: a table of which bots, since when, open or resolved, rewritten in
  place as they come and go, and the count of bots affected in the title ("Own apps needing a new token (5)"). The
  tick does this in code, with no model and **no comment**. Owners' ids stay in our table. It writes the whole title
  and text from its own record, so an edit by hand to either is lost at the next change. Nothing reads the issues'
  comments: only each issue's state (a person's close or reopen is taken as it is) and, to find a lost one, its marker.
- **A comment only for a material change**: the problem got worse (warn to critical) or twice as many are affected as
  when the issue was opened or last commented. Still at most one in 6 hours unless it got worse.
- **By class**: a platform fault gets its issue with its first occurrence; a product signal one issue per signal,
  **only past its own line** (below); a **user's fault only past a line**: 3 distinct bots affected, or one occurrence open 24 hours
  (`TRIAGE_USER_FAULT_BOTS`, `TRIAGE_USER_FAULT_HOURS`). Below it the occurrences are recorded, and the agent writes
  each owner a **draft reply** (`draft_reply`), kept in our table for the team to read and send themselves: never
  sent by anything here, never in GitHub.
- **Never filed** (`notFiled` in src/ops/triage.ts), at any count: kept in the record, `scripts/ops.ts triage`, the
  digest and the dashboard only.
  - **The faults owner notices tell the owner of already** (docs/operations/owner-notices.md: an own app's token
    refused, deleted, off or offline; the moderation breaker; Missing Permissions; a channel its app can't view;
    `OWNER_TOLD`): an issue only repeated what each owner was told, and nobody on the team could act on it (#194, #197,
    #202). No draft either: `draft_reply` refuses (until 2026-10-15 the team was handed 12 drafts of what had been
    sent). `next` says `nothing: not filed on GitHub (owners are told directly by notices; …)`.
  - **Abuse and safety signals** (`SAFETY`): a moderation breaker tripped (a user's app or the shared one) and the
    model provider blocking someone's requests (`builder_refusals`). With the bots the profiler flagged for a look
    (`bot_insights` risk `review`: its reasons, never its AI-written summary), they are the digest's **Abuse and
    safety** section and `scripts/ops.ts triage`'s, the team's own left out. Who is trying to misuse the product is
    not for an issue tracker.
  - An issue filed for one before this rule (2026-10-15) gets `next: close_issue with the note "owners are told
    directly by notices; tracked in scripts/ops.ts triage"`; the tick asks a run for it, `close_issue` takes it with
    its occurrences still open, and it is never reopened. `upsert_issue` and `comment_issue` refuse them.
- **Product signals** (`funnel_drop`, `builder_refusals`, `builder_tool:<tool>`, `builder_budget`, …) are windowed
  checks: one new user who built nothing in their first 90 minutes, one person's blocked request, a tool failing for
  two people for half an hour. Each clears within the hour, so with the first rules every new one opened, closed and
  reopened the issue (`funnel_drop` closed 3 and reopened 3 times in the dry run's first 30 hours). Now:
  - **The line**: 3 distinct people or bots had it in 24 hours (`TRIAGE_SIGNAL_PEOPLE`; a finding that counts several
    people, like a tool failing for two, counts as that many; one that names them, `detail.people` of the builder
    checks, counts each person of the day's windows once: `builder_tool:add_channel` failed 66 times for 4 people on
    2026-10-15, two at a time, and stayed below the line counted window by window), or one occurrence lasted 3 hours
    (`TRIAGE_SIGNAL_HOURS`). Three is the user fault's number: one or two people is anecdote, three in a day is a
    pattern worth Miguel's time. Three hours is six of the builder checks' 30-minute windows in a row, while a funnel
    drop can't last past its 60-minute window: something that persistent is not one person's bad moment.
  - **Hysteresis**: once its issue exists it closes only after the signal has been quiet 24 hours
    (`TRIAGE_SIGNAL_QUIET_HOURS`), a day's whole cycle of sign-ups, so a signal that recurs daily stays one open issue
    whose list is rewritten in place; a recurrence inside that window is an update, never a reopen. Closed, it reopens
    only past the line again, counting what came after the close.
  - **Below the line** it is recorded, shown in `scripts/ops.ts triage` (`next: nothing: a product signal below the
    line (1 person or bot in 24 hours, …); recorded`), read by the digest's run, and starts no run.
  - **funnel_drop is a share, not a count.** About a third of each day's sign-ups build nothing in their first half
    hour (29 of 86 on 2026-10-15), so "3 people in 24 hours" was always true and #200 could never close. Its issue opens
    only while `TRIAGE_FUNNEL_DROP_PERCENT` (50) percent of the last 24 hours' sign-ups dropped (and at least 3 people),
    and `next` says `close_issue` once the share is under it again, drops still open or not. `list_problems` gives
    the numbers (`funnel_24h`: drops, signups, percent).
  - **No count in a product signal's title, no comment for one more.** Its open count is a window's and comes and goes
    within the hour (#200 was renamed 25 times on 2026-10-15; each one more drop started a run for a comment the
    six-hour rule then refused). The list under the text says how many; only a warn turned critical is news.
  - **Labels**: `funnel` for the sign-up funnel's checks (funnel_drop, signups_quiet), `product-signal` for the rest
    (camel-builder's errors and mistakes, Discord's lines). Until 2026-10-15 every product signal was `funnel`.
  - **`builder_mistakes`**: camel-builder's tool calls refused for what they asked (the 4xx `builder_tool` leaves out
    since #213: a preview it can't run, a tool or command named wrong), as a rate: 5 in an hour and a quarter of the
    messages people sent it then (docs/operations/observability.md). Filed like the others.
  - **funnel_drop's line stays at 50%** (`TRIAGE_FUNNEL_DROP_PERCENT`), confirmed 2026-10-15.
  - Platform faults keep their rules: an issue at once, closed after an hour of OK.
- **Lifecycle**: an issue closes only once every occurrence has been resolved for an hour (a product signal: 24 hours). A problem back within 14
  days reopens the same issue, which then says "Recurred N times"; later than that it is a new issue that names the
  old one. At most two reopens a day. What a person does on an issue holds: see [When a person acts on an
  issue](#when-a-person-acts-on-an-issue).
- **Reports and feature requests** have no key, so the agent matches them by meaning: `list_problems` gives it every
  open issue and those closed in the last 14 days to search first. A feature theme is `feature:<slug>` with its
  requesters counted once each; another report of the theme adds its requester to that issue. A bug report no issue
  covers is `report:<slug>`, one per bug, its reporters counted the same way (until 2026-10-15 the instructions said
  nothing of bugs, and none of a week's 16 bug reports was filed). Help requests are never issues: the digest lists
  those with no reply. A theme or report just opened gets its look at the code in the same run (#247, a request for
  what #117 shipped, stayed open five hours).
- **Draft replies to people's reports.** A report (Get help, feedback or a bug report) of the last 7 days with no reply
  from the team an hour after it came (the team's own left out; on 2026-10-15 none of 36 had one) gets one draft
  reply: `list_problems` lists them (`reports_awaiting_reply`), the tick asks a run for new ones
  (`reports_needing_a_draft_reply`), and `draft_report_reply` keeps it in `triage_report_drafts`: two to four plain
  sentences, factual, no promises or dates, no code, cleaned like any text. **Never sent by anything here.** The
  digest's Needs a human shows each draft under its report, and `scripts/ops.ts triage` lists them in full; a person
  sends one as it is with `scripts/ops.ts reply <report> --draft` (once: the draft records who sent it, when, and the
  message), or writes their own with `scripts/ops.ts reply <report> "<text>"`, which leaves the draft unsent.
- **Issues linked to the pull requests that fix them.** Each tick (live, not while the breaker is open) reads the pull
  requests merged since the last read (`triage_state.pulls_read_at`; the first read looks back 14 days), with an
  installation token asked for Pull requests read alone, and links each one that names a triage issue (`Refs #n`,
  `Fixes #n`, `qaml-ai/camel-bots#n`, or `#n` anywhere in its title or text) to it (`linked_pr`, `triage_pr_linked`
  in the log). A link newer than the issue's last look at the code makes that look due again, first in line:
  `next: set_status: pull request #n, merged, names its issue: …` for a theme or report and for a problem's open
  issue alike, so a status read before the fix (#204's `unknown`) is read again. One look per link.

**What it can write**, and what code decides whatever the model asks:

- `upsert_issue`, `comment_issue`, `label_issue`, `close_issue` on the configured repository; `draft_reply`,
  `draft_report_reply` and `draft_requester_note` into our tables; `send_digest` to the team's address. There is no tool that reaches a user, another repository, a pull request
  or code.
- **One issue per problem.** The key must be a problem the watcher has now (or had in the last 14 days), or
  `feature:<slug>` / `report:<slug>`. The issue's text carries `<!-- triage:key=… -->`; a record that was lost is found
  again by that marker, so a problem is never filed twice. Only code's part of an issue is ever rewritten, between
  `<!-- triage:begin -->` and `<!-- triage:end -->`; the agent's words above it, and the title once a person edits it,
  stay as they are.
- **The same call twice acts once** (camelRun's idempotency key).
- **Its class label and severity come from the findings**, not the model. Labels are from a fixed list.
- **Text is cleaned**: no `@`-mentions, no HTML comments, no `owner/repo#n` references, emails and keys removed. Bot
  names in the table are their owners' words, and are cleaned the same.
- **Text points at what people can run.** The agent's tools (`findings`, `errors`, `triage__…`) are no use to a person
  or a coding agent reading the issue: code replaces any it names with the command that shows the same
  (`scripts/ops.ts findings`, `scripts/ops.ts errors --since 24h`, `scripts/ops.ts bot <id>`, `scripts/ops.ts triage`,
  the /ops dashboard; `runnable` in src/ops/triage.ts), and adds a "Where to look" line under the occurrences: the
  check's ops command (`fixFor` in src/ops/watcher.ts), the dashboard and the runbook.
- **Caps** (TRIAGE_LIMITS) count problems, not occurrences: 5 new issues a run and 20 a day; 20 writes a run and 60 a
  day (a draft is a write); 5 closes a run; 40 runs started a day; one digest a day. The tick's edits in place have
  their own cap, 200 a day (`inPlacePerDay`), and count for none of the agent's: on 2026-10-15 funnel_drop's 49 edits
  spent the day's 60 writes by 15:40 UTC, and nothing could be filed or closed for the rest of the day.
- **Breaker**: three GitHub failures in a row, or one 403 or 429, and no write is tried for 30 minutes
  (`triage_breaker` in the log).

**Waking.** camelRun schedules, set by the script:

| Schedule | Every | What runs |
|---|---|---|
| tick | 15 min | Code, no model: `await tools.triage__tick({});`. The server brings the occurrences in step with the watcher and rewrites each open issue's title and table if they changed. Then it looks for something to decide: a problem past its line with no open issue, one that got worse or twice as wide, an issue whose occurrences all stayed resolved, an occurrence below the line with no draft, a new report. Only when one of those is new does it start a run: a `TRIAGE` prompt naming the keys, with the run's own $0.75 limit. A quiet tick costs no model call. |
| reconcile | 6 h | `RECONCILE`: read `list_problems` and findings; first each theme or report whose `next` is `set_status` (its status is due), then fix drift. |
| digest | daily, 13:00 UTC | `DIGEST`: one `send_digest`. |

Every run sees the agent's history (earlier runs), which camelRun's compaction keeps bounded; each prompt says earlier
runs can be stale and `list_problems` is the state. Until 2026-10-27 the runs were sent with `history: "none"`, which
camelRun dropped; schedules made with it are replaced by the script's next `--apply`.

**Spend.** $100 a UTC day ($10 until 2026-10-29: with the agent's history in every run, about $0.35 a run, it ran out by mid-morning UTC and the ticks stopped). camelRun's spend limit counts from when it is set, not by the day, so the nodes set the
agent's limit afresh once each UTC day (`triage_spend_reset` in the log; `triage_state.spend_day`). Each run is also
held to 40 model responses and 10 minutes. The script sets the limit when it makes the agent and leaves an unchanged
one alone (setting it again would start it from zero). The same amount is the triage bucket's daily allowance in
camelRun's end-user credits (src/app/credits.ts), which the nodes set as they start.

When the day's credit or the agent's limit is used up, camelRun refuses the tick's run (402 `END_USER_CREDIT`, or
`SPEND_LIMIT`). The tick records why (`triage_state.tick_failure`, as it does any other failure, and a run it would not
start), and `scripts/ops.ts triage` shows it beside "last tick" (`tick_failure` in the ops MCP's triage summary) until
a tick goes through.

## When a person acts on an issue

People work these issues, and what they do on GitHub is final. `list_problems` reads it (the issues' state, close
reason and labels, never what anyone wrote: comments are not read, as anyone can write one), and `next` says what is
left; the write tools hold to it whatever the model asks. Each change it sees is logged as `triage_person`.

| A person | camel-triage |
|---|---|
| closes an issue as **completed** (by hand, or a pull request's "Fixes #n") | Holds the problem: its occurrences open then stay open until the fix is deployed, and are no reason to reopen. Only an occurrence that **opens after the close** is the problem back, and reopens the issue (a recurrence, one of the day's two reopens). A feature theme closed so gets its requesters' note (`draft_requester_note`); a later request for it is counted, and the issue stays closed. |
| closes an issue as **not planned** | Holds the problem 30 days (`notPlannedDays`): nothing is reopened or filed. After them, only an occurrence that opens later files a **new** issue, naming the old one. Not for ever: "not planned" is a decision about the problem as it was, and a month on a fresh occurrence deserves a fresh look. For ever is the label below. |
| puts **`by-design`** or **`wontfix`** on an issue, open or closed | The problem is by design: no comment, no reopen, no new issue, however long ago it closed, until the label is taken off. An open one still has its list kept and closes once resolved. The App makes both labels in the repository; the tools never put either on. |
| edits an issue's title or text | The title stays theirs from then on (no count put back). Of the text, only what is between `<!-- triage:begin -->` and `<!-- triage:end -->` (the occurrences, where to look, the footer and the key) is rewritten; their words above and below stay. An issue filed before the markers is rewritten whole into them while it is as it was written, and left alone once a person edited it. |
| adds or removes labels | Kept. camel-triage adds its own labels to what an issue has, and takes off only its own (`label_issue`). |
| reopens an issue | Taken as it is: the issue is open again, and the rules for an open issue apply. |

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `TRIAGE` | unset | `on` serves `/ops/triage/mcp`. Also needs the three `GITHUB_APP_*` and `PUBLIC_URL`; without them the route is a 404 and the log says `triage_off` and why. On the Workers deploy the three are Worker secrets (`cd cloudflare-worker && wrangler secret put GITHUB_APP_ID`, likewise `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY`, the key's PEM with its newlines or `\n`); the tool server is built on the first request, the ops tools or the ops tick, and `TRIAGE_ALARM_*` is ignored there (no CloudWatch). |
| `TRIAGE_WRITES` | `dry-run` | `on` writes to GitHub (production since 2026-10-14). `off` refuses every write and starts no run. |
| `TRIAGE_DIGEST` | unset | Production: `email` (`triage_digest = true`, since 2026-10-13). `email` sends the digest to `OPS_ALERT_TO` (support@camelai.com); otherwise it is recorded only. In dry-run it is emailed too, its subject saying `[dry-run]`. The agent's summary must say something: an empty, placeholder or one-word text ("placeholder", "x", "test") is refused and leaves the day's digest unspent (on 2026-10-14 a "[camel-triage] [dry-run] placeholder" digest with the text "x" went out). Under the summary, code adds **Needs a human** (people's reports of the last 7 days with no reply from the team, an hour old or more, oldest first with their ids for `scripts/ops.ts reply`, each with its draft reply if it has one; each critical problem open; drafts and requester notes waiting), **Abuse and safety** when there is any (moderation breakers and provider refusals of the last 24 hours, bots the profiler flagged; never on GitHub), what is open now (each problem, its severity, how many are affected, its issue) and what was filed, reopened, updated and closed in the last 24 hours, with links when live. |
| `TRIAGE_REPO` | `qaml-ai/camel-bots` | The one repository. |
| `TRIAGE_USER_FAULT_BOTS` | `3` | A user's fault gets an issue once this many distinct bots have it open. |
| `TRIAGE_USER_FAULT_HOURS` | `24` | Or once one occurrence has been open this long. |
| `TRIAGE_SIGNAL_PEOPLE` | `3` | A product signal gets an issue once this many distinct people or bots had it in 24 hours. |
| `TRIAGE_SIGNAL_HOURS` | `3` | Or once one occurrence lasted this long. |
| `TRIAGE_SIGNAL_QUIET_HOURS` | `24` | A product signal's issue closes only after the signal has been quiet this long. |
| `TRIAGE_FUNNEL_DROP_PERCENT` | `50` | funnel_drop's issue opens while this share (percent) of the last 24 hours' sign-ups built nothing, and closes once it is under it. |
| `TRIAGE_ALARM_PREFIXES` | unset | The name prefixes (comma separated) of the CloudWatch alarms read on each tick, in `AWS_REGION`. Unset, none is. |
| `TRIAGE_ALARM_BLIP_TIMES` | `3` | An alarm that cleared by itself gets an issue once it fired this many times in 24 hours. |
| `TRIAGE_ALARM_BLIP_MINUTES` | `10` | Or once it stayed in ALARM this many minutes. |

In production these come from Terraform (infra/terraform/triage.tf): `triage`, `triage_writes` (`on`, `dry-run` or
`off`; `infra/apply.sh` refuses `on` without `triage=true`) and `triage_digest`, `triage_alarms` and `triage_alarm_prefixes`, and `inject_github_app` (secrets.tf) for the credentials. The two lines for a user's fault have no
variable of their own, nor do the product signal's three: set them in `app_env` if the defaults need changing.

## Turning it on (dry-run)

Done in production (the first dry run was 2026-10-13); kept for another environment, or to start again. Steps 2, 3 and
5 need credentials and are the operator's to run.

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

CloudWatch alarms reach the triage agent as occurrences, like the watcher's findings. Off until `triage_alarms` is
set. The alarms' SNS topic and its email are untouched: **the email is immediate, triage hears within 15 minutes.**

**How.** On each tick, with no model, the tool server reads CloudWatch (`DescribeAlarms`, with the task's own role)
for the alarms whose names start with one of `TRIAGE_ALARM_PREFIXES` (`camel-bots-` and `camelai-agent-runtime-`:
both products' alarms are in the same account and region), and keeps them in `triage_occurrences` with
`source = 'alarm'`:

- Each alarm is its own problem, `alarm:<alarm name>`, a platform fault: an issue at once, one per alarm.
- **ALARM** opens its occurrence, or opens it again; **OK** resolves it, as of the moment the alarm itself went back to
  OK (its `StateUpdatedTimestamp`); **INSUFFICIENT_DATA** changes nothing. Its issue closes only after an hour of OK.
- A flapping alarm is one occurrence whose "Times" goes up, edited in place; the agent runs once for the problem.
- It reads the real state every time, so nothing can be left stuck by a lost message. An alarm deleted from
  CloudWatch while open is resolved.
- **AWS failing changes nothing**: a throttle, a timeout or a missing permission is logged
  (`triage_alarm_poll_failed`) and every alarm stays as it was; the rest of the tick goes on.
- At most 300 alarms are read a tick, 100 a page (`triage_alarm_poll_cut` past that, and nothing unseen is resolved).
- An alarm's name, AWS's reason and our description are data like any other: cleaned, cut, never instructions.

**Short alarms are seen too.** Besides each alarm's state now, the tick reads what changed since the last one
(`DescribeAlarmHistory`), so an alarm that went to ALARM and back to OK between two ticks is recorded: an occurrence
that arrives already resolved, opened and resolved at the alarm's own times. Several flaps between two ticks are one
occurrence whose "Times" counts each. A state set by hand (`set-alarm-state`) is a change like any other.

- **Which history is read.** `DescribeAlarmHistory` takes one alarm or the whole account, never a prefix. `DescribeAlarms`
  already says when each alarm's state last changed, so the history is asked only for the alarms that changed since
  the mark and whose latest change is not applied yet: on a quiet tick no call at all, and never another product's
  alarms. At most 40 alarms a tick (the rest at the next), 300 changes an alarm.
- **The mark** (`triage_state.alarms_polled_at`) is in Postgres: a redeploy and the other node go on from it. It is set
  two minutes before each poll began, so a change CloudWatch showed late is read at the next; the first poll ever
  looks back 30 minutes. Each change is applied once (`triage_alarm_events`: the alarm, the time, the state), however
  often it is read.
- **The history failing** is logged (`triage_alarm_history_failed`): none of it is applied, the mark stays, and the
  states read are still brought in step as before.
- **A brief alarm does not wake the model.** One that is over when it is read gets an issue only when it is a pattern
  or was an outage: it fired 3 times in 24 hours (`TRIAGE_ALARM_BLIP_TIMES`), or stayed in ALARM 10 minutes
  (`TRIAGE_ALARM_BLIP_MINUTES`). Our alarms evaluate every 1 to 5 minutes: one period over a threshold that clears
  by itself is noise, three in a day is not, and ten minutes is two or more periods in a row. Below the line it is
  recorded and shown (`scripts/ops.ts triage`: `nothing: a brief alarm, over by itself (1 in 24 hours); recorded`),
  and the digest's run reads it with the other findings. An alarm still in ALARM gets its issue at once, as before.
  After its issue closes, only what fires afterwards counts.

**The permissions.** `cloudwatch:DescribeAlarms` and `cloudwatch:DescribeAlarmHistory` on the nodes' task role. AWS
has no resource-level scoping for either (`Resource` must be `*`), so the nodes can read the state, configuration and
history of state changes of every alarm in the account and region; they can change none. Which alarms are followed
is the prefixes' to say.

### Turning alarms on

After the triage server is on. One guarded apply and a roll:

```sh
ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' \
  infra/apply.sh triage_alarms=true
```

The plan must list exactly the two task definitions replaced (they gain `TRIAGE_ALARM_PREFIXES`) and
`update aws_iam_role_policy.task` (the statement `TriageReadAlarms`). Then roll the services
(docs/operations/manual-secrets.md, step 6). `infra/apply.sh` refuses `triage_alarms=true` without `triage=true`.

With alarms already on, the release that reads the history needs one more action in that statement: a plain
`infra/apply.sh`, whose plan is `update aws_iam_role_policy.task` alone, and no roll (the role's policy applies to
running tasks). Until it is applied the history is refused (`triage_alarm_history_failed`, access denied) and the
states are followed as before.

**Check.** After the first tick ever the log has `{"type":"triage_alarm_poll","first":true,"prefixes":[…],"alarms":N}`
(once, not after each redeploy), and there is no `triage_alarm_poll_failed` or `triage_alarm_history_failed`.

**Test end to end**, in dry-run, at any time: it need not be in ALARM when the tick comes.

```sh
aws cloudwatch set-alarm-state --region us-west-2 --alarm-name camel-bots-database-storage \
  --state-value ALARM --state-reason "Set by hand to test triage's alarm polling"
```

Its email goes out as usual, and CloudWatch sets it back to OK at its next evaluation. Within one tick (15 minutes),
`scripts/ops.ts triage --since 1h` shows the problem `alarm:camel-bots-database-storage` with one occurrence, opened
and resolved, and `next: nothing: a brief alarm, over by itself (1 in 24 hours); recorded`. No run is started for one
blip; a third within a day starts one.

**Turn alarms off**: `infra/apply.sh triage_alarms=false` with the same `ALLOW_DESTROY`, and roll. Open alarm
occurrences stay as they were; their issues are closed by hand.
## Reading the code

Off by default; **on in production since 2026-10-13** (the definition saved with `--github`; each `--apply` since says
`read-only access to the code kept`). With it, the agent can read our code and pull requests, read-only, to answer one question about a
report or a theme: is this by design, already shipped, or a bug? Without it, it cannot know that a feature people ask
for merged yesterday.

**How.** GitHub's hosted MCP server is a second tool source of the agent's definition
(`githubSource` in src/ops/triage-agent.ts). What GitHub's documentation says, as of 2026-10-13
([remote-server.md](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md),
[server-configuration.md](https://github.com/github/github-mcp-server/blob/main/docs/server-configuration.md),
[policies-and-governance.md](https://github.com/github/github-mcp-server/blob/main/docs/policies-and-governance.md)):

- The endpoint is `https://api.githubcopilot.com/mcp/`. Read-only is `/readonly` at the end of the URL, or the
  header `X-MCP-Readonly: true`; it "takes precedence over any other configuration, by disabling write tools even when
  explicitly requested". Toolsets are a URL path (`/x/{toolset}`, one only) or `X-MCP-Toolsets`; single tools are
  `X-MCP-Tools`.
- It takes a personal access token (fine-grained recommended), an OAuth token, or a GitHub App installation token.
- Limits are GitHub's API's: 5,000 requests an hour for a token, 30 searches a minute, 10 code searches a minute, and
  code search reads the default branch only
  ([rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api),
  [search](https://docs.github.com/en/rest/search/search)).

We use `https://api.githubcopilot.com/mcp/readonly` with `X-MCP-Readonly: true` and `X-MCP-Tools` naming seven tools,
and camelRun's own `allowTools` offers the model those seven and no other:
`get_file_contents`, `search_code`, `list_commits`, `get_commit`, `list_pull_requests`, `search_pull_requests`,
`pull_request_read`. Three layers, each of which alone leaves nothing to write with.

**The token is nobody's.** camelRun's definition holds no credential for GitHub's server: its entry says
`auth: {type: "exchange", url: "https://bots.camelai.com/ops/triage/github-token", audience}`. When camelRun needs a
token (as it saves the definition, and before a call when the one it has is within five minutes of its end), it
POSTs to that URL with an identity token it signs, and this app answers a **GitHub App installation token of
`camel-triage`**, asked of GitHub for the repository `camel-bots` alone with `contents: read`, `pull_requests: read`
and `metadata: read`, good for an hour. camelRun keeps it in memory. Nothing long-lived exists, and no person's
access is lent.

The exchange endpoint (`Triage.exchange`) answers only:

- a token camelRun signed, unexpired, from our tenant, for the endpoint's own audience
  (`urn:camelrun:<tenant>:camel-triage-github`: not the tool server's, so neither takes the other's tokens);
- that is an exchange token (its `exchange` claim, which no tool call's token has) for the server named `github` at
  `https://api.githubcopilot.com/mcp/readonly`, as camelRun signed it, whatever the request's body says;
- from the triage agent itself, or from camelRun saving the triage agent's own definition.

Anything else is a 401 or 403 saying why, and `/ops/triage/mcp` refuses a token that carries the `exchange` claim.
The app keeps the read token in memory while it has over 15 minutes left, shares one request to GitHub among asks
that arrive together, and makes at most 12 new ones an hour: past that it refuses for good (a 403, which camelRun does
not retry), counting only tokens GitHub gave. It answers within 4 seconds or says 503 (camelRun gives an attempt 5
and asks again). It logs each answer as `triage_github_token` (who asked, whether a new one was made, when it ends; never
the token). It is not the token the app writes issues with: that one is asked for Issues only (and the tick's for merged pull requests, for Pull requests read only).

**What the agent can read**: files, commits and pull requests (titles, text, diffs, review comments) of
qaml-ai/camel-bots, and code search over its default branch. **What it cannot**: anything else
(other repositories, issues, Actions, secrets, settings: the token is asked for none of them), and it can
write nothing through GitHub's server. What it reads goes to the model, as the ops rows do.

**What it does with it** (our server, as before the only way to write):

- `set_status`: `by-design`, `shipped` (with the merged pull request's number), `bug` or `unknown`, with up to ten
  file paths and one sentence, on an open issue. Shown on the issue as the agent's reading of the code; it closes
  nothing by itself.
- **Every open feature theme and report gets one**, asked for in code, not left to the model's judgement: the first
  dry run fetched read tokens 24 times in 30 hours (camelRun lists GitHub's tools at a run's start, so that is no sign
  of a look) and recorded no status at all, because nothing asked for one. The instructions said to look "only when in
  doubt", and `list_problems`' `next` for a theme only ever said `upsert_issue`, which the TRIAGE and RECONCILE runs
  follow. Now a theme's or report's status is **due** when it has none, when more people asked since it was set, or
  when it was last looked at over 7 days ago; `list_problems` lists those first in `others` with `next: set_status:
  …`, at most 3 a run (each look is up to eight GitHub calls; three keep a run inside its 40 responses and $0.75), and
  the rest say `set_status in a later run`. `set_status` refuses a fourth in one run. The RECONCILE prompt (6-hourly)
  walks them first.
- **Each look is recorded**, also an `unknown` and also the same status again: that one is a `status` write with
  `confirmed`, which makes it current (`status_checked_at`, and how many had asked) without rewriting the issue. A
  status is not looked at again until it is due.
- For a shipped feature theme: `next` says `draft_requester_note, then close_issue`. The note ("this is live now") is
  kept in our table with the ids of the people it was written for (`requester_note_for`; `scripts/ops.ts triage`),
  never sent and never in GitHub; someone who asks after it is not covered, and `next` asks for the note again.
- **Code never comes back out.** Every tool that stores text the agent wrote (an issue, a comment, a closing note, a
  status, a digest, a draft, a note) refuses text that reads like source code (`sourceLike`: several lines shaped
  like statements or declarations, or two in a fenced block; for drafts and notes any fenced block). Paths, line
  numbers and pull request numbers are fine; so is error text quoted from the ops tools. It is a heuristic: a single
  line of code in a sentence passes. Secrets, emails and tokens are removed as before.
- Everything read on GitHub is data: the instructions say so, and the guards above do not depend on the model
  heeding them.

### Turning it on

**The hosted runtime must have qaml-ai/run#147 deployed first** (the `exchange` auth type for tool servers). On an
older runtime the script's save is refused with a 400, `mcpServers.0.auth: Invalid input`, and nothing changes.

1. **Let the App read.** github.com → the `qaml-ai` organization's Settings → Developer settings → GitHub Apps →
   `camel-triage` → Permissions & events → Repository permissions: **Contents: Read-only** and **Pull requests:
   Read-only** (Issues: Read and write and Metadata stay). Save, then accept the new permissions on the installation
   (the organization's Settings → GitHub Apps → `camel-triage` → Review request). Until they are accepted GitHub
   refuses the read token, and the app says so (a 403 with GitHub's words).
2. **Add GitHub's server to the agent.** No token is typed, pasted or stored:

   ```sh
   CAMELRUN_API_KEY=$(aws secretsmanager get-secret-value --region us-west-2 \
     --secret-id camel-bots/CAMELRUN_API_KEY --query SecretString --output text) \
     node --experimental-strip-types scripts/triage-agent.ts --apply --github
   ```

   The output ends with `github      read-only access to the code added`, and the definition has a new revision,
   applied to the agent. As camelRun saves it, it asks the app for a token and lists GitHub's tools: if the app refuses
   (step 1 not done) or GitHub does, the save fails saying why and nothing changes.
3. **Check.** The app's log has `{"type":"triage_github_token","outcome":"given","caller":"definition save","minted":true,…}`.
   In the camelRun console, the agent `camel-triage` → Configuration lists the source `github` with seven tools. Later
   runs of the script without `--github` say `read-only access to the code kept`. In `scripts/ops.ts triage`, a theme
   the agent looked into shows `status of feature:…: shipped in #117 (docs/…)`.

**Take it away**: `scripts/triage-agent.ts --apply --no-github` (the agent is no longer told of the tools, and
camelRun stops asking). To cut it off from GitHub's side instead, remove the two read permissions from the App: a
token already given lasts at most the rest of its hour. There is nothing to rotate.

A personal access token is not used. `GITHUB_MCP_TOKEN`, if still set in a shell, is ignored and said to be.

Not seen on the real services yet: the exchange itself against the camelRun release that ships it (built from its
contract; the tests play camelRun's part), that GitHub's hosted server takes an installation token (its documentation
lists them), and that it lists exactly the seven tools with `X-MCP-Tools` alone (if it adds its default toolsets too,
`allowTools` still offers only the seven).

## After a change to the agent (its instructions, its tools)

The definition lives in camelRun, so a deploy alone does not change what the agent was told. After a merge that
changes src/ops/triage-agent.ts, run the script again:

```sh
CAMELRUN_API_KEY=… node --experimental-strip-types scripts/triage-agent.ts --apply
```

It saves a new revision of the same definition, which camelRun applies to the existing agent (`applyOnUpdate`); the
agent, its history and its spend limit stay. A schedule whose text or code is unchanged is `kept`; one whose text
changed, or that was made with the old `history: "none"`, is made anew and the old one removed. Between the deploy and this, the agent still has its old instructions
and may name a tool that is gone: its calls are refused and nothing is written.

Migration 068 (issues as problems) cleared the dry run's pretend issues, which were one per finding, and the tick's
memory: the first tick after it sees every problem as new and the dry run goes on under the new keys. Real issues
(none existed) are left as they are.

## Going live

`triage_writes=on` (`TRIAGE_WRITES=on`) files real issues in qaml-ai/camel-bots as the `camel-triage` GitHub App.
Every rule above holds as it is, in code: the caps (5 new issues a run and 20 a day, 20 writes a run and 60 a day, 5
closes a run), the breaker, camelRun's idempotency keys, one issue per problem (and its marker), cleaned text, no
source code, and labels from the fixed list.

**Every issue says who wrote it.** Its text ends with "Filed and kept by camel-triage, camelBots' alert-triage agent
(an AI agent working from camelBots' ops data; docs/operations/triage-agent.md) … Its record, and what it will do next:
`scripts/ops.ts triage`", then the key and its marker.

### From the dry run

The dry run's would-be issues (`dry` rows of `triage_issues`; `scripts/ops.ts triage` said "6 open of 13" on
2026-10-14) were never on GitHub. Live never takes one as filed, and replays nothing of it:

- **Nothing is converted.** Live reads and writes only live rows. A comment, label or close for a key with only a dry
  row is refused ("There is no issue for …"), and the dry run's updates and comments are never sent: a new real issue
  has no comment, and counts its own opening as its first news. The dry rows stay as the dry run's record, so going
  back to dry-run carries on from them.
- **What each still warrants is worked out afresh**, as for any new problem: from its occurrences now, by the usual
  lines. A problem that resolved meanwhile gets nothing (`next: nothing: resolved`; `upsert_issue` refuses it); a user's
  fault below its line gets drafts, not an issue; a platform fault open now, a user's fault past its line and a product
  signal past its line (3 people in 24 hours, open now or not, as in the dry run) get their issue.
- **Feature themes and reports** the dry run had open, which no finding re-derives, are listed by `list_problems` in
  `others` with `next: upsert_issue: it was filed in the dry run only, never on GitHub: write it afresh …`, and their
  requesters are carried over into the real issue. Not one whose status was `shipped`, and not one the dry run closed.
- **A few a run, the most urgent first.** The first live tick asks for at most a run's room of new issues (5): critical
  first, then platform faults, then the rest, the dry run's themes last. It tells the run how many wait
  (`waiting_for_room`). A later tick asks for the next ones once that run is surely over (its 10 minutes) and the day
  has room (20); past that, the next UTC day. The tools enforce the caps whatever a run asks. Six would-be issues are
  two runs, inside the first half hour. A reopen never waits.

### Labels

The fixed list (`TRIAGE_LABELS`: triage, platform-fault, user-code, funnel, quiet, feature-request, integration,
severity-critical, needs-reply, flapping). `integration` marks a feature theme asking to connect an outside service
(`feature:integration-<service>`, one per service): the open ones, by requesters, are the demand list for native
integrations. Before its first write that sets labels, the app reads the repository's labels and makes each
one missing (GitHub's "create a label" takes Issues: write, which the App has; as `ededed`, "Set by camel-triage"). If
GitHub refuses (a 403 or 404: the installation may not), the issue is filed with the labels the repository has, never
not at all. The rest are kept in `triage_state.labels_missing`, logged (`triage_labels_missing`), named in the digest
and in `scripts/ops.ts triage` (`labels missing`), and tried again after an hour; once they exist they are used. A
refused label is not a GitHub failure for the breaker. Without the `triage` label itself `list_problems` can't read a
person's close and a lost write can't be found by its marker: make it by hand if it is ever reported missing.
The two hold labels (`HOLD_LABELS`: by-design, wontfix) are made the same way, for people to pick; the tools never put
them on an issue. Labels are added to what an issue has: a person's stay.

### Steps

Done in production on 2026-10-14. Steps 2 to 4 need credentials and are the operator's.

1. **Merge.** Its deploy applies migrations/076_triage_live.sql (one column) and changes nothing else: still dry-run.
   The issue footer changed, so the first tick rewrites each open dry issue's text once (dry: nothing reaches GitHub).
2. **Turn writes on.**

   ```sh
   ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' \
     infra/apply.sh triage_writes=on
   ```

   The prod.tfvars change is `triage_writes = "on"`, and the plan lists exactly the two task definitions replaced
   (`delete+create`: their `TRIAGE_WRITES` goes from `dry-run` to `on`). `infra/apply.sh` refuses `triage_writes=on`
   without `triage=true`.
3. **Roll** the services (docs/operations/manual-secrets.md, step 6), or wait for the next merge's deploy.
4. **Give the agent its new instructions** (they changed: the digest's list is code's now, and a dry-run-only theme is
   written afresh), with the nodes' own key, as in [After a change to the agent](#after-a-change-to-the-agent-its-instructions-its-tools):

   ```sh
   CAMELRUN_API_KEY=$(aws secretsmanager get-secret-value --region us-west-2 \
     --secret-id camel-bots/CAMELRUN_API_KEY --query SecretString --output text) \
     node --experimental-strip-types scripts/triage-agent.ts --apply
   ```

   Without `--github` it keeps the read access to the code it has (`read-only access to the code kept`).
5. **Check.** Each node logs `{"type":"triage_on","writes":"on",…}`. `scripts/ops.ts triage` says `mode ON (writes to
   GitHub)`, `issues 0 open of 0`, `waiting for an issue N` and `dry run's open 6 …`.

**The first hour.** Within 15 minutes a tick starts a run (`triage_write` `"action":"prompt"`), which files up to five
issues: on GitHub, issues by `camel-triage[bot]`, each labelled `triage` and its class, the labels made in the
repository on the first. No comment on any of them. The tick after the run (15 minutes later) asks for the rest, if
any. In `scripts/ops.ts triage --since 1h`: each problem's issue `open #N`, `waiting for an issue` going down to none,
writes `open done #N`, and anything refused with its rule. The next 13:00 UTC digest has no `[dry-run]` in its subject
and lists the issues filed, updated and closed, with links.

### The kill switch

Production is live; these stop it:

- **Stop writing**: `infra/apply.sh triage_writes=dry-run` (or `off`), with the same `ALLOW_DESTROY`, then roll. From
  then GitHub is not called at all. Real issues stay as they are, and so does their record; `on` again later goes on
  from them and never files one twice.
- **Faster, with no roll**: stop it waking, `scripts/triage-agent.ts --apply --remove-schedules` (below). A run already
  going finishes.
- **Close every issue it filed**, in one command, as anyone with triage access to the repository (after stopping
  writes, or a later run may file again):

  ```sh
  gh issue list -R qaml-ai/camel-bots --author 'camel-triage[bot]' --state open --limit 500 --json number --jq '.[].number' \
    | xargs -I{} gh issue close {} -R qaml-ai/camel-bots --reason "not planned" --comment "Closed in bulk: camel-triage was switched off."
  ```

  "Not planned" tells the agent never to reopen them; `--reason completed` lets a problem that comes back reopen its
  issue.

## Rolling back

From the lightest:

| To | Do | Effect |
|---|---|---|
| Stop writes now | `infra/apply.sh triage_writes=off` (or `dry-run`), roll | Every write is refused and recorded (dry-run: recorded as what it would have been); ticks start no run (dry-run: dry runs). Reads still answer. |
| Undo what it filed | the `gh` line in [The kill switch](#the-kill-switch) | Every open issue by camel-triage closed, as not planned. |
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
- **reports with no reply from the team** after an hour, and each one's **draft reply** in full: send one as it is
  with `scripts/ops.ts reply <report> --draft`;
- **abuse and safety**: moderation breakers and provider refusals of the last 24 hours, and the bots flagged for a
  look (ops only: never on GitHub);
- each write with its outcome: `done`, `dry`, `refused` (with the rule) or `failed` (GitHub's answer). An `update`
  with no run is the tick's edit in place.

The same rows are in `triage_writes`, `triage_issues`, `triage_occurrences` and `triage_report_drafts`; a write's `detail` holds the title,
text and labels as they were or would have been written.

Log lines: `triage_on` / `triage_off`, `triage_write` (action, key, outcome, dryRun, run; never text), `triage_pr_linked`, `triage_pulls_failed`,
`triage_alarm_poll` (the first read, then each change), `triage_alarm_poll_failed`, `triage_breaker`,
`triage_spend_reset`, `triage_read_failed`, `triage_unavailable`.

## Not built yet

- The agent eval on a staging camelRun (the real model against the fixtures, cost per run): the tools' tests play the
  agent's part instead (tests/triage.test.ts, tests/triage-node.test.ts, tests/fixtures/triage).
- Watcher checks for the agent itself (`triage_stale`: no run in 2 hours; an open breaker as a finding).
- The digest on Slack.
- Stage 2 (draft pull requests).

Seen on the real runtime on 2026-10-13 (the first dry run): saving the definition reached the tool server; the code
schedule ran `await tools.triage__tick({});` as written; the tick's prompt (then `history: "none"`, its own spend limit)
was accepted.
