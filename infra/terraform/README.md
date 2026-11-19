# Terraform for camel-bots

Production infrastructure for camel-bots (AWS account `904534089871`, `us-west-2`, plus one Cloudflare zone),
modelled on camelRun's (`infra/terraform` in qaml-ai/run). It serves `https://bots.camelai.com` (`hostname`,
PUBLIC_URL) and `https://bots-next.camelai.com` (`aliases`, where it was verified before the 2026-10-08 cutover from
the old EC2 deployment). Nothing here touches camelRun.

| File | Contents |
|---|---|
| `network.tf` | VPC `10.78.0.0/16`, public and private subnets in us-west-2a and us-west-2b, a NAT gateway in each (`nat_per_az`), S3 gateway endpoint |
| `alb.tf` | public ALB (Cloudflare's IPv4 ranges only), target group, listeners, `/internal/*` blocked, access logs bucket |
| `dns.tf` | one ACM certificate for `hostname` and `aliases`, validated through Cloudflare, and a proxied CNAME to the ALB for each |
| `ecs.tf` | cluster, the two services and their task definitions, roles, task security group, log groups |
| `rds.tf` | Postgres 16, its subnet group and security group, and the database secrets |
| `s3.tf` | snapshots bucket and the task's statements for it |
| `ecr.tf` | image repository, and the pull-through cache of ECR Public for the build's base images |
| `secrets.tf` | Secrets Manager entries the tasks get as environment variables |
| `kms.tf` | the key that seals bring-your-own Discord apps' bot tokens, and the task's statement for it |
| `alarms.tf` | alarms and their SNS topic |
| `mail.tf` | the nodes' email: the task's SES send permission and its settings, and the route of its bounces and complaints to support |
| `github-deploy.tf` | the role GitHub Actions deploys with |

## Custom origin authentication

See [origin-mtls.md](origin-mtls.md) for the custom Cloudflare Authenticated Origin Pulls the ingress requires, its CA
inputs, rotation and testing. An IP allowlist alone does not identify our Cloudflare account.

## Prerequisites

- OpenTofu >= 1.11 (ephemeral resources and write-only attributes). Run `tofu init`. The provider lock file is committed.
- AWS credentials for `904534089871`. The provider refuses any other account.
- `CLOUDFLARE_API_TOKEN` with DNS edit on `camelai.com` (and zone read, to look it up by name).

## Plan and apply

Always through `infra/apply.sh`, never a bare `tofu apply`:

```sh
infra/apply.sh                                # plan main's configuration and apply it
infra/apply.sh node_count=2 gateway_count=2   # change a production setting, then plan and apply
```

The script:

1. fetches production's settings from `s3://camelai-terraform-state-904534089871/camel-bots/prod.tfvars`, and applies
   any `<variable>=<value>` arguments to them;
2. plans and lists every resource change;
3. refuses a plan that deletes or replaces anything, unless `ALLOW_DESTROY` names each such address. Changing
   `image_tag`, the environment or CPU/memory replaces the task definitions, which only registers new revisions:
   `ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]'`;
4. refuses `node_count` or `gateway_count` above 0 while any secret has no value, an optional secret wired in
   (`inject_ops_read_token`, `inject_github_app`) before it has a value, `triage=true` without `inject_github_app=true`,
   `triage_writes=on` or `triage_alarms=true` without `triage=true`, and `mail_feedback_enabled=true` before
   `mail_feedback_email` has confirmed its SNS subscription;
5. applies the saved plan only after you type `apply` (`CONFIRM=apply` when not at a terminal), and only then saves
   the changed `prod.tfvars`;
6. when it replaces the task definition of a service with tasks, rolls both services out onto the new definitions
   with the image they already run: `infra/ecs-deploy.sh <running tag>`, with its health, smoke and drain checks
   ([Deploying](#deploying)). It reads that tag before asking you to apply, and applies nothing if it can't: the
   services must run the same image of the ECR repository. If the roll fails, the apply has still happened; the
   script exits non-zero and prints the command that rolls again. A newer deploy taking over the roll is a success.

`NO_ROLL=1 infra/apply.sh …` applies without rolling: the new definitions wait for the next deploy (a merge to main,
or `infra/ecs-deploy.sh <running tag>`).

`prod.tfvars` holds the settings changed with `name=value` arguments: `node_count`, `gateway_count`, `image_tag`, the
optional secrets' `inject_ops_read_token` and `inject_github_app`, triage's `triage`, `triage_writes`,
`triage_digest` and `triage_alarms`, `mail_feedback_enabled`, and any `*_version` bumped to regenerate a secret.
`app_env` (the nodes' non-secret settings, such as the models) is a map: set it by changing its default in
variables.tf by PR, never in prod.tfvars, where it would replace the whole map. A change to the environment replaces
the task definitions, and `apply.sh` rolls them out. The Postgres instance, the snapshots bucket and
the generated secrets have `prevent_destroy`. The ALB and the instance also have deletion protection in AWS.

Set the shared v2 builder secret with `infra/apply.sh builder_v2_tenant_secret_arn="$arn"`. Once every task is on the
version that can serve v2 builder routes and the new builder flow passes its smoke test, use
`infra/apply.sh builder_v2_new=true` to create new builders on v2. Existing builders use their recorded runtime.

## Architecture

```text
   bots.camelai.com, bots-next.camelai.com  (Cloudflare CNAMEs, proxied)
                │
                ▼
   ALB camel-bots  (public subnets, 2 AZs; ingress 443/80 from Cloudflare's IPv4 ranges only)
     :443  ACM cert, TLS 1.2/1.3; /internal/* answers 404
     :80   301 to https
                │ target group (ip) :8080, GET /healthz
                ▼
   ECS Fargate, cluster camel-bots  (ARM64, 1 vCPU / 2 GB, 50 GiB disk; private subnets)
     service camel-bots          node_count..node_max_count tasks, DISCORD_SHARDS=none
     service camel-bots-gateway  gateway_count tasks (2 vCPU / 4 GB), DISCORD_SHARDS=leased (gateway_shards)
     SG task: 8080 from the ALB and from itself (node-to-node forwarding)
     ├── RDS Postgres 16 camel-bots  (Multi-AZ; 5432 from the task SG)
     ├── S3 camel-bots-snapshots-904534089871/snapshots/*  (through the S3 gateway endpoint)
     └── Discord, camelRun: through each AZ's NAT gateway
```

- **Network.** The tasks and the database are in private subnets. The tasks need the internet (Discord's API and
  gateway, camelRun), so there is a NAT gateway in each AZ (`nat_per_az`; about $33 a month each plus $0.045/GB),
  and each AZ's tasks go out through their own: losing an AZ leaves the other's tasks, and so the service, their
  egress. Their egress addresses are the two NAT EIPs; nothing here allowlists either. S3 traffic (snapshots, and
  the ECR image layers, which are stored in S3) goes through a free gateway endpoint and never touches the NAT. Interface endpoints for ECR, CloudWatch Logs and Secrets Manager would each cost about
  $15 a month across two AZs, which is more than the NAT data they would save at this size.
- **Two services.** The gateway service's tasks hold the Discord gateway connections, and the nodes service's hold
  none. Both register in the same target group and are full nodes: any of them owns bots, answers interactions and
  serves the web app. With `gateway_shards = "leased"` (the default), each gateway task runs its share of the shared
  app's shards and of the own apps' connections, by lease in Postgres. A task that drains hands its share to the
  others resumably, so Discord replays what was sent in between. A dead task's share is taken over once its heartbeat
  expires, in 30 s (docs/operations/gateway-leases.md). Each gateway task is sized to carry every connection alone,
  for when the other drains or dies. While old and new tasks overlap in a deploy, a connection may be open on both:
  every message is still written to the inbox in Postgres (`event_inbox`; docs/operations/deploy-safety.md) before
  its bots run, so it runs once. `gateway_shards = "all"` (at most one task, which runs everything) is the rollback.
- **Task definition** (`ecs.tf`). This copies camelRun's: ARM64, `initProcessEnabled` (an init as PID 1 forwards
  signals and reaps v8-exec processes), no `user`, and Fargate's default capabilities. The entrypoint, agent-launcher,
  starts as root, runs the node as uid 1000 and each v8-exec as a uid of its own under its seccomp filter, and those
  default capabilities are what it needs. `stopTimeout` is 120 s, for the node's drain. Bots' SQLite files are under
  `/data`, on the task's 50 GiB of ephemeral storage. The environment is `PUBLIC_URL`, `S3_BUCKET`, `S3_PREFIX`,
  `AWS_REGION`, `TOKEN_KMS_KEY_ID`, `ISSUE_REPORT_TO`, `ISSUE_REPORT_FROM`, `DISCORD_SHARDS` and `var.app_env`, and
  `SES_CONFIGURATION_SET` with `mail_feedback_enabled` ("Bounces and complaints"). Secrets are injected from Secrets Manager.
- **INTERNAL_URL** is not set: each node reads its task's private IPv4 from the ECS metadata endpoint at startup
  (`src/app/main.ts`), and peers forward to it on 8080. Only the task security group (itself) and the ALB may reach
  8080, and the ALB answers `/internal/*` itself with a 404.
- **Postgres** (`rds.tf`). Postgres 16 on `db.t4g.small`, Multi-AZ, gp3 storage from 20 GB that grows to 200 GB,
  encrypted, not public. It keeps 14 days of automated backups, so it can be restored to any point in time within
  them, and it has deletion protection. Its logs go to `/aws/rds/instance/camel-bots/postgresql` (30 days). The
  master password is generated by an ephemeral resource, so it is never in state, and written through write-only
  attributes to the instance, to `camel-bots/database-master` (JSON) and to `camel-bots/DATABASE_URL`
  (`sslmode=verify-full` against the RDS CA bundle in the image).
- **RDS Proxy** `camel-bots` (`rds-proxy.tf`) in front of the instance, in the private subnets, TLS required, logging
  in with `camel-bots/database-master`. With `database_use_proxy = true` (false by default; set in prod.tfvars) the tasks get `DATABASE_HOST` =
  the proxy's endpoint, which replaces `DATABASE_URL`'s host, so a failover, reboot or resize is a pause of seconds (a
  statement waits up to 120 s for a database connection) rather than dead connections. The tasks can still reach the
  instance directly (maintenance scripts use `DATABASE_URL` as it is). Its log: `/aws/rds/proxy/camel-bots` (30 days).
  About $22 a month.
- **Snapshots bucket** `camel-bots-snapshots-904534089871`. It is versioned, with all public access blocked, SSE-S3,
  ACLs disabled and TLS only. Noncurrent versions expire after 30 days and incomplete uploads after 7. The task role
  may get, put and delete objects under `snapshots/` and may list the bucket.
- **App tokens key** `alias/camel-bots-app-tokens` (KMS, yearly rotation). Users' own Discord apps' bot tokens are
  sealed with it in Postgres, each bound to its application by the encryption context. The task role may Encrypt and
  Decrypt with it only when the context's `purpose` is `camel-bots app token`.
- **ECR** `camel-bots` has immutable tags, scans on push and keeps the last 30 images.
- **ALB** has `drop_invalid_header_fields` and deletion protection on. Access logs go to
  `camel-bots-alb-logs-904534089871/camel-bots/` and are kept for 90 days.

## Secrets

Every secret reaches the tasks as an environment variable of the same name, from `camel-bots/<VARIABLE>`:

| Secret | Value |
|---|---|
| `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_CLIENT_SECRET` | the camel Discord application's; set by hand |
| `CAMELRUN_API_KEY` | camelRun API key; set by hand |
| `SESSION_SECRET`, `INTERNAL_SECRET`, `OPS_TOKEN` | generated by Terraform (64 random characters) |
| `DATABASE_URL` | generated by Terraform with the database password |
| `OPS_READ_TOKEN` | optional, set by hand; the tasks get it only with `inject_ops_read_token = true` |
| `ERLC_API_KEY` | camel's PRC (ER:LC) public application key; optional, set by hand; the tasks get it only with `inject_erlc_api_key = true`, and the ER:LC log feed runs only with it (docs/operations/roblox.md) |
| `ROBLOX_CLIENT_ID`, `ROBLOX_CLIENT_SECRET` | camel's Roblox OAuth app, for the Roblox link page's sign-in with Roblox; optional, set by hand; the tasks get them only with `inject_roblox_oauth = true` (docs/operations/roblox.md) |
| `CAMELRUN_WEBHOOK_SECRET` | camelRun's webhook endpoint secret for `voice.*` events; optional, set by hand; the tasks get it only with `inject_camelrun_webhook_secret = true` (VOICE=on needs it) |
| `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` | the triage GitHub App's; optional, set by hand; the tasks get the three only with `inject_github_app = true` (docs/operations/triage-agent.md) |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_EVENTSUB_SECRET` | camel's Twitch app's, and the EventSub signing secret; optional, set by hand; the tasks get the three only with `inject_twitch = true` (docs/operations/twitch.md) |

Terraform creates the containers for the hand-set secrets and never writes their values, so state holds none. The
generated ones are written through write-only attributes and are in neither state nor plan. To regenerate one, bump
`session_secret_version`, `internal_secret_version`, `ops_token_version` or `database_password_version`, apply, and
redeploy.

```sh
infra/secrets.sh status                       # which have a value (never prints one)
infra/secrets.sh set DISCORD_TOKEN            # paste the value (hidden), or pipe it in
```

A task cannot start while a secret it gets has no value, and ECS would keep retrying it. So both services stay at 0
tasks (`node_count`, `gateway_count` default to 0) until every secret is set, and `infra/apply.sh` refuses to raise
them before that.

The optional ones are different: the feature they turn on is off while they are unset, so no task gets one until it
has a value. Terraform creates the container first, with nothing referencing it; `infra/secrets.sh set` stores the
value; then a flag wires it into the task definitions (`infra/apply.sh inject_ops_read_token=true`, which refuses
while the value is missing), and the same apply rolls it out. `infra/secrets.sh status` shows them as `unset (optional)`
without failing. The steps: docs/operations/manual-secrets.md.

## camelRun tenant

The app's AI runs on camelRun (https://run.camelai.com): bots' `ctx.ai` replies (stateless runs), and camel-builder (an
agent per user, its definition, each bot's draft volume). All of it lives in one camelRun tenant per environment.

- **Production: tenant `camel-bots`**, made on 2026-10-08 with camelRun's `infra/tenant.sh` (in `~/agent-runtime`). It is
  in camelRun's tenants file with no `billing`, so it is unbilled: model calls use the platform's keys and are recorded
  as camelAI's own usage (camelRun's [Billing](https://github.com/qaml-ai/run/blob/main/docs/operations/billing.md)).
- **Local development: tenant `miguel`.** Never point a dev node at the `camel-bots` tenant.

### The credential

`camel-bots/CAMELRUN_API_KEY` holds an **API token** for tenant `camel-bots` (`/v1/me` says `via: token`), not the
operator token. It does everything the app needs (agents, definitions, volumes, runs, browser tokens, tools) and can
be revoked on its own. The tenant's operator token is in camelRun's Secrets Manager at
`camelai/agent-runtime/operator-token/camel-bots`, for minting and revoking tokens; the app never reads it.

To rotate the token (nothing is printed):

```sh
export AWS_REGION=us-west-2
op=$(aws secretsmanager get-secret-value --secret-id camelai/agent-runtime/operator-token/camel-bots --query SecretString --output text)
# 1. Mint a new token and store it.
curl -s -X POST -H "Authorization: Bearer $op" -H 'content-type: application/json' \
  -d '{"name":"camel-bots prod (camel-bots/CAMELRUN_API_KEY)"}' https://run.camelai.com/v1/tokens \
  | jq -r .token | tr -d '\n' | infra/secrets.sh set CAMELRUN_API_KEY
# 2. Redeploy, so the tasks read it (they read secrets only at start).
infra/ecs-deploy.sh "$(aws ecs describe-task-definition --task-definition "$(aws ecs describe-services --cluster camel-bots \
  --services camel-bots --query 'services[0].taskDefinition' --output text)" \
  --query 'taskDefinition.containerDefinitions[0].image' --output text | sed 's/.*://')"
# 3. Once the old tasks are gone, revoke the old token: find its id, then delete it.
curl -s -H "Authorization: Bearer $op" https://run.camelai.com/v1/tokens | jq -r '.[] | "\(.id) \(.name) \(.createdAt)"'
curl -s -X DELETE -H "Authorization: Bearer $op" https://run.camelai.com/v1/tokens/<old id>
unset op
```

### Limits

- **Spend cap: $10,000 per UTC month** (`maxMonthlyCost` in the tenants file, set by Miguel). It counts all the
  tenant's model spend. At the cap, new runs are refused (402) and a running turn stops after its current model
  response (`stopped: "spend_limit"`). Then bots' `ctx.ai` calls fail with "AI is unavailable right now: the AI
  service's spending limit has been reached", and nodes log `ai_spend_limit` with `limit: "service"` (src/app/ai.ts
  tells it from a bot's daily budget by what the run spent). The builder stops answering. Everything else goes on: bot code without `ctx.ai`, slash commands, buttons, schedules, saving and
  releasing. Raising the cap lets it resume.
- **Each bot's own daily AI budget**: 45 credits per bot per UTC day, from `src/shared/free-tier.ts`, metered by camelRun. Builder gets 60, or 100 on the first two UTC days; creators get 5 times the free AI. The amounts deploy with code; no infra apply needed.
  One person's bots can have their own instead: `scripts/ops.ts budget <user> <usd>` (`users.ai_daily_usd`).
- **The bots' model**: `BOT_MODEL` (set in `var.app_env`'s default: `openrouter/meta/muse-ember`, with `BOT_MODEL_FALLBACK` `azure/gpt-6-luna`), a camelRun model id: what
  every bot's `ctx.ai` and agents run on, live and in previews. Bots can't choose one, and camel-builder isn't told
  it. Unset, camelRun's default. To change it: a PR to `app_env`'s default, then `infra/apply.sh` (which rolls it out)
  (docs/operations/README.md, "Model settings"); a merge alone ships the old value. Then `ctx.ai` uses it at once, and
  each bot's agents move to it at their next turn (docs/agents.md).
  `BOT_MODEL_FALLBACK` (`var.app_env`, optional), another camelRun model id: when `BOT_MODEL` fails a `ctx.ai` run for
  credit (402), rate (429) or the provider's 5xx, the run is tried once more on it (the failed run is billed what it
  used, from the same budget), logged as `ai_model_fallback`. Agents have no fallback: their turns fail on `BOT_MODEL`.
  Unset, a failed run fails the call. Bots that still pass `ctx.ai({ model })` or a manifest agent `model` release fine:
  check, save and publish warn that it's ignored, and nodes log `ai_model_ignored` once per bot and place.
- **camel-builder's model**: `BUILDER_MODEL` (set in `var.app_env`'s default: `openrouter/meta/muse-ember`),
  a camelRun model id for camel-builder and its workers; unset, camelRun's default. `BUILDER_THINKING` (set in
  `var.app_env`'s default: `high`): how hard that model thinks, one of `off`, `minimal`, `low`, `medium`, `high`,
  `xhigh`, `max` (anything else stops the node at start; DeepSeek V4.1 Flash's camelRun catalog entry lists `off`, `low`,
  `high` and `max`). Unset, no level is sent and the model's own default
  applies. Either changes like `BOT_MODEL` (a PR, then an apply, which rolls it out): the first node up makes a new
  revision of the builder's definition, which camelRun applies to everyone's live builder at once.
- **Other per-tenant limits** (busy agents, storage, rate limits, run caps, `js_exec` limits) are fields of the
  tenant's entry in camelRun's tenants secret (`camelai/agent-runtime/tenants`). `camel-bots` sets none of them, so
  the runtime's defaults apply, and tenants in the file are exempt from the self-serve usage tiers.
  `PUT /v1/tenants/{id}/limits` is only for self-serve tenants: for a tenant in the file it answers 409.

From `~/agent-runtime`:

```sh
infra/tenant.sh list                                  # every tenant, its providers, agent limit, spend limit
infra/tenant.sh set-spend-limit camel-bots <usd|none> # the monthly cap; none: unlimited
infra/tenant.sh set-limit camel-bots <n|default>      # busy agents across the fleet
```

Changes take effect within a minute, with no restart; running agents are unaffected.

### camel-builder's definition and agents, per environment

camel-builder's camelRun keys are per environment (`src/api/builder.ts`):
- **The definition** (`definitionKey`): `camel-builder` exactly when `PUBLIC_URL` is `https://bots.camelai.com`, and
  `camel-builder-<host>` for any other URL (a tunnel, `localhost`).
- **Each user's agent** (`userAgentKey`): `camel-builder-<user id>` in production, and
  `camel-builder-<8 hex of sha256(host)>-<user id>` elsewhere.

A node upserts its own definition, and applies a new revision to live agents only when its tools' URL is the node's
own public URL or an alias (it logs `builder_definition_apply_refused` otherwise). Environments are meant to be in
different tenants (above), but a node pointed at the same tenant as another still never shares its definition or its
users' agents: the keys differ. (On 2026-10-08, before these guards, a dev node in a shared tenant pointed production's
builders at its tunnel.)

Dev tunnels have been pointed at `camel-bots` all the same, so it can hold their leftovers: `camel-builder-<hash>-<user
id>` agents and `camel-builder-<host>` definitions. (The per-bot builders from before one camel-builder per user were
deleted from production on 2026-10-09.)

## Scaling up

1. Set the five hand-set secrets: `infra/secrets.sh set <VARIABLE>` for each, then `infra/secrets.sh status`.
2. Point the Discord application's Interactions Endpoint URL at `https://bots.camelai.com/interactions`, and add
   `https://bots.camelai.com/auth/discord/callback` and `/auth/install/callback` to its OAuth2 redirects. Never run
   a gateway here with an application another deployment also serves a gateway for: both would answer every event.
3. Make sure a real image is in `image_tag` (the first apply used `bootstrap`, which does not exist). Run the deploy
   workflow, or `infra/ecs-deploy.sh`, then `infra/apply.sh image_tag=<that tag>`.
4. `infra/apply.sh node_count=2 gateway_count=2` (two of each, so losing a task or an AZ leaves one of each serving;
   ECS spreads each service across both AZs), then `infra/ecs-deploy.sh <tag>` to roll the new revision and wait for
   health. `gateway_count` above 1 needs `gateway_shards = "leased"` (the default) and an image that has it (#330).

The nodes service then scales on CPU (autoscaling.tf): it keeps about `node_cpu_target` (60%) average CPU, between
`node_count` tasks and `node_max_count` (10). An apply sets it back to `node_count`, and it scales out again from there.
The gateway service doesn't scale: it stays at `gateway_count`, each task `gateway_task_cpu` / `gateway_task_memory`
(2 vCPU / 4 GB), larger than a node (`task_cpu` / `task_memory`, 1 vCPU / 2 GB), so one can hold every shard and own
app's connection while the other is replaced. The shared app's REST limit (50 a second) is shared by what each task
sends (#337): every task publishes its rate every 5 s and may use what the others leave, less a fifth, never less than
an even split among the tasks sending. Tasks sending nothing (quiet gateway tasks) take none, so adding tasks doesn't
starve the busy ones, and the total stays under what Discord allows.

**Deploys.** Both services roll at once, start-before-stop. For each: the new tasks start (~30 s, the image pull),
pass two health checks 5 s apart, then the old ones are deregistered (until the requests under way end, at most 45 s: previews', camel-builder's and its MCP's long polls), drain (0.4-12 s measured) and stop
(~25 s for Fargate to tear the task down). The circuit breaker rolls back a revision whose tasks never become healthy.

**Rolling back the gateway to one task:** `infra/apply.sh gateway_shards=all gateway_count=1`, which rolls out the
revision with `DISCORD_SHARDS=all`.

To scale down: `infra/apply.sh node_count=0 gateway_count=0`. Each node drains on SIGTERM: it snapshots and releases
its bots.

## Applying while a deploy is rolling

Do not run `infra/apply.sh` while a deploy is in flight. `apply.sh` guards its own roll (it refuses when the services
run different images), but it does not know about `deploy.yml`'s rollout, and ECS validates a service's existing load
balancers every time it updates it. On 2026-11-01 an apply that deleted a target group ran while the automatic deploy for
that commit was between registering its task definition and updating the services: the deploy died with
`InvalidParameterException: target group … does not exist`, main's code did not reach the fleet for ~80 minutes, and two
orphan tasks per service were left running because their registration pointed at the deleted group. The runbook order is: let the deploy finish, then apply.

Related: `ecs-deploy.sh` used to look up the target group by name (`camel-bots`), which a rename or a retirement breaks
silently — every deploy then fails with `TargetGroupNotFound`. It reads the group from the service's `loadBalancers` now;
keep it that way rather than naming a resource the script depends on.

## Deploying

Terraform registers task definition revisions with `image_tag`, and the services ignore `task_definition`.
`infra/ecs-deploy.sh` registers a revision copying each family's latest with a new image, and rolls the services onto it. The deploy workflow
(`.github/workflows/deploy.yml`) runs it after CI passes on main: it builds the image (web app, v8-exec,
SQLite guard, agent-launcher) for linux/arm64, pushes it to ECR as the commit's first 12 characters, and rolls both
services.

```sh
infra/ecs-deploy.sh          # build + push this checkout, register revisions, roll, wait
infra/ecs-deploy.sh <tag>    # deploy an image already in ECR
```

When Terraform changes the environment, secrets, or CPU and memory, it replaces the task definitions, and
`infra/apply.sh` then deploys the running tag, so the change ships with the image already running, never with
`image_tag` (which may be old) or this checkout. If a deploy moves a service while applying, it stops instead, since
rolling the older tag would undo that deploy. `NO_ROLL=1` leaves the change for the next deploy.

Both ECS services, `aws_ecs_service.app["nodes"]` (`camel-bots`) and
`aws_ecs_service.app["gateway"]` (`camel-bots-gateway`), already set
`deployment_circuit_breaker { enable = true, rollback = true }` in `ecs.tf`. Enabling rollback requires no
Terraform change. No task definitions, IAM policies, health settings or other resources change for this check.
Only an operator's guarded plan can establish whether production has drifted; none is needed to validate this code.

`ecs-deploy.sh` checks the requested revisions both at the healthy-target gate and after smoke and gateway drain
checks. It waits for ECS `rolloutState=COMPLETED` before printing `deployed` (except services at zero tasks).
A failed rollout or rollback exits 1; rollback also emits a GitHub Actions error annotation. Deploy runs the script
directly, without `continue-on-error`, so the workflow fails too. The script never retries `update-service`, forces
another deployment, or stops tasks to undo ECS's rollback. The two services roll back independently; the script does
not roll a successful service back when the other fails. A newer revision still counts as a superseding deploy.

The existing 100% minimum healthy / 200% maximum lets replacement tasks start while old tasks remain available,
including at desired count 1. It needs capacity for the overlap. The 60-second health-check grace period ignores
unhealthy load-balancer checks during startup; it is not a fixed rollback timer or protection against a task exiting.
Rollback needs a previous completed deployment. See [AWS's circuit breaker documentation](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html)
and [service settings](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_UpdateService.html).

Gateway replacements can acquire leases while old and new tasks overlap, including during rollback. SIGTERM drains
and saves resumable Discord sessions, releases leases, and lets surviving members take them within about 2 seconds.
The task's 120-second stop timeout allows that drain. A crash instead waits for the 30-second node heartbeat expiry
and can lose events. Rollback does not restore leases or guarantee lossless handover: keep the smoke and
`/healthz/deploy` message checks. See [gateway leases](../../docs/operations/gateway-leases.md).

The workflow assumes `camel-bots-github-deploy` through the account's existing GitHub OIDC provider. It may do so
only from the repository's `production` environment (variable `AWS_DEPLOY_ROLE_ARN`), which admits only main.

### Through RDS Proxy, or not

`database_use_proxy` picks where the tasks connect: the proxy (true) or the instance (false, the default). Like any
environment change, the apply rolls it out. The first time, after the image has the Amazon Trust Services roots
(Dockerfile):

1. `infra/apply.sh`: creates the proxy, changes nothing the tasks use.
2. Check it: `aws rds describe-db-proxy-targets --region us-west-2 --db-proxy-name camel-bots` says `AVAILABLE`, and
   from a task (ECS Exec), `node -e` a `select 1` through `DATABASE_URL` with the proxy's host (`tofu output database`).
3. `infra/apply.sh database_use_proxy=true` (written to prod.tfvars, and rolled out). The nodes log no
   `postgres:` errors; the proxy's `DatabaseConnectionsCurrentlySessionPinned` metric stays near 0.

To go back: `infra/apply.sh database_use_proxy=false`.

## Maintenance scripts

The image has `scripts/`. Run one in a nodes task with ECS Exec, where it gets the task's environment, so the
secrets never leave AWS:

```sh
task=$(aws ecs list-tasks --region us-west-2 --cluster camel-bots --service-name camel-bots --query 'taskArns[0]' --output text)
aws ecs execute-command --region us-west-2 --cluster camel-bots --task "$task" --container camel-bots --interactive \
  --command "node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/<script>.ts"
```

`infra/reviewer.sh <email>` does this for `scripts/reviewer-account.ts`: an email and password sign-in for the app
directory's reviewers (plugins/chatgpt/README.md), whose password stays in a local 0600 file and only its hash reaches
the task.

A script must be in the image that is running: one merged after the last deploy is not there yet. The session can
drop a script's last lines: write its output to a file and `cat` it, in one `sh -c '…'`.

## Alarms

These go to the SNS topic `camel-bots-alerts`, which emails `alert_email` (variables.tf; the CTO). Confirm the
subscription from its first email. They notify when they fire and again when they recover.

- `camel-bots-unhealthy-hosts`: a node has failed `/healthz` for 3 minutes.
- `camel-bots-alb-5xx`: more than 10 ALB-generated 5xx in 5 minutes.
- `camel-bots-target-5xx-rate`: over 5% of requests returned 5xx in each of two 5-minute periods, with at least 20
  requests.
- `camel-bots-memory`, `camel-bots-gateway-memory`: a service's tasks are above 85% memory.
- `camel-bots-database-cpu`: above 80% for 15 minutes.
- `camel-bots-database-cpu-credits`: the burstable instance is running out of credits.
- `camel-bots-database-storage`: under 5 GB free.
- `camel-bots-database-memory`: under 256 MB freeable for 15 minutes (about to swap: a larger `database_instance_class`).
- `camel-bots-database-swap`: over 256 MB of swap in use for 15 minutes.

The three ALB alarms watch the one load balancer that serves traffic (`local.ingress` in `alarms.tf`). Until
2026-11-01 they followed the load balancer the mTLS cutover had already emptied, so 5xx on the serving one went
unwatched (1,770 on 2026-10-24).

## Issue reports' email

camel-builder's `report_issue` stores each bug report or feedback in Postgres (`issue_reports`). Reports are no longer
emailed one by one: the watcher's daily digest lists them, and `scripts/ops.ts reports` shows them
(docs/operations/observability.md). `issue_report_to` (mail.tf) still sets `ISSUE_REPORT_TO`, which nothing reads.

The nodes' email (the watcher's alerts and digest, owner notices, Get help, email codes) goes from
`camel-bots@mail.camelai.com` (`ISSUE_REPORT_FROM`) through Amazon SES with camelRun's domain identity
`mail.camelai.com`, which is in this account and region, verified with DKIM and out of the sandbox: nothing to verify
or add to DNS. The task role may send from that one address only.

### Bounces and complaints

The same sender also sends Get help's email, the codes that confirm an address a person typed, the watcher's alerts
and owner notices. SES forwards their bounces and complaints to the sender, `camel-bots@mail.camelai.com`, which nobody
reads. `mail.tf` routes them to `mail_feedback_email` (support@camelai.com) instead:

```text
node ── SendEmail, ConfigurationSetName=camel-bots-mail ──▶ SES ── BOUNCE, COMPLAINT ──▶ SNS camel-bots-mail-feedback ──▶ email: support@camelai.com
```

- The configuration set `camel-bots-mail`, whose one event destination (`bounces-and-complaints`) sends only BOUNCE
  and COMPLAINT events. Unset options are SES's defaults, the account's suppression list included.
- The Standard SNS topic `camel-bots-mail-feedback`. Its policy lets only `ses.amazonaws.com` publish, and only when
  `AWS:SourceAccount` is this account and `AWS:SourceArn` is the configuration set.
- An email subscription for `mail_feedback_email`. SNS emails it a confirmation; nothing reaches it until someone
  clicks "Confirm subscription" there. Terraform cannot confirm it.
- The task role's `ses:SendEmail` also covers the configuration set's ARN, still only from `camel-bots@mail.camelai.com`.

The route is always created. The nodes use it only once `mail_feedback_enabled` is true. That puts
`SES_CONFIGURATION_SET=camel-bots-mail` in the task definitions' environment, and the node sends every message in that
set (`src/api/mail.ts`). The identity, `mail.camelai.com`, is camelRun's and is not touched, so camelRun's email is
unaffected. Feedback forwarding to the sender goes on too.

Turning it on, in this order, after the infrastructure and rollout are approved. Keep the Get help PR **unmerged**
until step 7: a merge to main automatically deploys after CI passes, and Get help and email codes are available as
soon as that image runs. `mail_feedback_enabled` gates their feedback route, not those features. For this staged
prerequisite, run the applies from the **reviewed, unmerged PR checkout**. This is an exception to the usual main-only
apply guidance; the checkout must include current main's infrastructure changes.

1. Use the production AWS credentials for account 904534089871, region us-west-2, and the required
   `CLOUDFLARE_API_TOKEN`. Inspect the reviewed checkout and its plan before applying.
2. Create the route while leaving it out of the tasks' environment:

   ```sh
   infra/apply.sh mail_feedback_enabled=false mail_feedback_email=support@camelai.com
   ```

   For this mail change, expect five new resources (the configuration set, its event destination, the topic, its
   policy, the subscription) and an in-place update to `aws_iam_role_policy.task`. Review any other changes before
   proceeding; this stage needs no service or task definition changes. SNS emails support@camelai.com
   ("AWS Notification - Subscription Confirmation").
3. Someone at support clicks "Confirm subscription" within 48 hours. If nobody does, SNS deletes the pending
   subscription, and running `infra/apply.sh` again sends a new confirmation.
4. Check it is confirmed. The subscription for support@camelai.com has a real ARN, not `PendingConfirmation`, and
   `PendingConfirmation` is `false`:

   ```sh
   aws sns list-subscriptions-by-topic --region us-west-2 \
     --topic-arn arn:aws:sns:us-west-2:904534089871:camel-bots-mail-feedback --query 'Subscriptions[].[Endpoint,SubscriptionArn]'
   aws sns get-subscription-attributes --region us-west-2 --subscription-arn <that ARN> --query Attributes.PendingConfirmation
   ```

   Then wait for any Deploy run to finish and hold other merges and deployments through step 6. Capture the running
   task definition ARNs for rollback and read their images from ECS, not from Terraform state or its stored
   `image_tag`. Both services must be stable and running the same image; otherwise resolve that before proceeding.

   ```sh
   nodes_before=$(aws ecs describe-services --region us-west-2 --cluster camel-bots --services camel-bots --query 'services[0].taskDefinition' --output text)
   gateway_before=$(aws ecs describe-services --region us-west-2 --cluster camel-bots --services camel-bots-gateway --query 'services[0].taskDefinition' --output text)
   nodes_image=$(aws ecs describe-task-definition --region us-west-2 --task-definition "$nodes_before" --query 'taskDefinition.containerDefinitions[0].image' --output text)
   gateway_image=$(aws ecs describe-task-definition --region us-west-2 --task-definition "$gateway_before" --query 'taskDefinition.containerDefinitions[0].image' --output text)
   test "$nodes_image" = "$gateway_image" || { echo 'The services run different images; stop here.'; exit 1; }
   running_tag=${nodes_image##*:}
   ```

5. Turn it on. This replaces both task definitions, keeping `image_tag` at the live image, and `apply.sh` rolls them
   out with that image. It refuses first activation while the subscription is unconfirmed:

   ```sh
   ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' \
     infra/apply.sh mail_feedback_enabled=true image_tag="$running_tag"
   ```

6. Compare each service's running definition with the one recorded in step 4: the same image, secrets and settings,
   plus `SES_CONFIGURATION_SET=camel-bots-mail`. The old image ignores the variable, so this prepares the environment
   without releasing Get help.
7. Now merge the approved Get help PR. Its automatic deploy uses the merged commit's image and preserves the latest
   definitions' environment, so its first emails use the confirmed feedback route. Verify the new image and the
   variable on both services, then check that `help_email_failed`, `email_code_failed`, `issue_report_email_failed`
   and `ops_alert_email_failed` stay absent from the logs. A send naming a configuration set the role may not use, or
   one that does not exist, fails. Optionally, and only with the rollout's approval, because it emails support: send
   one message in the set to SES's mailbox simulator to see a notification arrive.

   ```sh
   aws sesv2 send-email --region us-west-2 --configuration-set-name camel-bots-mail \
     --from-email-address camel-bots@mail.camelai.com --destination ToAddresses=bounce@simulator.amazonses.com \
     --content 'Simple={Subject={Data=camel-bots feedback route test},Body={Text={Data=test}}}'
   ```

Every notification has an unsubscribe link. If someone uses it, feedback reaches no one until an apply subscribes the
address again and the new subscription is confirmed. `apply.sh` warns about this but does not refuse.

**Rollback.**

- To stop sending in the set: `ALLOW_DESTROY='…both task definitions…' infra/apply.sh mail_feedback_enabled=false`.
  Once it has rolled out, email goes back to SES's default, with feedback forwarded to the sender.
- If email is failing and cannot wait, first point both services back at the pre-activation revisions recorded in
  step 4 (`nodes_before` and `gateway_before`, without `SES_CONFIGURATION_SET`). If step 7 has shipped, this also
  rolls back the feature image; leave its additive database migration in place:

  ```sh
  aws ecs update-service --cluster camel-bots --service <service> --task-definition <family>:<revision>
  ```

  Then run the apply above, so that the next deploy does not bring the variable back.
- An image from before this change ignores `SES_CONFIGURATION_SET`, so rolling the app back is safe either way.
- To remove the route itself, wait until no running task has the variable. A send naming a deleted configuration set
  fails. Then remove the resources from `mail.tf` and apply with `ALLOW_DESTROY` naming each one. The extra resource in
  the IAM statement is harmless and can stay.

## Logs

| Log group | Retention |
|---|---|
| `/ecs/camel-bots` (streams `nodes/…`, `gateway/…`) | 30 days |
| `/aws/rds/instance/camel-bots/postgresql` | 30 days |
| `/aws/ecs/containerinsights/camel-bots/performance` | 1 day |

```sh
aws logs filter-log-events --region us-west-2 --log-group-name /ecs/camel-bots \
  --start-time $(( ($(date +%s) - 900) * 1000 )) --query 'events[].message' --output text
aws ecs execute-command --region us-west-2 --cluster camel-bots --task <id> --container camel-bots --interactive --command sh
```

## Monthly cost (us-west-2, on-demand, before tax)

| Item | Estimate |
|---|---|
| RDS `db.t4g.small` Multi-AZ, 20 GB gp3 (×2), backups | ~$52 |
| RDS Proxy (2 vCPU minimum) | ~$22 |
| NAT gateways, one per AZ, light data | ~$68 |
| ALB hour + LCUs (light traffic) | ~$20 |
| Public IPv4: 2 NAT + 2 ALB addresses ($3.65 each) | ~$15 |
| Secrets Manager, 14 secrets | ~$6 |
| KMS key (app tokens), requests | ~$1 |
| CloudWatch alarms and logs, S3, ECR | ~$5 |
| **At 0 tasks** | **~$189** |
| Fargate ARM64 1 vCPU / 2 GB + 29 GiB extra disk, Container Insights, per node task | ~$33 |
| Per gateway task at 2 vCPU / 4 GB | ~$60 |
| **At 1 node and 1 gateway** | **~$282** |
| **At 2 nodes and 2 gateways** (the least without a single task to lose) | **~$375** |
| Each node autoscaling adds while busy, per month it runs | ~$33 |

## Remote state

State is in `s3://camelai-terraform-state-904534089871/camel-bots/terraform.tfstate`. That is camelRun's state
bucket (versioned, encrypted, public access blocked), under a key of its own. OpenTofu locks it with a lock object
next to it (`use_lockfile`). State holds resource IDs and ARNs but no secret values.
