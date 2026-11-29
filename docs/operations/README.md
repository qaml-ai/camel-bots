# Operating camel-bots

Production is https://bots.camelai.com: two ECS Fargate services (`camel-bots`, the nodes; `camel-bots-gateway`, the
shared app's gateway) in AWS account 904534089871, us-west-2, with one RDS Postgres, an S3 snapshots bucket and an
ALB behind Cloudflare. Infrastructure: [infra/terraform/README.md](../../infra/terraform/README.md). Every merge to
main deploys itself once CI passes.

**Operators** are the people with production AWS access. They run the ops CLI, `infra/apply.sh`, `infra/secrets.sh`
and `infra/ecs-deploy.sh`. **Coding agents** read docs, code and the issues
([AGENTS.md](../../AGENTS.md)). They never fetch credentials. When a step needs credentials, they ask an operator.

## Runbooks

| Doc | Use it when |
|---|---|
| [observability.md](observability.md) | Something looks wrong in production, or you want numbers: the ops CLI, the watcher's checks and what each finding means, alert emails and the daily digest, the `/ops` dashboard, the ops MCP connector, the read-only ops token, debugging recipes |
| [triage-agent.md](triage-agent.md) | Working with camel-triage, the agent that files GitHub issues from the findings: its rules, settings, record, kill switch |
| [../rewards.md](../rewards.md) | Earned credits: `CREDIT_REWARDS` on by default, monthly budget, caps, notices, reports and block/unblock |
| [../referrals.md](../referrals.md) | Referral credits: `REFERRALS` off/team/on, `REFERRALS_MONTHLY_USD`, reports, review signals and rollout |
| [staged-rollouts.md](staged-rollouts.md) | Turning on a risky flag (team first, then everyone), the smoke bot, what catches a broken rollout |
| [gateway-leases.md](gateway-leases.md) | Running more than one gateway task (`DISCORD_SHARDS=leased`): who holds which Discord connection, what moves on a deploy or crash, turning it on and back off |
| [deploy-safety.md](deploy-safety.md) | Changing anything about how nodes start, drain or hand bots over; judging whether a deploy can lose or repeat an event |
| [twitch.md](twitch.md) | Twitch for bots: camel's Twitch app, its EventSub subscriptions and webhook, limits, turning it on |
| [manual-secrets.md](manual-secrets.md) | Setting or rotating a secret set by hand (Discord app, camelRun key, optional ones) |
| [roblox.md](roblox.md) | ctx.roblox and the Roblox link page: turning on Roblox's sign-in (its OAuth app and secrets), rate limits, what is kept |
| [camel-app-rules.md](camel-app-rules.md) | A bot on Camel's app had a DM or kick refused (`camel_app_*` limit hits), Discord stopped an app's DMs (`app_dms_stopped`), or the rules need changing |
| [moderation-breaker.md](moderation-breaker.md) | A bot was stopped for mass bans, kicks or deletes (`moderation_breaker` finding), or the limits need changing |
| [bans.md](bans.md) | Banning or unbanning an account or a bot for abuse: what each ban does and doesn't, `scripts/ops.ts ban`/`unban`/`bans` and the ops MCP's `ban`, retrying a ban whose later steps failed |
| [owner-notices.md](owner-notices.md) | Telling owners their own app's bot went offline or that Discord refuses its sends for Missing Permissions, and turning those notices on |
| [template-updates.md](template-updates.md) | Template safety fixes: dry run, rollout, owner notices and undo |
| [templates.md](templates.md) | Do the base templates earn their keep: who holds copies, and whether those bots do better |
| [data-handling.md](data-handling.md) | What we keep of Discord message content and members' presences, where, how long, who reads it, and deletion (the Message Content and Presence intent answers) |
| [self-heal.md](self-heal.md) | Self-healing bots: the payloads captured with failed events, the fixable-error classes, `scripts/ops.ts heal --dry`; attempts in shadow mode (`HEAL_MODE`), `heal --attempts` |
| [byob-token-resets.md](byob-token-resets.md) | Many own apps suddenly `needs_token`: why Discord resets tokens |
| [builder-eval.md](builder-eval.md) | Before shipping a change to camel-builder's model, thinking level, prompt or tools |
| [The About me line test](#the-about-me-line-test) | Reading the "Try /camel create" test, or turning it off (`BIO_TEST=off`) |
| [../ci.md](../ci.md) | CI or Deploy failed; a flaky test |
| [infra/terraform/README.md](../../infra/terraform/README.md) | Infrastructure: what exists, scaling, the camelRun tenant and its limits, logs, costs |

## Who can see what

| Surface | What | Who, and how |
|---|---|---|
| `scripts/ops.ts` | Production as tables (observability.md, "Commands"). Read-only, except `reply` (reaches a user) and `budget <user> <usd>` (changes their bots' spend) | Operators: `scripts/ops.ts login` reads `camel-bots/OPS_TOKEN` from Secrets Manager into `~/.config/camel-bots/ops-token` (0600) |
| `/ops` page | The team's dashboard in the web app: growth, usage, support, health | The team's Discord accounts (`OPS_MCP_USERS`), signed in |
| `/ops/mcp` | The same rows as MCP tools, for claude.ai (the **camelBots ops** connector) | The same accounts, through the connector's sign-in with Discord |
| `GET /api/ops/:tool` | The same rows for a scheduled agent, with a bearer `OPS_READ_TOKEN` (not `spend` or `blockers`) | Whoever was given a read token. Off unless set |
| CloudWatch, ECS, RDS | Logs, metrics, tasks | Operators' AWS credentials |

None of them shows tokens, secrets, sessions, bots' source or what people wrote to camel-builder. The one exception is
`builder <user> --content --reason "…"`, which is recorded (observability.md, "What it never shows").

## Alerts: who hears what

| Source | What | Goes to |
|---|---|---|
| The watcher (src/ops/watcher.ts, every 5 min) | A `platform_fault` finding opening, and again resolving (after 15 min unseen) | Email to `OPS_ALERT_TO` (default support@camelai.com) |
| The watcher's daily digest (after 15:00 UTC) | Every other finding (`user_fault`, `product_signal`, `quiet`), the day's numbers, camel-builder's reports | The same address |
| CloudWatch alarms (below) | Load balancer, node health, memory, database | SNS topic `camel-bots-alerts`, by email to the CTO (`alert_email` in infra/terraform/variables.tf) |
| camel-triage (triage-agent.md) | One GitHub issue per problem in qaml-ai/camel-bots, from the findings and alarms; a digest at 13:00 UTC | GitHub issues by `camel-triage[bot]`; the digest by email to `OPS_ALERT_TO` |

Each check's class, threshold and first step are in observability.md ("Classes", and the table under "Email").
`scripts/ops.ts findings` lists what is open now.

### CloudWatch alarms

From infra/terraform/alarms.tf. Each one notifies both when it fires and when it recovers.

| Alarm | Fires when |
|---|---|
| `camel-bots-unhealthy-hosts` | a node failed the load balancer's `/healthz` check for 3 minutes |
| `camel-bots-alb-5xx` | over 10 5xx the load balancer made itself (no healthy target, reset, timeout) in 5 minutes |
| `camel-bots-target-5xx-rate` | over 5% of requests to the nodes returned 5xx in two 5-minute periods in a row, with at least 20 requests |
| `camel-bots-memory`, `camel-bots-gateway-memory` | a service's tasks are above 85% memory for 10 minutes |
| `camel-bots-database-cpu` | Postgres above 80% CPU for 15 minutes |
| `camel-bots-database-cpu-credits` | the burstable instance's CPU credits under 30 (it will be held to its baseline) |
| `camel-bots-database-storage` | under 5 GB free (storage autoscales to 200 GB) |
| `camel-bots-database-memory` | under 256 MB of freeable memory for 15 minutes (it is about to swap: move to a larger class) |
| `camel-bots-database-swap` | over 256 MB of swap in use for 15 minutes (the working set no longer fits) |

All three measure the one load balancer that serves `bots.camelai.com` (`local.ingress` in `alarms.tf`, the group its nodes
register in). Until 2026-11-01 they measured the load balancer the cutover had already emptied, so 5xx on the serving one
went unalerted (1,770 on 2026-10-24).

camel-triage also reads alarms whose names start with `TRIAGE_ALARM_PREFIXES` (`camel-bots-` and
`camelai-agent-runtime-`, as in production). It files an issue for one still in ALARM, or for one that fired 3
times in a day (triage-agent.md, "AWS alarms").

## Deploys

- **CI → Deploy.** Every push to main runs CI. When it passes, `.github/workflows/deploy.yml` builds the arm64 image
  (or finds it in ECR, tagged with the commit's first 12 characters) and runs `infra/ecs-deploy.sh <tag>`. That script
  registers a task definition revision for each service (a copy of the latest with the new image), rolls both
  services (the new task first, then the old one drains), and waits until the new tasks are healthy. It takes about
  4-5 minutes from push to deployed (docs/ci.md).
- **A superseded commit is skipped.** CI runs can finish out of order. When production already runs a commit that
  contains this one (`git merge-base --is-ancestor`), Deploy logs "Production already runs …; not deploying" and stops
  rather than roll production back. Concurrent deploys queue (`concurrency: deploy-production`), and a deploy that a
  newer one replaced stops waiting ("superseded").
- **The post-deploy smoke.** With `SMOKE_BOT` (`app_env`: a team bot with an agent), the first node of each deploy
  (image tag and task definition revision, so a settings-only roll counts) runs one real agent turn of that bot and one
  ctx.ai call on camelRun, as the bot's own would run, on its own key: nothing reaches Discord or the bot
  (src/ops/smoke.ts). `infra/ecs-deploy.sh` waits for it at `/healthz/smoke` and fails when it failed; the watcher's
  `smoke` finding (critical) alerts, with camelRun's words, as does `agent_turns` when turns fail across bots. Healthy
  targets alone don't show bots' AI works: on 2026-10-15 every agent turn failed while /healthz was green. A
  `SMOKE_BOT` that can't be smoked (deleted, unpublished, or its released version declares no agents) is
  `skipped`: the deploy goes on, printing "smoke: SKIPPED (<why>)" and an Actions warning, and the watcher's
  `smoke_skipped` finding stays open (emailed) until `SMOKE_BOT` names a bot that can be.
- **The deploy check.** Once every old task has stopped, `infra/ecs-deploy.sh` asks `/healthz/deploy?since=<rollout
  start>` (src/ops/deploy-check.ts) how the gateway messages since the rollout fared. It measures how late each one
  reached the inbox after Discord sent it (from the time in its id), and whether each ran. A message given up on, or
  still not run when the check gives up (10 minutes), fails the deploy ("lost"), and so does one received more than
  15 s late ("late"). The rollout can't be undone by then: this tells, and the logs to read are in its message.
  `tests/rolling-deploy.test.ts` shows the same in CI: a rolling deploy of two gateway nodes and a node, under a steady
  stream of messages, loses none, runs each once and delays none past 5 s.
- **Check after a deploy**: `scripts/ops.ts health` (every node on the new sha, drain times), `errors --since 15m`,
  `inbox`.
- **Roll back**: revert the commit on main, which deploys like any other. To go back faster, an operator runs
  `infra/ecs-deploy.sh <older tag>` with an image already in ECR. The next merge to main deploys forward again.
- A deploy drains each node (SIGTERM): it stops taking work, finishes running events, snapshots and releases its
  bots. Fargate kills it at 120 s. The `slow_drain` finding fires past 90 s. What a deploy can lose or repeat:
  deploy-safety.md.

## Changing production settings: `infra/apply.sh`

Terraform is applied only through `infra/apply.sh`, by an operator with AWS credentials for 904534089871 and
`CLOUDFLARE_API_TOKEN`. Never use a bare `tofu apply`.

1. It downloads production's settings, `s3://camelai-terraform-state-904534089871/camel-bots/prod.tfvars`, and applies
   any `name=value` arguments to them (`infra/apply.sh triage_writes=on`), showing the change.
2. It plans and lists every resource change.
3. It refuses a plan that deletes or replaces anything unless `ALLOW_DESTROY` names each address. A changed environment,
   secret wiring or CPU/memory replaces both task definitions (only a new revision is registered):
   `ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]'`. It also refuses
   unsafe combinations: tasks above 0 while a secret is missing, an optional secret wired in before it has a value,
   `triage=true` without `inject_github_app=true`, `triage_writes=on` or `triage_alarms=true` without `triage=true`,
   and `mail_feedback_enabled` before its subscription is confirmed.
4. It applies only after you type `apply` (`CONFIRM=apply` when not at a terminal), and only then uploads the changed
   `prod.tfvars`.

**Settings that reach the tasks roll out with the apply.** The services ignore `task_definition` changes
(`lifecycle.ignore_changes` in ecs.tf), so an apply that changes the environment, a secret's wiring or CPU/memory
replaces the task definitions (`ALLOW_DESTROY` above) and then rolls the services onto them with the image they run:
`infra/ecs-deploy.sh <running tag>`, with its checks. If that roll fails, the apply has still happened, and the
script prints the command to roll again. `NO_ROLL=1 infra/apply.sh …` leaves the new revisions for the next deploy.

A change to an IAM policy alone (`aws_iam_role_policy.task`) needs no roll: running tasks get it at once.

## Secrets

Every secret reaches the tasks as an environment variable from Secrets Manager `camel-bots/<NAME>`
(infra/terraform/README.md, "Secrets").

- **Generated by Terraform**: `SESSION_SECRET`, `INTERNAL_SECRET`, `OPS_TOKEN`, `DATABASE_URL`. To rotate one, bump its
  `*_version` variable, apply and redeploy.
- **Set by hand, required**: the Discord app's four (`DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`,
  `DISCORD_CLIENT_SECRET`) and `CAMELRUN_API_KEY`. Tasks can't start without them.
- **Set by hand, optional**: `OPS_READ_TOKEN` and the triage GitHub App's three `GITHUB_APP_*`. The feature stays off
  until the value is set and its flag (`inject_ops_read_token`, `inject_github_app`) wires it in.

```sh
infra/secrets.sh status            # which have a value; never prints one
infra/secrets.sh set <NAME>        # paste the value (hidden) or pipe it in
```

Then wire it in and roll it out, as above. The steps for each: manual-secrets.md. Tasks read secrets only when they
start, so a new value takes a deploy.

Referral settings: `REFERRALS` (`off`, `team`, `on`) and `REFERRALS_MONTHLY_USD` (default $10,000) use the same
settings procedure. Team means `OPS_MCP_USERS` and `pw_` accounts. See [referrals](../referrals.md#settings-and-rollout).

## Model settings

Non-secret settings come from `var.app_env` in infra/terraform/variables.tf. Its default is production's (merged with
mail and triage settings in ecs.tf). The nodes read them at start (src/app/main.ts).

| Variable | Production | What |
|---|---|---|
| `BOT_MODEL` | `azure/gpt-6.1-terra` | Every bot's AI: `ctx.ai`, its agents, live and in previews. CamelRun defaults this model to low reasoning |
| `BOT_MODEL_FALLBACK` | `azure/gpt-6-luna` | What `ctx.ai` retries on once when the bots' model fails a run for credit, a rate limit or a 5xx. Agents have no fallback |
| `BUILDER_V2_MODEL` | `azure/gpt-6.1-terra` | Model for native v2 builders and bot managers. Defaults to `BUILDER_MODEL` when unset. CamelRun uses low reasoning for GPT-6.1 Terra |
| `BUILDER_MODEL` | `openrouter/meta/muse-ember` | The legacy builder's and its workers' model |
| `BUILDER_THINKING` | `high` | The legacy builder's and its workers' thinking level. Accepted values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` |
| `BUILDER_WEB` | unset (on) | camelRun's `web_search` and `web_fetch` for camel-builder (not its workers), and the prompt's line on them; `off` takes both out (a new definition revision, applied to live builders at once): the kill switch, set in `var.app_env` |
| `BUILDER_TEMPLATES` | unset (on) | camel-builder's and its workers' `use_template` (templates/), `create_bot`'s `templates`, the prompts' line on them and the `templates` guide; `off` takes them all out (a new definition revision). For the builder eval's A/B ([builder-eval.md](builder-eval.md)); production leaves it unset |
| `TEMPLATE_AUTO_UPDATES`, `TEMPLATE_AUTO_UPDATES_BATCH` | unset (off), 20 | `on` enables automatic template safety fixes; anything else is off. Batch is a positive integer per 30-minute pass. Read the [dry run and rollout](template-updates.md) first |
| `HEAL_MODE` | `on` (since 2026-10-23; `shadow` from 2026-10-22) | Self-healing ([self-heal.md](self-heal.md), "Phase 1"): `shadow` has each bot's heal worker (camel-builder's worker model, `BUILDER_MODEL`) fix a scratch copy of live bots' failures, verifies and records them, never releasing; `on` prompts the owner's idle camel-builder in their chat using their normal builder budget, tools, publish and rollback (phase 1b); `off` attempts nothing; anything else stops the node |
| `MONEY_JOBS` | `dry` (since 2026-11-28) | The money jobs on the Workers deploy (src/app/money-tick.ts; the Node timers stopped at the cutover): `dry` computes what each round would do now and writes nothing but its summary, read with the `money` tool (`jobs.dry`) or `select value from ops_state where key = 'money_tick_dry'`; `on` runs the rounds every 5 minutes (rewards, referrals every 15), bounded per tick by `MONEY_CAPS` so the backlog goes in hours, and skips the DM for a reward paid more than 48 hours after it was earned; `off` runs nothing. Set it in `cloudflare-worker/wrangler.jsonc`. |
| `SMOKE_BOT` | mochi (`b38b998981b759286`; pippy until it was deleted on 2026-10-28) | The bot the post-deploy smoke runs on ("Deploys" above; [staged-rollouts.md](staged-rollouts.md), "The smoke bot") |

`BUILDER_PROMPT` (lean prompt, PR #191) and `BUILDER_DELEGATE` (workers write every bot, PR #189) are not merged.

**To change one**:

1. Evaluate a builder change first ([builder-eval.md](builder-eval.md)).
2. Open a PR that changes the line in `app_env`'s default, and merge it. The merge deploys code only.
3. An operator runs `infra/apply.sh` with the `ALLOW_DESTROY` above. The plan shows the two task definitions replaced
   with the new value.
4. The apply rolls the services out, waiting for the smoke and the deploy check.
5. Check the logs. Each new node saves the v1 camel-builder definition once, on first use, and camelRun applies a
   new revision to live v1 builders (`builder_definition_applied`, with `failed: 0`). A bot's agents move to a new
   `BOT_MODEL` at their next send (`agent_model_followed`), and `ctx.ai` uses it from the next call.

Camel Bots sets `BUILDER_V2_MODEL` when it creates a native v2 builder. An idle model update applies it to existing v2
builders and picks up builders after their v1 handoff. Legacy definitions keep their current model and thinking while
v1 turns drain, including turns waiting for input.

Deploy CamelRun's GPT-6.1 Terra support before applying these settings. To roll this model change back,
restore `BOT_MODEL=azure/gpt-6.2-sol` and `BUILDER_V2_MODEL=azure/gpt-6.2-sol`, and existing v2
builders, managers, and bot agents will pick up the model on their next turn.

**Roll back** by the same steps with the old value: revert the PR, apply, roll. Between the apply and the roll nothing
has changed in production, so a mistaken apply is undone by applying the previous value.

## Budgets and limits

Creator accounts get higher builder and bot allowances while active; the greater of the tenant default, the owner's bot budget and the creator allowance applies. Approve, decline (`scripts/ops.ts creator decline <user> [--reason not_about_camelbot|missing_basics|not_found|other] [--note TEXT]`), extend, remove, approve a video (`scripts/ops.ts creator approve-video <user> <videoId> [--note TEXT]`) or reject one (`scripts/ops.ts creator reject-video <user> <videoId> [--reason not_about_camelbot|missing_basics|not_found|not_new|not_yours|other] [--note TEXT]`) only on the operator's word. Application approvals also accept `--note TEXT`; see [creators](../creators.md).

On every review, check the video says camelBot is a Discord bot builder, tags @usecamelAI and has #ad or #sponsored.
Approved creators must also put their code in the caption. Use `missing_basics` when any of these is missing, for
applications and weekly videos. The Creators tab shows the same checks beside each pending review.

| Limit | Default | Where | Reviewed: date, why it exists, hits at last review |
|---|---|---|---|
| A bot's AI a UTC day (`ctx.ai`, agents, transcribe, images) | 45 credits shared by all of a person’s bots, `src/shared/free-tier.ts` (2026-11-11) | camelRun's end-user credits ("End-user credits" below). Past it the owner's paid credits pay, if they have any; else camelRun refuses a call or cuts a run, and the bot is told the shared free AI is used | 2026-10-30. Why: bounds what free bots cost us. Hits, 7 days from logs: 597 agent sends, 1,344 voice calls, 67 `ctx.ai` calls. Past it: credits, `budget` |
| A bot's `ctx.decide` a UTC day | $0.25 a bot, `DECIDE_DAILY_USD` | `decide:<id>` under the bot's subject, allowance only (`decide:*` paid limit 0). Then the normal bot wallet; no owner override. Previews and heal replays keep their payer | 2026-10-30. Why: a day's cheap decisions apart from the bot's other AI. Hits: not counted; past it the bot's wallet pays. Set ahead of real use; review by 2026-11-29 |
| One person's bots, raised | up to $50 a bot | `scripts/ops.ts budget <user> <usd>`, operators only, when the person asked; `default` takes it back. Recorded as `ai_budget_set` | 2026-10-30. Why: the ceiling on an operator's raise. Hits: not counted. Set ahead of real use; review by 2026-11-29 |
| A person's camel-builder a UTC day | 60 credits, or 100 on the first two UTC days (`src/shared/free-tier.ts`, 2026-11-10); and at most 600 messages in 10 minutes | Its previews and drawings count too. Past it their paid credits pay, if they have any. First days and creators use per-person overrides. A hit opens the `builder_budget` finding (product signal) | 2026-10-30. Why: bounds free building. Hits: 90 on 10-29, 53 on 10-30 (budget, ops events), plus credit-stopped turns. Past it: credits. Messages: not logged before today; Set ahead of real use; review by 2026-11-29 |
| Earned people per owner | 50 a UTC month, 10 credits each | src/shared/rewards.ts; `limit_hit` `reward_people`. Past it no earning is recorded; another use next month can qualify. No per-owner override | 2026-11-01. Why: the founder set 50 for fear of spam, 500 credits a month. Hits: none yet |
| Earned servers per owner | 10 a UTC month, 50 credits each; at least 10 members | src/shared/rewards.ts; `limit_hit` `reward_servers`. Past the cap, use again next month; an undersized or unknown server can qualify on a later use once it has 10 members | 2026-11-01. Why: bounds server farming to 500 credits per owner per month; tiny test servers earn nothing. New program, no hits yet |
| New makers per owner | 50 a UTC month, 50 credits each | src/shared/rewards.ts; `limit_hit` `reward_makers`. Counts by the month earned, paid or waiting. A later round can qualify after reset while the touch and signup are within 30 days; no per-owner override | 2026-11-01. Why: bounds one owner's new-maker credits at 2,500 per month |
| Free-credit codes | Per-code uses and expiry; defaults 1,000 uses, 14 days, 50 credits | `reward code new` sets these. `max_uses` counts paid and waiting redemptions. Used-up, expired or disabled codes refuse; the operator can issue another code. No owner cap; the program budget applies | 2026-11-01. Why: bounds a posted code's total cost and lifetime |
| Code attempts | 10 per signed-in user per minute per node | `ClientLimit(10)` on every attempt; 429 `rate_limited` with `Retry-After`. Wait until the next minute | 2026-11-01. Why: prevents rapid guessing of credit codes |
| Earned-credit program | 1,000,000 credits per UTC month, all kinds and team included | `REWARDS_MONTHLY_CREDITS`; `limit_hit` `rewards_budget`. Unpaid earnings wait oldest first; operator can raise the budget. `/ops/rewards`, `reward_spike` past 80% | 2026-11-01. Why: $10,000 face-value budget bounds growth spend. New program, no hits yet |
| A person's paid credits a UTC day | No daily limit since 2026-10-30; only the balance bounds it, with `CREDIT_SKUS` | camelRun's `dailyLimit` is `null`; only `builder` and `bot:*` may spend paid credit (`bucketLimits`: each $1,000,000, camelRun's highest, in effect none; every other bucket 0). "Paid credits" below | 2026-10-30. Removed the $5 cap that stopped our first paying customer, with 10 turns refused on 10-30 |
| camelRun tenant's month | $10,000 (`CAMELRUN_MONTHLY_CAP_USD`, camelRun's `maxMonthlyCost`) | The watcher warns at 50% and alerts at 80% (`camelrun_spend`). At the cap every model call fails | 2026-10-30. Why: the last stop on runaway spend. Hits: none |
| camelRun tenant's definitions | 5,000 (`CAMELRUN_DEFINITIONS_LIMIT`; camelRun's per-tenant limit, 200 until qaml-ai/run#187) | The watcher warns at 80% and alerts at 95% (`camelrun_definitions`), and on any refusal (`agent_definitions`). At the limit releases with new agents fail; `scripts/ops.ts definitions --apply` frees unused ones | 2026-10-30. Why: camelRun's limit. Hits: refusals since #311, none in 7 days. Past it: `scripts/ops.ts definitions --apply` |
| camelRun tenant's busy agents | None on camelRun's internal tier; else its `maxAgents` for the tenant, or the usage tier's: agents running at once | The watcher warns at 80% and alerts at 95% of the day's peak (`camelrun_busy`), and on its refusals (`camelrun_busy_refused`); turns are refused as busy | 2026-10-30. No limit: our tenant is on camelRun's internal tier since qaml-ai/run#499 (inferred from `busyAgents.limit` null; 2026-10-28), so `camelrun_busy` has nothing to warn of and `busy` is still kept. Refusals, none in 7 days |
| triage agent | $100 a UTC day, $0.75 a run | triage-agent.md, "Spend" | 2026-10-30. Why: bounds our own agent. Hits: not counted |
| A node's Postgres connections | 10, `DATABASE_POOL_SIZE` | Per process. All nodes together must stay under the RDS instance's `max_connections` (about 190 on db.t4g.small); through RDS Proxy the proxy may use 90% of it | 2026-10-30. Why: RDS's `max_connections`. Hits: not counted |
| Inbound webhooks | 10/bot, 100/owner; 256 KB body; 30/hook, 60/bot, 120/owner per minute, and 120 a minute per sender address per node (before the URL is looked up); 2,000/bot and 5,000/owner per UTC day; 20/bot and 100/owner pending | src/app/webhooks.ts. Shared Postgres counters across nodes. 202 after durable acceptance; 429 with Retry-After when full. Normal runtime and AI budgets apply; no outgoing webhook fetches or extra provider charges | 2026-10-30. Why: anyone with a URL can send. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| `ctx.games.status` | Per node: 60 calls/bot/min, 300/owner/min, 1000 total/min (cache hits included; a refused call counts nowhere); 300 uncached queries/min; 32 in flight; 3 s deadline; 45 s cache, 1024 entries | src/games/status.ts. Public IPs and ports 1024+ only, checked after DNS/SRV and pinned on each connect. TCP/UDP response 64 KiB; FiveM two HTTP bodies of 64 KiB each. Raw output 8 KiB. No AI charge; at the uncached cap at most about 37.5 MiB/min of response bodies through NAT, about $0.002/min at $0.045/GB, plus request/protocol overhead. Limits are node-local and reset on restart. | 2026-10-30. Why: a bridge to anywhere, on our NAT. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| Feeds (`ctx.feeds`, manifest `feeds`) | 20 per bot, 100 per owner (other people's servers and DMs share 10 per bot, 50 per owner). The 5,000-URL platform cap counts all unwatched URLs and watches with fewer than three consecutive failed polls. Recovering watches count again. At or above the cap, the least recently touched unwatched URL gives way. Reads 30 a minute per owner, 1 MiB a fetch, 50 items kept, 10 events a poll per bot | src/app/feeds.ts. `limit_hit` `feeds`, `feeds_others_bot`, `feeds_others`, `feeds_platform`, `feed_reads`. Each URL polled once for all its bots every 5-15 min (failures back off to 6 h), four at a time per node; `feeds.polls`, `failed_polls`, `last_status` count them, `feed_poll_failed` logs a hash of the URL. Polling has no AI charge; bytes cross the NAT ($0.045/GB): a 1 MiB feed every 10 minutes is about 20 cents a month, less with 304s | 2026-10-30. Why: polling is ours to pay. Hits: not logged before today. Set ahead of real use; review by 2026-11-29. Why: 2026-11-24, other people's servers and DMs could fill a public bot's or its owner's whole limit |
| `ctx.fetch` a bot | 60 requests and 200 MiB a minute per node; text 1 MiB, a file 20 MiB (Discord's upload limit), 48 MiB of files an event, 10 s a request | src/app/outbound.ts. Files stay in the node's memory for their event, never in V8; `ctx.files.read` gives code 8 MiB of one. The bytes come in through the NAT gateway ($0.045/GB): a bot at its cap costs about $0.01 a minute, re-posting a 20 MiB video about $0.003 (in, and out to Discord) | 2026-10-30. Why: NAT cost, abuse. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| A node's V8 processes at once | 64, `AGENT_V8_MAX` (`AGENT_V8_PRESPAWN` started ahead: 2) | Each may map up to 512 MB; more wait their turn. On a 2 GB task, lower it before memory runs out | 2026-10-30. Why: a task's memory. Hits: not counted |
| Discord REST with the shared app's token | 50 a second for the token (Discord's global limit), shared by the live nodes by what they send: each publishes its rate every 5 s (`app_nodes.rest_per_second`) and may use what the others leave less a fifth, never less than an even split among the nodes sending; nodes sending nothing (quiet gateway tasks) take none | src/discord/rest.ts `globalAllowance`. Interaction responses don't count. Own apps' tokens keep 50 a second per node | 2026-10-30. Why: Discord's own limit. Hits: `Discord ... is rate limited` in bots' errors |
| Bot renames while in other servers | 2 per bot per rolling hour; `limitHit("public_rename")` | src/discord/pg-directory.ts. Refusal gives the minutes until another rename; owner servers alone have no new limit. Other-server command syncs run in the background. | 2026-11-09. Discord limits command creates per server and all these bots share Camel's token. |
| Public Terms and Privacy | 20,000 normalized Unicode code points per text; `limitHit("public_text_chars")` | src/api/public-links.ts, src/shared/bot-legal.ts. `400 text_too_long` says the current size and asks the owner to shorten it. No override: these texts are served to strangers in the app and HTML fallback. | 2026-11-10. Bounds owner-controlled public response size while allowing a pasted policy. No new rate limit. |
| Events' CPU and wall time | 2 s CPU, 30 s wall (120 s waiting on AI and images), 100 log lines by default; manifest's `limits` up to 10 s, 120 s, 500 | src/runtime/run.ts `EVENT_LIMITS`. Failed events' `reason`: `cpu`, `wall` | 2026-10-30. Why: the node's CPU, other bots' events. Hits: digest `event_wall`, `event_cpu`; paying people's: `paying_person_limited` |
| A bot's database | 400 MiB, 1 s a statement, 10,000 rows and 4 MiB a query, 16 MiB of changes an event | src/storage/local-db.ts `DEFAULT_LIMITS`. `database_mb` in the `bots` tool; `bot_storage` finding at 80% | 2026-10-30. Why: a node's disk and the Postgres log. Raised from 100 MiB on 2026-11-13 after animals-dex hit the cap; review by 2026-11-29 |
| Discord actions a bot | 200 per 10 s; creates 100 per 20 s; moderation and roles 30 a minute (its owner can raise it), deletes 60; DMs 10, people added 10 a minute | src/discord/host.ts `SendLimiter`, src/discord/manage.ts `MANAGE_LIMITS`. Hits: `limit_hit` `rate:<what>` | 2026-10-30. Why: Discord flags apps, and the shared app is everyone's. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| Discord's refused requests | A bot: 1,000 answered 401, 403 or 429 in 10 minutes (its page viewers' and public servers' apart; its `ctx.fetch` to Discord's API too). A node: 1,500 of its own; an address (an AZ's NAT, every node on it): 7,000, the other nodes' counts read once a minute. From 1,000 on a node or 5,000 on the address, bots with 50 or more of their own are held first. A channel lookup takes an action and a slot in the bot's window before it goes out, given back when it worked. Discord's refusal of access or a permission (50001, 50007, 50013) is remembered for the same request (its target and shape): the same again fails at once with the same error for 30 s, doubling at each refusal to 3 minutes. One route (a channel, server or role, with the request's shape) past 100 refused for access or permissions in 10 minutes (one person counting for 10 at most) fails at once, and so do one person's events past 100 refused (any channels, threads or content; an event naming no one counts as its server's), until those age out. Agents' answers count apart as `<bot>:stream`. Calls that aren't a bot's count apart too, each path as a class, their requests still waiting on Discord counting as refused: sign-ins, refreshes, installs, own apps' authorizations and their sweep's revokes, client-secret checks, app lookups and the Roblox link's Discord step (`web-signin`, `web-refresh`, `install`, `public-install`, `bot-authorizations`, `authorization-revokes`, `app-secrets`, `app-lookups`, `roblox-link`) are held at 30 refused in 10 minutes each, and at 10 for the person, network or bot whose doing it is; people's own reads of their servers (`user-tokens`, the web's and the Activity's) at 100, and 30 a person (from 50, people with 5 of their own are held first); Activity sign-ins' code exchanges (`activity-exchange`) at 40, and 10 for an own app (the shared app's count by no one, as Discord's proxy sends many people's from one address). All of them at their caps (410), with the busiest process's own 10 minutes (526) and a bot's 50, stay under a node's 1,000. A read with a token Discord just issued (a sign-in's `/users/@me`) is held only at the node's or address's ceiling, isn't retried, and counts for its exchange's class, so its refusals hold the next exchange; a token whose scopes leave out `identify` (trimmed on Discord's screen) isn't read at all. Held, they fail as Discord not answering does: `limit_hit` `discord_class_refusals` | src/discord/invalid-requests.ts (`BOT_INVALID_MAX`, `NODE_INVALID_MAX`, `ADDRESS_INVALID_MAX` and their `_SOFT`, `OFFENDER_MIN`; the classes' `CLASS_INVALID_MAX`, `CLASS_ACTOR_MAX`); src/discord/host.ts `#lookupRoom`. A bot held: `limit_hit` `discord_refusals` (a route: `discord_route_refusals`; one person's events: `discord_member_refusals`), and its requests fail at once with "Discord … not sent" until those age out. At a node's or the address's ceiling: every request but an interaction's responses and `GET /gateway/bot` fails at once until the count falls; the `discord_invalid_requests` finding turns critical. No way past: Discord restricts an address at 10,000 a 10 minutes, and then every bot on it stops | 2026-11-12. Why: a bot's handler could send a 403 per id it was given, without end (300 in one event in a test), and nothing stopped a node at Discord's limit. The week before: the busiest AZ's 10 minutes 543, the busiest node's about 330. Hits: new; review by 2026-12-12. 2026-11-18: the memory and the route's 100, as a member could repeat a command whose write Discord refuses and carry the bot to its 1,000 (then every request of it held) in about 8 minutes. 2026-11-22: people's reads and Activity code exchanges joined the classes, each with caps of its own: in the two weeks before, people's reads had at most 19 refused on a process in 10 minutes (Discord's per-person 429s on their server lists), Activity exchanges none, the other classes none on `POST /oauth2/token`; the others went from 50 to 30 (about six refused in all in those two weeks), as the busiest process's 10 minutes had grown to 526 (one bot's refused channel creations). From the middle of `user-tokens`, people with 5 refused of their own are held first: any account can get its own reads refused on purpose (Discord's per-person 429s, 19,600 of people's 20,800 refused reads, by spending its limit with its token elsewhere), and 30 a person alone would let four accounts fill the class |
| Page viewers | 300 requests a minute, 60 at once, per viewer and bot (page reads, calls and the member search; each person a call asks Discord about counts one); 25 people a call; 25 thread checks a call (ids a call's thread fields name that the server's channel list lacks; each the check's memory can't answer is paid for before any is read); a page's member lookups and its calls' own Discord actions together use at most half of the bot's Discord actions window on each node (lookups count on the web node serving the page, calls on the bot's owner; each viewer at most a third of that, 33 per 10 s), and its calls at most half of each of the bot's other caps (creates, moderation and roles, deletes, DMs, people added), never waiting for room | src/api/page-routes.ts `PageGuard`, `PAGE_PICKED_PEOPLE`; src/api/bots.ts `PICKER_THREAD_CHECKS`; src/app/dispatcher.ts `PAGE_LOOKUP_SHARE`, `pageShare`. `limit_hit` `page_viewer_calls`, `page_picked_people`, `page_thread_checks`, `page_lookups`, `page_actions` (pages' share, at 100), `page_viewer_slice` (one viewer's slice of it, at 33). 429 `page_rate_limited` with `retryAfterMs`; "Pick at most 25 people."; a lookup past half the window shows the id, or asks to try again shortly; a call that fails for its share is 429 `page_calls_queued` with no event row: a fetch asks once more by itself when the share has room (Retry-After 1 to 10 s) and, if that fails too, says "Too many updates. Try again in N s."; a method is never tried again by itself and says "The bot is busy. Try again in a moment." No way past: each is a Discord call on the bot's token, and the bot's own actions come first | 2026-11-11. Why: a stranger who adds a public bot can make page lookups on its token. Calls' actions since 2026-11-18: a member looping a page read could fill the window and slow the bot's own posts in every server. Hits: new. Set ahead of real use; review by 2026-12-11 |
| @everyone pings | 3 messages a channel an hour; past it they go without the ping | src/discord/manage.ts. `limit_hit` `everyone_pings` | 2026-10-30. Why: spam on the shared app. Hits: 3 in 7 days |
| Bots on Camel's app | Bot-started DMs require use in the last 7 days or the server-owner exception. Except to the bot's owner, 20 DMs per hour and 100 per day, no server invites, and 200 per hour across bots. Kicks and bans together allow 10 per hour and 30 per day. | 2026-11-17. One bot sent 295 invite DMs before Discord quarantined the shared app. `camel_app_*` limit hits go to the owner's builder. Moving to an own app lifts these limits. |
| Discord refuses an app's DMs | 20026 or 340002 stops that app's DM sends for one hour across nodes. | 2026-11-17. The builder and notices kept retrying while quarantined. The watcher emails the team for each stop and shared ceiling crossing. |
| Moderation breaker | Per kind, in 10 minutes; a trip stops that bot's destructive actions for 30 minutes; its owner can raise a kind | [moderation-breaker.md](moderation-breaker.md). `limit_hit` `moderation_breaker` (`value`: kind); `moderation_breakers.trips`; a finding's `hits` | 2026-10-30. Why: stops a nuke. Hits: 22 trips and 42 owner notices in 7 days |
| Bots hearing bots | Depth 3; 20 messages a channel, 6 a pair a minute; 5 minutes' pause | src/discord/hear-bots.ts. `bot_chat_breaker` and `limit_hit` `bot_chat_<scope>`, by bot | 2026-10-30. Why: bots looping each other. Hits: 1,743 trips in 7 days |
| Agent turns and agents | 16 turns at once a bot (previews 2); 1,000 agents a bot (previews 50); 8 agents in a manifest, 16,000 characters a send | src/app/agents.ts `TURN_LIMITS`, src/runtime/bundle.ts `AGENT_LIMITS`. `limit_hit` `agent_turns`, `preview_turns`, `agents`, `preview_agents` | 2026-10-30. Why: camelRun's busy agents, a bot's share of them. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| Own apps | 25 a person, not counting those deleted on Discord | src/discord/apps.ts. `limit_hit` `apps` | 2026-10-30. Why: a gateway and shard cost per app. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| Secrets | 25 a bot; a name 40 characters, a value 2,000 | src/app/bot-secrets.ts. `limit_hit` `secrets` | 2026-10-30. Why: each is a KMS seal. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| Schedules and alarms | 100 schedules, 2,000 alarms pending a bot; every minute at most; 4 KiB of data | src/app/schedules.ts. `limit_hit` `schedules`, `alarms` | 2026-10-30. Why: the scheduler's rows and wakeups. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| Test-channel files | 1 GB and 5,000 files kept a person (all their bots' files, a week each), 100 new files a minute a person per node; links signed for an hour (a download by the link alone) | src/app/preview-files.ts `PREVIEW_FILE_LIMITS`. `limit_hit` `preview_files_kept_bytes`, `preview_files_kept_files`, `preview_files_per_minute`; 429 `files_full` (files go after a week, a reset of a bot's test data clears its own now) or `rate_limited` with `Retry-After`. A bot's file past either shows in the test channel by its name only | 2026-11-12. Why: the files were public links on our domain for a week, with no cap: a free file host. Measured that day: 4,140 files, 1.3 GB, 277 people; the most one kept was 252 MB in 450 files, the most in a minute 58 files. Hits: none yet |
| Help and issue reports | 60 help requests, 60 reports a person an hour | src/api/help.ts, src/api/issue-reports.ts. `limit_hit` `help_requests`, `issue_reports` | 2026-10-30. Why: each is an email to the team. Hits: not logged before today. Set ahead of real use; review by 2026-11-29 |
| Twitch | 100 channels a bot, 300 a person (other people's servers and DMs share 50 per bot, 150 per owner), 60 reads a minute a bot | src/app/twitch.ts. `limit_hit` `twitch_channels`, `twitch_channels_owner`, `twitch_channels_others_bot`, `twitch_channels_others`, `rate:Twitch reads...`, `twitch_budget` | 2026-10-30. Why: Twitch's budget for our app. Hits: not logged before today. Set ahead of real use; review by 2026-11-29. Why: 2026-11-24, other people's servers and DMs could fill a public bot's or its owner's whole limit |
| Voice calls | camelRun's sessions at once across all bots, 429 `VOICE_SESSION_LIMIT` | src/app/voice.ts. `limit_hit` `voice_sessions`; `voice_session_refused` ops events | 2026-10-30. Why: realtime providers' sessions. Hits: 696 in 7 days. Past it: wait, and raise it in camelRun |
| Inbox events | 14 minutes or 20 tries, then given up; 20 a bot a batch | src/app/inbox.ts `INBOX_LIMITS`. `event_given_up` with `bots`; `limit_hit` `inbox_expired` | 2026-10-30. Why: a stale event is worse than none, and one bot mustn't hold the rest. Hits: 21,953 given up in 7 days |
| Sizes people can't reach by use | Discord's or the protocol's: files 10 and 20 MiB, content 2,000, command options, modals, about-me text; bundles 200 files and 2.5 MiB; `ctx.ai` audio 25 MB and 30 min; voice options; personas need 2 camel bots in a server; pictures, drawings 4 a turn; `MAX_WORKERS` 9 | Their `*_LIMITS` in src/discord/, src/runtime/, src/api/, src/app/voice-options.ts | 2026-10-30. Why: each answers with what to change at release or at the call. Hits: not counted; as failed events or release errors |
| Our own agents and ops | Triage's, self-healing's (`HEAL_LIMITS`, $20 a day), the profiler's, owner notices', sign-in and ops events' per minute | src/ops/ | 2026-10-30. Why: bound what we run for ourselves; no person is refused. Hits: not counted |

Rows reviewed 2026-10-30 unless a row says otherwise. Hits come from logs and ops events; "not logged before today"
means nobody could have known. **`limit_hit`** (`src/ops/limit-hits.ts`) is one line per limit, bot (or owner) and
minute with `limit`, `bot`, `owner`, `value`; a node's minute of counts is a `limit_hits` ops event, and the digest's
"Limits yesterday" line reads them with the budgets and events out of time. `ai_spend_limit` still marks a run cut
mid-way; bots' refused calls are `limit_hit` `ai_budget`.

**New limits.** Default to no limit. Each one that ships needs an observed problem or a real platform risk, its
log line (`limitHit`), words saying what to do next, and a named way past it or a sentence saying why there is none.
A row here says when it was reviewed, why it exists and its hits; a value chosen ahead of real use gets a review date
30 days out, when it is raised or dropped if nothing showed it was needed.

### End-user credits

On for everyone since 2026-10-16 18:30 UTC (team first at 17:44; the `END_USER_CREDITS` switch and its staged
`END_USER_CREDITS_OWNERS` were removed once it held for a week). camelRun's end-user credits keep the daily budgets
above, and camel-bots keeps none of its own (src/app/credits.ts): each person is an end user, each bot's AI spends
from their bucket `bot:<id>` (45 credits a day, or their own from `scripts/ops.ts budget`), and camel-builder (its
turns, workers, drawings, pictures described, previews' AI) from `builder` (60 credits, or 100 on the first two UTC days). `ctx.decide` first uses
`decide:<id>` (`DECIDE_DAILY_USD`, $0.25 by default), then falls back to `bot:<id>` on a credit refusal. Its own
allowance has no owner override and never spends paid balance. camelRun holds credit
before every model call, refuses a call past the day (402 `END_USER_CREDIT`) and cuts a run at the line (code
`end_user_credit`); people see the same words as before. Every bucket not named has $0, so work sent without the right
bucket is refused, not free; each agent's bucket is set as it is made (scripts/credits-backfill-buckets.ts set it on
the older ones, 2026-10-16). Each node sets the allowances as it starts, in the background while camelRun refuses
(the watcher's `end_user_credits` alarm is open meanwhile).

- **Every node on the tenant sets its settings**: they are the tenant's, so a dev node on production's tenant with
  other code-defined free amounts or `DECIDE_DAILY_USD` would change everyone's allowances as it starts. Dev nodes use their own
  tenant.
- **Roll back**: [staged-rollouts.md](staged-rollouts.md), "Rolling back credits": fix camelRun, or turn its metering
  off (which then bounds nothing but each agent turn's own limit and the tenant's monthly cap).
- `scripts/ops.ts budget <user>` shows camelRun's count, the person's balance and ledger; setting their own budget
  sets their `bot:*` allowance in camelRun first.
- The dashboard's spend keeps its sources: bots' and previews' costs are still recorded as they end (`bot_ai_spend`,
  `builder_preview_spend`: records only; they refuse nothing), and camel-builder's day is read from camelRun's
  `builder` bucket (less previews' row).

### Paid credits (`CREDIT_SKUS`)

People buy AI credit in Discord (Premium Apps: three packs and the camelBot Plus plan; the design and its numbers are
[docs/paid-credits.md](../paid-credits.md)). **Off until `CREDIT_SKUS` is set**; unset, nothing offers, grants or
charges credits, and camelRun's settings are sent as before.

- **The free amounts**: camel-builder gets 60 credits (100 on the first two UTC days), each bot 45. Creators get
  5 times the free AI. These code constants (`src/shared/free-tier.ts`) are sent to camelRun on deploy.
- **Credits**: 1 credit is 1 US cent of what we charge, 10,000 of camelRun's balance units (micro-USD). With
  `CREDIT_SKUS` set, each node also sends camelRun paid credits' settings as it starts (src/app/credits.ts): spend
  past a free amount is charged at cost +75% (`markupBps` 7500). No daily limit since 2026-10-30: only the balance
  bounds it (`dailyLimit`: `null`, sent to clear the old 500). Only `builder` and `bot:*` may spend paid credit
  (`bucketLimits`: each $1,000,000, camelRun's highest, in effect none; `*` 0). Unset again, a node leaves those as they
  are: the rollback of a launch is the free amounts back, and the SKUs unpublished.
- **`CREDIT_SKUS`**: `pack500:<sku id>,pack1000:<sku id>,pack2500:<sku id>,plan:<sku id>`; production's is
  `pack500:1565112043063746720,pack1000:1565112331611021502,pack2500:1565112515149570258,plan:1565112639636373534`
  (the camelBot app 1556800379226951682). A malformed value stops the node. The node holding the purchases lease
  checks Discord lists each id with its type (3 for a pack, 5 for the plan): a wrong one's purchases wait, and it says
  so (`credit_skus_wrong` in the logs and ops events, `skus_wrong_at` in the `purchases` tool).
- **How a purchase becomes credit** (src/app/purchases.ts): Discord sends entitlement and subscription events on
  shard 0, on a gateway task; it writes each to `credit_events` and goes on. The node holding the `ops:purchases`
  lease (any node) grants it in seconds: a pack's credits then its consume, a plan month's 1,250 credits after taking
  away what was left of the last month, what was granted back on a refund. Every 5 minutes it reconciles with
  Discord's lists, so a missed event is made up. Every camelRun entry has a key (`discord:<entitlement>`,
  `discord-plan:<subscription>:<period start>`, `discord-plan-expire:…`, `discord-refund:<entitlement>`,
  `discord-refund-debt:<entitlement>`), so nothing is granted twice. A refund of credits already spent leaves the
  balance below zero (owed), and the person's next purchase repays it. Application Test Mode purchases are granted,
  and recorded as tests.
- **Seeing purchases**: the ops tool `purchases` (the ops MCP connector, or `GET /api/ops/purchases` with the team's
  session; not with an `OPS_READ_TOKEN`): by UTC day, packs sold by product, plan starts and renewals, credits
  granted, expired and spent, refunds and what they took back, gross at list price; Test Mode purchases (`tests`)
  and the team's own (`team`: Discord gives the app's team its products at $0, so theirs are real purchases, never
  sales) apart; and now, live plans, events waiting or failing, packs not consumed. One person: `scripts/ops.ts budget <user>` shows their
  balance and ledger (each entry's key names its purchase). The records are `credit_purchases`,
  `credit_plan_months`, `credit_subscriptions`, `credit_events` and `credit_spends` (migrations/134_paid_credits.sql).
  The /ops **Money** tab (the ops tool `money`, src/ops/money.ts) has the money side: sales by product and what we
  keep after Discord's cut, buyers, camelBot Plus, refunds, paid AI against its cost, the AI bill, credits held and
  bots without the line; balances and paid spend are copied from camelRun by the watcher
  ([observability.md](observability.md#money-kept-by-day)).
- **Logs**: `purchase_granted`, `plan_month_granted`, `plan_month_expired`, `plan_ended`, `purchase_refunded` (an
  error line when the balance had less than was granted: the rest is owed), `purchase_event_failed`,
  `purchase_event_abandoned` (an event that failed 30 times, given up; an ops event too: the reconciler still grants
  what Discord lists), `purchase_consume_failed`, `credit_spent`, `credit_skus_wrong`, `buy_buttons_refused` (Discord
  refused a message's buy buttons: it went again with the store's link), and `purchases_reconciled` (a metric) each
  round of the reconciler.

### Voice calls (`VOICE`)

On in production (`VOICE=on`; off when unset, as self-hosted nodes are, where ctx.voice says voice calls are
turned off). With `VOICE=on`, a bot whose manifest has `listen` joins voice channels (`ctx.voice.join`), muted, in a
session that only transcribes (`brain: "listen"`; camelRun before its listen brain: its default session without
`speak`). With `speak` too it talks there through camelRun's realtime brain (src/app/voice.ts): its call starts with
`brain: "realtime"` (`AGENT_VOICE_REALTIME` on camelRun; OpenAI first since Gemini Live failed at setup on
2026-10-19), its persona the bot's name, description, first agent's
instructions and the join's style, its `ask_agent` that agent (key `voice-<server>`). Bot code speaks into its call
through camelRun since 2026-10-29: `ctx.voice.say` (POST …/say: text to speech in the call's voice, on the bot's
bucket), `ctx.voice.prompt` (POST …/prompt: the model speaks up) and, with the manifest's `playAudio`,
`ctx.voice.play`/`audio` (POST/GET/PATCH …/audio: MP3, Ogg Opus, WAV by URL or upload; not billed); logs
`voice_say`, `voice_prompt`, `voice_play`, `voice_played`. camelRun holds the call (voice WebSocket, audio,
DAVE, the model); camel-bots sends the join on the gateway node (OP 4), forwards Discord's voice credentials and the
speakers' names to camelRun, posts the notice in the voice channel's chat, and turns camelRun's `voice.utterance`
webhooks into `speech` events (transcripts) for bots with a speech handler. What a call costs (the model's tokens,
transcription) is the bot's day (its `bot:<id>` bucket; recorded for the dashboard in `bot_ai_spend`: each
`voice.utterance`'s and `voice.speech.ended`'s cost as it comes, once per event, and the rest of the call's total at
`voice.session.ended`, once per call, in `voice_session_spend`). Calls in progress are `voice_calls` rows; logs say
`voice_joined`, `voice_left`, `voice_ended` (with camelRun's reason), `voice_session_refused` (with camelRun's status
and code: `REALTIME_UNAVAILABLE` is a provider key problem), `voice_join_unanswered`, `voice_heard`, `voice_spoke`,
`voice_realtime_agent_failed`. camelRun's own logs time the model (`voice_turn_latency` `Path=realtime`) and its
ask_agent (`voice_realtime_ask_agent`). `scripts/ops.ts voice` lists the released bots that listen and the removed
APIs their code still calls.

To turn it on, in order:

1. camelRun runs with `AGENT_VOICE=true` and `AGENT_VOICE_REALTIME` naming a provider (and has its key, and an
   OpenAI key to transcribe with).
2. A webhook endpoint on the camel-bots tenant for the voice events, made once with the tenant's API key:
   `POST /v1/webhooks {"url": "https://bots.camelai.com/webhooks/camelrun", "events": ["voice.utterance",
   "voice.session.started", "voice.session.ended", "voice.speech.started", "voice.speech.ended", "voice.audio.ended"],
   "description": "camel-bots voice"}` (`voice.audio.ended` puts a track that couldn't be played in the bot's logs;
   an endpoint made before it takes it with `PATCH /v1/webhooks/:id {"events": [...]}`). Its answer's `secret`
   (whsec_…, shown once) goes in `infra/secrets.sh set CAMELRUN_WEBHOOK_SECRET`.
3. `infra/apply.sh inject_camelrun_webhook_secret=true` with `VOICE = "on"` in `app_env`, then roll both services.
   A node with `VOICE=on` and no secret doesn't start.

Before own apps' bots use it in production, run [voice-byo-test-plan.md](voice-byo-test-plan.md) by hand: their
path is typechecked but not covered by the automatic tests.

Roll back: `VOICE = "off"` (or remove it), apply, roll. Live calls end on their own (camelRun's idle and empty
limits); `delete from voice_calls` clears what is left. Rotating the secret: `POST /v1/webhooks/:id/secret`, set the
new one, roll (the old one signs for 24 hours).

## The About me line test

Approved by the founder on 2026-10-20 ([src/discord/bio-test.ts](../../src/discord/bio-test.ts)). In 1 in 5 of Camel's
app's servers where a bot has a look, every camel bot's About me ends with "Made with camelAI. Try /camel create"
instead of "Made with camelAI · bots.camelai.com". The address can't be clicked; `/camel create` can be run by anyone in
the server, answers privately, and opens camel-builder in their DMs. The servers are picked by a salted hash of the
server's id (salt `bio-camel-create-1`), the same on every node. Every other server keeps the usual line word for word.
So do servers where no bot has a look (they show camelBot's own About me, one for all servers) and own apps.

- **Rollout.** On unless `BIO_TEST` is `off` (or `false`, `0`; any case, spaces trimmed; `on`, `true`, `1`, empty or
  unset is on, and anything else stops the node). The first node start with it on records the start (`bio_tests`) and
  queues the test servers through the usual re-send (`ServerProfiles.backfill`): due 5 minutes after the start, a few
  servers a tick per node, within Discord's rate limits, with a second look 10 minutes on. `server_profiles_backfill` in
  the logs says how many. A restart queues nothing more: each server is compared with its own line.
- **What's counted.** An account /camel create makes gets `signup_ref` `camel-create` ("/camel create" in the ops
  dashboard's came-from; before, these showed as direct). Each run is kept in `camel_create_runs`, with its server
  (cleared after 90 days), whether Camel's app was in it, and what that server's About me showed then. Web sign-ups who
  share a server count from part 2's `signup_servers` (migrations/112), from its first row on.
- **Reading it.** The ops `bio_test` tool ([observability.md](observability.md)): per week since the start and per arm,
  the servers and members, /camel create's runs and accounts, web sign-ups, how many new builders had a bot live in a
  server within 7 days, and that per 100 servers. `summary.showing_test_line` should reach the camel-create arm's
  servers within half an hour of the deploy. A scheduled check-in reads it a week after launch.
  - A week is `comparable` only when web sign-ups' servers were kept from its start on. Before that, new builders are
    /camel create's accounts alone, which the test's line drives, so the figure would favour the test:
    `live_per_100_servers` is null then.
  - A week's live count is final 14 days after the week starts, once its last sign-ups have had their 7 days
    (`waiting_7d` is 0).
  - Runs in DMs, and in servers Camel's app isn't in (from someone's own apps, where no About me of ours shows), are in
    no arm: `summary.dm_runs` and `user_app_runs`.
- **The stop rule.** After 7 days, if camel-create's `live_per_100_servers` is behind control's in a comparable week,
  turn it off.
- **Turning it off.** `BIO_TEST = "off"` in `var.app_env` (infra/terraform/variables.tf), then apply and roll as in
  [Model settings](#model-settings) ("To change one", steps 2 to 4). Without an operator, a one-line PR that passes
  `bioTest: false` to createNode in src/app/main.ts does the same when it merges. Each node's start then queues the
  test servers back to the usual line (the same re-send), and the first records the stop (`bio_test`'s `state` says
  `off`). Check that `showing_test_line` falls to 0. A revert of the test's PR also sends the usual line back (the code
  before it re-sends any server not ending with the usual line), but loses the `camel-create` ref and the runs.
- **A stop is for good.** Once a node has started with it off, a node with it on goes by the stop (it logs
  `bio_test_stopped`) and shows the usual line, so an old task restarting during the rollout can't bring the test back.
  Testing again takes a new salt in `BIO_TEST.salt` (src/discord/bio-test.ts): a new split, a new row in `bio_tests`,
  and weeks counted from its own start.

## Protecting servers and owners

- **Paused DMs.** `scripts/ops.ts dms` shows each active stop, who set it, why, what was being sent and when a timed stop ends.
  `scripts/ops.ts dms pause <app> <reason...>` pauses until resumed. After investigating, use
  `scripts/ops.ts dms resume <app> [note...]`. Use `camel` or an own app's id. The CLI records its author (`--as` to set it).
  The ops connector has `dms`, `dm_pause` and `dm_resume`. Its writes record the signed-in operator.
- **Bans** (bans.md): the team bans an account or a bot (`scripts/ops.ts ban user|bot <id>`, or the ops MCP's `ban`).
  A banned bot is paused, its public link is off and blocked, and it leaves every server. A banned account loses its
  sessions and MCP connections, can't sign in or build, and every bot it owns is banned. Paid credits are not touched.
- **Moderation breaker** (moderation-breaker.md): over 20 members banned or kicked, 5 channels deleted or 500 messages
  deleted by one bot in 10 minutes, and its destructive actions are refused for 30 minutes. The owner is told once.
  The limits are the `MODERATION_BREAKER_*` variables.
- **Mass moderation** (observability.md, `mass_moderation`): a warning after 50 actions on members, or 50 DMs, in 10
  minutes.
- **Owner notices** (owner-notices.md): a DM and an email to an owner whose own app's bot has been down 10 minutes,
  or whose bot's sends Discord refused for Missing Permissions 3 times in an hour (the first 10 minutes ago).
  On by default (`OWNER_NOTICES=off` stops them; `OWNER_TIPS=off` stops only the first-real-users tips). The win-back
  to people who connected the ChatGPT app and left is off unless `MCP_WIN_BACK=on`. `scripts/ops.ts notices` shows who
  would be told now.

## Reading the logs

Every node logs one JSON object per line to CloudWatch, log group `/ecs/camel-bots` (streams `nodes/…` and
`gateway/…`, kept 30 days). Each line has a `type`. Counters are `{"type":"metric","name":…}`.

**Count events like this:**

```sh
since=$(( ($(date +%s) - 86400) * 1000 ))     # the last 24 hours, in ms
aws logs filter-log-events --region us-west-2 --log-group-name /ecs/camel-bots --start-time $since \
  --filter-pattern '{ $.type = "ai_run_failed" }' --query 'events[].timestamp' --output text | wc -w
```

Not with `--query 'length(events)'`. The CLI pages through the results and applies the query to each page, and a page
of a filtered search is often empty. You get one number per page, often `0`, and not the total. Printing every
timestamp and counting words counts them all. To see the lines, use `--query 'events[].message' --output text`.

For counts by hour or by a field, CloudWatch Logs Insights parses the JSON itself:

```sh
aws logs start-query --region us-west-2 --log-group-name /ecs/camel-bots \
  --start-time $(( $(date +%s) - 86400 )) --end-time $(date +%s) \
  --query-string 'filter type = "ai_model_fallback" | stats count() by bin(1h)'
aws logs get-query-results --region us-west-2 --query-id <id>     # once its status is Complete
```

| `type` | Means |
|---|---|
| `ai_run_failed` | a bot's `ctx.ai` call failed (`bot`, `code`, `error`) |
| `ai_model_fallback` | `ctx.ai` retried on `BOT_MODEL_FALLBACK` after the bots' model failed (`bot`, why, `spent`) |
| `ai_spend_limit` | a bot's `ctx.ai` run was cut at its daily AI budget (`limit: end_user`, camelRun's end-user credit) or the service's (`service`) |
| `limit_hit` | someone hit a limit (`limit`, `bot`, `owner`, `value`): at most one line per limit, bot (or owner) and minute. "Budgets and limits" above lists the names |
| `bot_chat_breaker` | bots hearing bots paused: `scope` (`channel`, `pair`, `depth`), `channel`, `author`, `bots`. Per bot: `limit_hit` with `limit` `bot_chat_<scope>` |
| `signin_failed`, `signin_completed`, `signin_held` | a sign-in with Discord failed (`code`, `stage`, Discord's `status` and error, `ref`, `to`), worked (`isNew`, `sameBrowser`, `confirmed`), or came back to another browser and waits for the person to finish it there |
| `builder_definition_applied`, `builder_definition_failed` | camel-builder's definition saved by a node (once per process) and applied to live builders (`revision`, `agents`, `failed`) |
| `agent_definition_applied`, `agent_model_followed` | a bot's agents updated at a release, or moved to a new `BOT_MODEL` at their next send |
| `metric` with `name` `moderation_breaker_tripped` | a bot's breaker tripped (`bot`, `kind`, `count`, `max`, `until`); filter `{ $.type = "metric" && $.name = "moderation_breaker_tripped" }` |
| `owner_notice_sent`, `owner_notice_failed` | an owner notice (`kind`, `channel`; a moderation breaker's also `breaker`: what tripped it, `members` say) |
| `event_given_up`, `event_retry` | an inbox event dropped after its attempts (`key`, `reason`, `bots`: whose events), or retried (`key`, `reason`) |
| `gateway_stalled`, `gateway_closed`, `gateway_fatal`, `gateway_resumed` | the shared gateway's trouble, by `shard` |
| `api_error` | an API request that answered 5xx, with its path |
| `interaction_late` | an interaction that reached a node 2 s or more after Discord made it (`ageMs`, from its id), or whose ack took 1 s or more (`ackMs`); past 3 s Discord has dropped it ("The application did not respond") |
| `interaction_form` | a form (modal) a node answered an interaction with: a command's `modal`, or one a button opens (`form`: its custom id, `m:<bot>:<command>` or `f:<bot>:…`; `ageMs`, `ackMs` as `interaction_late`). A form runs no bot, so this is its only trace: a "form didn't open" with no line means the interaction never reached us; with one, Discord refused or the client couldn't show the form |
| `app_commands_restored`, `app_commands_reshaped` | an own app's 5-minute check found its global commands unlike its bot's released ones and overwrote them: `missing`, `extra`, `changed` name the commands (a release's new ones missing; `extra` ones not the bot's: often the owner's own code registering its old commands with the same token). `reshaped`: Discord kept them in another shape than sent (`sent`, `kept`: the first command that differs). The same app restored at every check is a loop: each overwrite makes Discord's apps call its commands outdated |
| `interaction_unknown_webhook` | a reply, edit or `finalize` through an interaction's webhook that Discord still didn't know after DiscordRest's tries (404, 10015): `ageMs` is the interaction's age when the call started, `attempts` when each try was answered (ms after the call was made). A few hundred ms old: Discord never took the ack (look for the same `interaction` in `interaction_late`); past 15 min: an expired token |
| `draining`, `drained` | a node's drain at a deploy |
| `triage_on`, `triage_off`, `triage_write`, `triage_breaker`, `triage_alarm_poll_failed`, `triage_spend_reset` | the triage agent (triage-agent.md, "Reading its record") |
| `ops_read_token` | a use of the read-only ops token (its id, route, status) |
| `mcp_session` | the ChatGPT app (or another MCP client) opened a conversation: `method` `initialize` (with the client's own `clientName`, `clientVersion` and `protocol`) or `tools/list`; `owner`, `client` (the OAuth client's registered name, `ChatGPT` say). A connected account with none never opened the app |
| `mcp_call` | one MCP tools/call: `tool`, `owner`, `client`, `ms`, `outcome` (`ok`; `refused`, answered with what it couldn't do, with its `code`: add_to_channel's private channel, or `credits` for a camel-builder turn its end user's credit stopped, with `status` `refused`, `partial` if it wrote something first, though the client reads `done`; `tool_error` with its `code`: `rate`, `credits`, `token_in_message`, `no_bot`, `no_request`, `not_your_server`, `busy`, `unreachable`, `service_limit`, `invalid_args`, `no_tool`, or an API error's code such as `draft_invalid`; `failed`, ours, with `mcp_tool_failed` beside it). A camel-builder turn's `status` and `request`, `reason` for a failed one (camelRun's code, or `compaction`, `runtime`, `provider_refusal`, `unknown`: never the error's words), `stopped` `turn_limit` for one out of time, and get_builder_reply's `poll` (its number for that request) |
| `mcp_card_event` | the ChatGPT app's bot card noted what the person did (record_card_event, a tool only the card calls): `event` `rendered` (once a card), `picker_shown`, `server_picked`, `discord_pressed` (Add to Discord or Another server), `open_in_discord`; `owner`, `bot`, `client` |
| `mcp_unauthenticated` | /mcp calls without a valid token on one node in one `hour`, by `client` (from the User-Agent: `openai-mcp`, `openai-mcp-codex`, `codex-cli`, `other`, `none`) and `token` (`missing` or `invalid`): `count`. Logged when the hour turns, at that node's next request |
| `discord_invalid_requests` | This node's answers from Discord in the last minute, every minute (src/discord/invalid-requests.ts): `node`, `az`, `responses`, `invalid` (`unauthorized` + `forbidden` + `limited`, Discord's 401, 403 and counted 429), `sharedLimited` (429s with scope `shared`, which don't count) and `routes` (the invalid ones by route). Discord restricts an address at 10,000 invalid per 10 minutes; each AZ is one NAT address. `held` and `botHeld`: requests the guard didn't send, at the address's ceiling or a bot's ("Budgets and limits"). With any of these, also an ops event, which the watcher's `discord_invalid_requests` adds up, and which each node reads back for its AZ's other nodes |
| `mcp_oauth` | MCP clients connecting (src/api/oauth-counts.ts): the OAuth server's steps on one node in one `hour` (its start), a line for each `step`, `client` and `outcome`: `count`. Steps: `mcp_401` (as `mcp_unauthenticated`: `missing`, `invalid`), `metadata` (`resource`, `server`), `register` (`ok` or the OAuth error code), `authorize` (`sign_in`, `consent`, `not_team`, `error_shown:<code>`, `error_redirected:<code>`), `consent` (`allowed`, `denied`, `signed_out`, `not_team`, `token_in_idea`, `forbidden`, `changed_form`, or an error as `authorize`'s), `token` (`code_ok`, `refresh_ok`, `<grant>:<code>` with grant `code`, `refresh` or `other`). Any step's `failed` (a token's `<grant>:failed`) is our own error, a 500. `client`: `chatgpt`, `codex` or `mcp` from the name the client registered, else from its User-Agent (`chatgpt`, `codex`, `unknown`). Not the team's ops connector where the request says which resource it is for (registration, the server's metadata, another site's consent form and a token request refused before its grant is read don't). `metadata` is answered with a 5-minute cache, so it counts fewer than the clients reading it. Logged when the hour turns (the node's minute tick; a draining node logs its hour so far), and written as one `mcp_oauth` ops event, which the ops connector's `after_signin` shows by day (`connects`) |
| `mcp_bot_created` | create_bot made a bot: `owner`, `bot`, `descriptionChars` (the description's length, never its text), `named` (a name was given) |
| `mcp_turn_delivered`, `mcp_turn_abandoned` | a camel-builder turn started from the MCP server reached the client's end (`status` done, failed, needs_you or refused, with the same `outcome`, `code`, `partial`, `reason` and `stopped` as `mcp_call`; `polls`, `waitMs` from its start, the `asks` kinds, `files`), or nobody fetched it within 15 minutes (`polls`; `finished`: whether camelRun had ended it). From `mcp_turns` |
| `install_link_made`, `install_link`, `install_completed`, `install_failed` | Add to Discord: a link made (`bot`, `owner`, `via`: `web`, `mcp`, `chat` (camel-builder's request_install) or `link` (/bots/:id/add); `guild` when one was picked); its steps (`stage`: `pick_channel` with `where`, `web` the bot's page or `page` the callback's own channel picker); the bot in a channel (`where`: `callback`, `page` or `add_to_channel`); or a failure (`stage`, `code`). Each with `owner` and `via` (null on links made before 2026-10-21); the callback's lines with `linkAgeMs`, how long ago the link was made (it lasts 30 minutes) |

`mcp_oauth` by UTC day (of the hour counted), client, step and outcome, across nodes:

```sh
aws logs start-query --region us-west-2 --log-group-name /ecs/camel-bots \
  --start-time $(( $(date +%s) - 7 * 86400 )) --end-time $(date +%s) \
  --query-string 'filter type = "mcp_oauth" | fields substr(hour, 0, 10) as day
    | stats sum(`count`) as n by day, client, step, outcome | sort day desc'
```

The watcher's findings, `scripts/ops.ts errors` and the `ops_events` table already count most of these. Go to the
logs for detail they don't keep, or for anything older than their windows.


### Bot managers

Builders can open, edit, check, preview, save and apply templates directly on any bot they may work on,
including shared bots and while manager briefs are queued or running. Managers remain available for background
work. Both may change the same draft; the latest save wins. This is intentional: direct editing does not wait
for a handoff or stop the manager. The agent instructions say to reread current files before editing.

Startup/setup/open reconcile existing read-only builder mounts to writable using current access. Revoked
collaborators lose their mounts and briefs; unsharing preserves the owner's queue, draft and manager history.
No existing brief or conversation is discarded to restore the direct tools.

A run beyond its 900-second runtime limit plus a minute to settle is cancelled by request id. An uncertain abort
keeps the brief claimed; only a completed request releases it and advances the queue. The timeout is reported as
incomplete work with its cost, not a finished build. Clearly empty placeholder results also fail; informational
no-change results and questions remain valid. Sweeps traverse all open briefs in batches rather than repeatedly
checking only the oldest 200. These changes do not change the configured model.

The chat's Stop now targets the requester's brief, not the shared manager agent. Pending briefs end without being
sent; a stop while a prompt is in flight is recorded and applied after it lands. A running stop retains its writer
until the runtime confirms completion. Other people's queued work is preserved.

Answers carry a brief id so queued or out-of-order results cannot settle the wrong chat row. Old answers without an
id settle the oldest matching row. The requester's authenticated lifecycle read requires no AI turn or credit, so a
failed or undelivered notification cannot leave their row displaying working forever. It returns only their task's
status and result, never prompts, conversation history, another requester's brief, or a billing ledger.
