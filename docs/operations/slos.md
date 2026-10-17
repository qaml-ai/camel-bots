# SLOs, burn-rate alarms, paging and the capacity table

What tells us something is wrong before people do: five service level objectives with burn-rate alarms, the
watcher's platform faults as pages, a public health check, a smoke every 30 minutes, and one table of every known
limit. Written 2026-10-17, after a day when camelRun's definitions limit refused bots' turns for 38 minutes before
anyone noticed, an end-user credits rollout's refusals on camelRun's side went unseen, and a database failover failed
slash commands for about 4 minutes with no page.

camelRun has the same shape for its own API and turns (qaml-ai/run, infra/terraform/slo.tf, limits.tf).

## The metrics

The nodes write them as CloudWatch Embedded Metric Format lines to their log group (src/ops/metrics.ts, namespace
`CamelBots`, on while `METRICS=emf`, which ecs.tf sets). CloudWatch Logs turns them into metrics: no API calls or IAM.
Dimensions are bounded (an event's kind, an outcome, a limit's name), never a bot or a person.

| Line (`type`) | Metrics | Dimensions |
|---|---|---|
| `bot_event`, one per event run (or not run) | `Events`, `FailedEvents` (reason `host`, or not run: ours), `SlowEvents` (a person's event whose handler started over 3 s after it), `EventDelayMs` (event to handler start), `EventHandledMs` (event to handled); `EventsBy` | none and `Source` (`person`, `system`); `EventsBy` by `Kind` and by `Outcome` (`ok`, `code`, `host`, `not_run`) |
| `interaction`, one per interaction answered | `Interactions`, `FailedInteractions` (a 5xx, or answered 3 s or more after it was made), `InteractionAckMs`, `InteractionAgeMs` (Discord's delay to us) | none |
| `interaction_unknown_webhook` | `UnknownWebhooks` (a reply Discord didn't know the interaction for) | none |
| `agent_turn_start`, one per `ctx.agent` send | `TurnStarts`, `FailedTurnStarts` (camelRun's limits, or an error); `TurnStartsBy` | `TurnStartsBy` by `Outcome` (`started`, `budget`, `platform_limit`, `refused`, `invalid`, `error`) |
| `agent_turn_end`, one per turn ended | `TurnEnds`, `FailedTurnEnds` (camelRun failed it, or its tenant cap stopped it); `TurnEndsBy` | `TurnEndsBy` by `Outcome` (`done`, `stopped`, `error_budget`, `error_stopped`, `error_service`, `error_failed`) |
| `ops_watcher_round`, one per watcher round | `WatcherRounds`, `CriticalFaults`, `WarnFaults` (platform faults that came due this round) | none |
| `smoke` | `Smokes`, `FailedSmokes` | `Trigger` (`deploy`, `periodic`) |
| `capacity`, one per limit per round | `CapacityUsedPct` | `Limit` |

The load balancer's own metrics (`AWS/ApplicationELB`) are the API's.

## The SLOs

Each is a share of good events over 30 days; the error budget is the rest. infra/terraform/slo.tf has each one's
numbers and the data they were set from.

| SLO | Bad | Of | Objective |
|---|---|---|---|
| API availability | 5xx from the nodes or the ALB | every request to bots.camelai.com | 99.9% |
| Interaction acks | `FailedInteractions` + `UnknownWebhooks` | `Interactions` | 99.5% |
| Bot events | `FailedEvents` (ours: host failures, an owner not reached) | `Events` | 99.5% |
| Event latency | `SlowEvents` (over 3 s to start, people's events) | `Events{Source=person}` | 99% |
| Agent turns | `FailedTurnStarts` + `FailedTurnEnds` | `TurnStarts` | 98% |

A bot's own failures (its code threw, its limits) and its own budget are not the platform's, and count as good. The
targets for events, latency and agent turns are a first guess: tighten them once a week of these metrics is in.

### Burn-rate alarms

A burn rate is the bad share now over the budget (1 - objective): 1 spends the 30-day budget in 30 days. Each SLO has
two composite alarms, from Google's SRE workbook:

- `camel-bots-slo-<slo>-critical`: burn over 14.4 in the last hour and in the last 5 minutes (2% of the budget in an
  hour). Pages.
- `camel-bots-slo-<slo>-warning`: burn over 6 in the last 6 hours and in the last 30 minutes (5% in 6 hours).

Both windows must burn, so a 5-minute spike alone never alarms, and the alarm ends within minutes of the problem (the
short window). A window with less traffic than its minimum counts as burning nothing. The windows' own alarms are
`slo-window-camel-bots-…`, with no actions, named so camel-triage (which reads `camel-bots-…`) skips them. The windows
are CloudWatch periods, aligned to the clock: "the last hour" is the hour so far.

On the ALB's data for the two days to 2026-10-17, the API's 1-hour burn reached 15.9 once (the database failover);
every other hour was under 2.

**When one fires**: open the `camel-bots-slo` dashboard (each SLO's good share and burn), then `scripts/ops.ts
errors --since 1h` and `findings`. The watcher usually has a finding that names the cause.

- API: the target groups' health, the last deploy, the database (`health`, RDS events).
- Interaction acks: Discord's delay (`InteractionAgeMs`) against ours (`InteractionAckMs`). Ours slow is the nodes or
  the database; Discord's is theirs (discordstatus.com).
- Bot events: `errors`: host failures name the runtime's or storage's error; `event_not_run` names the owner node it
  could not reach.
- Event latency: the inbox (`scripts/ops.ts inbox`), the gateway task's CPU (capacity table), a node draining.
- Agent turns: the dashboard's turns by outcome. `platform_limit` is a camelRun tenant limit (definitions, busy
  agents, the monthly cap): `scripts/ops.ts definitions`, camelRun's limit alarms. `error` and `error_failed`: the logs'
  `agent_send_failed` and `agent_turn_ended` with camelRun's words.

### Other alarms

| Alarm | Severity | Fires when |
|---|---|---|
| `camel-bots-watcher-heartbeat` | critical | no watcher round for 20 minutes (missing data counts): no node holds its lease, or none is up. Its own emails stop with it. |
| `camel-bots-critical-faults` | critical | the watcher opened a critical platform fault (one page per fault; no OK notice) |
| `camel-bots-warn-faults` | warning | the watcher opened a platform fault of severity warn |
| `camel-bots-credit-refusals-wide` | warning | over half of bots' agent turns refused for credit in two 15-minute windows, with 20+ turns each: camelRun's credit check, not owners' budgets |
| `camel-bots-healthz` (us-east-1) | critical | Route 53's check of https://bots.camelai.com/healthz failed for 3 minutes, from outside AWS and Cloudflare's view of us |
| `camel-bots-unhealthy-hosts` | critical | a node failed the ALB's health check for 3 minutes |
| `camel-bots-database-storage` | critical | under 5 GB free |
| `camel-bots-memory`, `-gateway-memory`, `-database-cpu`, `-database-cpu-credits`, `-database-memory`, `-database-swap` | warning | as before (alarms.tf) |

`camel-bots-alb-5xx` and `camel-bots-target-5xx-rate` were removed: the API SLO covers both, by share, not count.

## The smoke every 30 minutes

The post-deploy smoke (staged-rollouts.md) runs one real agent turn and one ctx.ai call of SMOKE_BOT on camelRun. The
watcher now runs it every 30 minutes too, on the node holding its lease (release `periodic-<time>`; one per window
across nodes). Two failures in a row open `smoke:periodic` (critical, emailed and paged); one success clears it. Each
run cost about $0.00004 of SMOKE_BOT's budget on 2026-10-17 and takes 1-3 seconds. `SMOKE_PERIODIC=off` turns it off.

It does not post in Discord: an interaction can only be sent by a person, so a full Discord round trip would need a
user account. The interaction SLO watches the real ones instead.

## Routing

Two SNS topics in us-west-2, and a twin of the critical one in us-east-1 for the Route 53 alarm (alerting.tf):

- `camel-bots-alerts` (warning): email to `alert_email`. Read in working hours.
- `camel-bots-alerts-critical` (critical): email to `alert_email`, and the pager once `alerts_pager_url` is set.

Optional Slack: `alerts_slack_team_id` and `alerts_slack_channel_id` post both topics to a channel through AWS Chatbot.

**Recommendation: PagerDuty's free plan for critical, Slack or email for warnings.** PagerDuty's Amazon CloudWatch
integration gives an HTTPS URL that SNS can notify directly and that confirms its own subscription: set it as
`alerts_pager_url` and nothing else is needed. Its app's push notifications and phone rules wake someone; an alarm's OK
resolves the incident (`camel-bots-critical-faults` sends none: resolve those by hand once the fault's resolved email
comes). Opsgenie is being retired by Atlassian, so it is not a long-term choice. A Discord or Slack
webhook alone doesn't page anyone at night, and SNS can't post to either without a relay (Slack goes through Chatbot
above).

To set up:

1. Confirm the two new email subscriptions (`camel-bots-alerts-critical`, both regions) from their first emails.
2. PagerDuty: create a service with the Amazon CloudWatch integration, copy its integration URL, then
   `infra/apply.sh alerts_pager_url=<url>`.
3. Optional Slack: authorize the workspace in the AWS Chatbot console, invite `@Amazon Q` to the channel, then set
   both Slack ids.

## The capacity table

Every known limit and its share used, in one place: `scripts/ops.ts capacity` (and `GET /ops/capacity`), the
dashboard's capacity graph (`CapacityUsedPct`), and the watcher's `capacity` check (observability.md), which warns at
70% and is critical at 85%, each after 15 minutes.

| Limit | Read from | Alerted by |
|---|---|---|
| Postgres memory, per instance (camel-bots, camelRun's control) | CloudWatch FreeableMemory (least in 15 min) against the class's memory (the class from RDS) | `capacity` |
| Postgres CPU, per instance | CloudWatch CPUUtilization (15 minutes' average) | `capacity` |
| ECS CPU and memory, per service (camel-bots, camel-bots-gateway, camelRun) | CloudWatch (CPU average, memory most, of the reservation) | `capacity` |
| Discord gateway identifies today | GET /gateway/bot `session_start_limit` | `capacity` |
| Shared app's guilds per shard | its guild count against GET /gateway/bot's shards × 2,500 | `capacity` |
| camelRun spend this month | GET /v1/usage against the tenant's cap | `camelrun_spend` (50%, 80%) |
| camelRun busy agents | GET /v1/billing, the day's peak | `camelrun_busy` (80%, 95%) |
| camelRun agent definitions | GET /v1/definitions (hourly) against the tenant's limit | `camelrun_definitions` (80%, 95%) |
| Shared app's reach | its servers' members against Discord's 10,000-user review | `privileged_intents` |

Not read here, and why:

- camelRun's other tenant limits (end-user credit): camelRun reports each tenant's share of its caps and alarms on
  refusals itself (its limits.tf), where every tenant is seen.
- GitHub Actions budget: needs an organization billing token, which the nodes don't have. $46 of $100 on 2026-10-17
  at about $6 a day.
- Elastic IPs: they rarely change; checked in the limits audit.
- Discord's REST rate (50 requests a second for the shared app, src/discord/rest.ts): its 429s are in the logs; no
  share is published yet.
- Model providers' rate limits: camelRun's model_error alarms (rate_limit, overloaded).
