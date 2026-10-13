# Terraform for camel-bots

Production infrastructure for camel-bots (AWS account `904534089871`, `us-west-2`, plus one Cloudflare zone),
modelled on camelRun's (`infra/terraform` in qaml-ai/run). It serves `https://bots.camelai.com` (`hostname`,
PUBLIC_URL) and `https://bots-next.camelai.com` (`aliases`, where it was verified before the 2026-10-08 cutover from
the old EC2 deployment). Nothing here touches camelRun.

| File | Contents |
|---|---|
| `network.tf` | VPC `10.78.0.0/16`, public and private subnets in us-west-2a and us-west-2b, one NAT gateway, S3 gateway endpoint |
| `alb.tf` | public ALB (Cloudflare's IPv4 ranges only), target group, listeners, `/internal/*` blocked, access logs bucket |
| `dns.tf` | one ACM certificate for `hostname` and `aliases`, validated through Cloudflare, and a proxied CNAME to the ALB for each |
| `ecs.tf` | cluster, the two services and their task definitions, roles, task security group, log groups |
| `rds.tf` | Postgres 16, its subnet group and security group, and the database secrets |
| `s3.tf` | snapshots bucket and the task's statements for it |
| `ecr.tf` | image repository |
| `secrets.tf` | Secrets Manager entries the tasks get as environment variables |
| `kms.tf` | the key that seals bring-your-own Discord apps' bot tokens, and the task's statement for it |
| `alarms.tf` | alarms and their SNS topic |
| `mail.tf` | issue reports' email: the task's SES send permission and its settings |
| `github-deploy.tf` | the role GitHub Actions deploys with |

## Prerequisites

- OpenTofu >= 1.11 (ephemeral resources and write-only attributes). Run `tofu init`. The provider lock file is committed.
- AWS credentials for `904534089871`. The provider refuses any other account.
- `CLOUDFLARE_API_TOKEN` with DNS edit on `camelai.com` (and zone read, to look it up by name).

## Plan and apply

Always through `infra/apply.sh`, never a bare `tofu apply`:

```sh
infra/apply.sh                                # plan main's configuration and apply it
infra/apply.sh node_count=2 gateway_count=1   # change a production setting, then plan and apply
```

The script:

1. fetches production's settings from `s3://camelai-terraform-state-904534089871/camel-bots/prod.tfvars`, and applies
   any `<variable>=<value>` arguments to them;
2. plans and lists every resource change;
3. refuses a plan that deletes or replaces anything, unless `ALLOW_DESTROY` names each such address. Changing
   `image_tag`, the environment or CPU/memory replaces the task definitions, which only registers new revisions:
   `ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]'`;
4. refuses `node_count` or `gateway_count` above 0 while any secret has no value;
5. applies the saved plan only after you type `apply` (`CONFIRM=apply` when not at a terminal), and only then saves
   the changed `prod.tfvars`.

`prod.tfvars` holds `node_count`, `gateway_count` and `image_tag`. The Postgres instance, the snapshots bucket and
the generated secrets have `prevent_destroy`. The ALB and the instance also have deletion protection in AWS.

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
     service camel-bots          node_count tasks,    DISCORD_SHARDS=none
     service camel-bots-gateway  gateway_count (0|1), DISCORD_SHARDS=all
     SG task: 8080 from the ALB and from itself (node-to-node forwarding)
     ├── RDS Postgres 16 camel-bots  (Multi-AZ; 5432 from the task SG)
     ├── S3 camel-bots-snapshots-904534089871/snapshots/*  (through the S3 gateway endpoint)
     └── Discord, camelRun: through the NAT gateway
```

- **Network.** The tasks and the database are in private subnets. The tasks need the internet (Discord's API and
  gateway, camelRun), so there is a NAT gateway: just one, in us-west-2a (about $33 a month plus $0.045/GB). A
  second one would double that so that tasks could survive the loss of an AZ that also takes half the service with
  it. S3 traffic (snapshots, and the ECR image layers, which are stored in S3) goes through a free gateway endpoint
  and never touches the NAT. Interface endpoints for ECR, CloudWatch Logs and Secrets Manager would each cost about
  $15 a month across two AZs, which is more than the NAT data they would save at this size.
- **Two services.** Gateway shards are assigned statically for now (`DISCORD_SHARDS`). Two nodes holding the same
  shard would both handle every gateway event, and one ECS service cannot give its tasks different settings. So one
  service holds no shards, and a second service, with at most one task, holds them all. Both register in the same
  target group and are full nodes: any of them owns bots, answers interactions and serves the web app. The gateway
  service deploys start-before-stop like the nodes: while old and new run, both sessions receive every event, and
  each message is written to the inbox in Postgres (`event_inbox`; docs/operations/deploy-safety.md) before its bots
  run, so it runs once. The old task drains by handing its session off resumably (`discord_gateway_sessions`), and a
  gateway task starting with no live predecessor (a restart or a crash replacement) resumes a session saved in the
  last 2 minutes, so Discord replays what it sent in between. Once shards are leased (PLAN.md), merge the two services into one.
- **Task definition** (`ecs.tf`). This copies camelRun's: ARM64, `initProcessEnabled` (an init as PID 1 forwards
  signals and reaps v8-exec processes), no `user`, and Fargate's default capabilities. The entrypoint, agent-launcher,
  starts as root, runs the node as uid 1000 and each v8-exec as a uid of its own under its seccomp filter, and those
  default capabilities are what it needs. `stopTimeout` is 120 s, for the node's drain. Bots' SQLite files are under
  `/data`, on the task's 50 GiB of ephemeral storage. The environment is `PUBLIC_URL`, `S3_BUCKET`, `S3_PREFIX`,
  `AWS_REGION`, `TOKEN_KMS_KEY_ID`, `ISSUE_REPORT_TO`, `ISSUE_REPORT_FROM`, `DISCORD_SHARDS` and `var.app_env`. Secrets are injected from Secrets Manager.
- **INTERNAL_URL** is not set: each node reads its task's private IPv4 from the ECS metadata endpoint at startup
  (`src/app/main.ts`), and peers forward to it on 8080. Only the task security group (itself) and the ALB may reach
  8080, and the ALB answers `/internal/*` itself with a 404.
- **Postgres** (`rds.tf`). Postgres 16 on `db.t4g.small`, Multi-AZ, gp3 storage from 20 GB that grows to 200 GB,
  encrypted, not public. It keeps 14 days of automated backups, so it can be restored to any point in time within
  them, and it has deletion protection. Its logs go to `/aws/rds/instance/camel-bots/postgresql` (30 days). The
  master password is generated by an ephemeral resource, so it is never in state, and written through write-only
  attributes to the instance, to `camel-bots/database-master` (JSON) and to `camel-bots/DATABASE_URL`
  (`sslmode=verify-full` against the RDS CA bundle in the image).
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
| `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` | the triage GitHub App's; optional, set by hand; no task gets them yet (the triage tool server will) |

Terraform creates the containers for the hand-set secrets and never writes their values, so state holds none. The
generated ones are written through write-only attributes and are in neither state nor plan. To regenerate one, bump
`session_secret_version`, `internal_secret_version` or `database_password_version`, apply, and redeploy.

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
while the value is missing), and a deploy rolls it out. `infra/secrets.sh status` shows them as `unset (optional)`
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
- **Each bot's own daily AI budget**: `AI_DAILY_USD` (`var.app_env`, default $1), per bot per UTC day, enforced here.
  One person's bots can have their own instead: `scripts/ops.ts budget <user> <usd>` (`users.ai_daily_usd`).
- **The bots' model**: `BOT_MODEL` (set in `var.app_env`'s default: `azure/gpt-6-luna`), a camelRun model id: what
  every bot's `ctx.ai` and agents run on, live and in previews. Bots can't choose one, and camel-builder isn't told
  it. Unset, camelRun's default. Changing it takes a deploy: `ctx.ai` uses it at once, and each bot's agents move to
  it at their next turn (docs/agents.md).
  `BOT_MODEL_FALLBACK` (`var.app_env`, optional), another camelRun model id: when `BOT_MODEL` fails a `ctx.ai` run for
  credit (402), rate (429) or the provider's 5xx, the run is tried once more on it (the failed run is billed what it
  used, from the same budget), logged as `ai_model_fallback`. Agents have no fallback: their turns fail on `BOT_MODEL`.
  Unset, a failed run fails the call. Bots that still pass `ctx.ai({ model })` or a manifest agent `model` release fine:
  check, save and publish warn that it's ignored, and nodes log `ai_model_ignored` once per bot and place.
- **camel-builder's model**: `BUILDER_MODEL` (`var.app_env`, optional), a camelRun model id for camel-builder and its
  workers; unset, camelRun's default. `BUILDER_THINKING` (`var.app_env`, optional): how hard that model thinks, one of
  `off`, `minimal`, `low`, `medium`, `high` (anything else stops the node at start). Unset, no level is sent and the
  model's own default applies. Either takes a deploy: the first node up makes a new revision of the builder's
  definition, which camelRun applies to everyone's live builder at once.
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
4. `infra/apply.sh node_count=1 gateway_count=1` (two tasks; ECS spreads each service across both AZs), then
   `infra/ecs-deploy.sh <tag>` to roll the new revision and wait for health.

To scale down: `infra/apply.sh node_count=0 gateway_count=0`. Each node drains on SIGTERM: it snapshots and releases
its bots.

## Deploying

Terraform registers the **first** task definition revision of each service (`image_tag`). Every later revision comes
from `infra/ecs-deploy.sh`, and the services ignore `task_definition`. The deploy workflow
(`.github/workflows/deploy.yml`) runs it after CI passes on main: it builds the image (web app, v8-exec,
SQLite guard, agent-launcher) for linux/arm64, pushes it to ECR as the commit's first 12 characters, and rolls both
services.

```sh
infra/ecs-deploy.sh          # build + push this checkout, register revisions, roll, wait
infra/ecs-deploy.sh <tag>    # deploy an image already in ECR
```

When Terraform changes the environment, secrets, or CPU and memory, it registers a new revision with `image_tag`,
but the services keep running the old one. To ship the change, deploy the running tag.

The workflow assumes `camel-bots-github-deploy` through the account's existing GitHub OIDC provider. It may do so
only from the repository's `production` environment (variable `AWS_DEPLOY_ROLE_ARN`), which admits only main.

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

These go to the SNS topic `camel-bots-alerts`, which emails miguel@camelqa.com. Confirm the subscription from its
first email.

- `camel-bots-unhealthy-hosts`: a node has failed `/healthz` for 3 minutes.
- `camel-bots-alb-5xx`: more than 10 ALB-generated 5xx in 5 minutes.
- `camel-bots-target-5xx-rate`: over 5% of requests returned 5xx in each of two 5-minute periods, with at least 20
  requests.
- `camel-bots-memory`, `camel-bots-gateway-memory`: a service's tasks are above 85% memory.
- `camel-bots-database-cpu`: above 80% for 15 minutes.
- `camel-bots-database-cpu-credits`: the burstable instance is running out of credits.
- `camel-bots-database-storage`: under 5 GB free.

## Issue reports' email

camel-builder's `report_issue` stores each bug report or feedback in Postgres (`issue_reports`), then emails it to
`issue_report_to` (default `alert_email`) from `camel-bots@mail.camelai.com` (`mail.tf`). It sends through Amazon SES
with camelRun's domain identity `mail.camelai.com`, which is in this account and region, verified with DKIM and out of
the sandbox: nothing to verify or add to DNS. The task role may send from that one address only. A failed send is
logged (`issue_report_email_failed`), kept, and tried again (3 tries in all); the report itself never waits on it.

```sh
aws logs filter-log-events --region us-west-2 --log-group-name /ecs/camel-bots --filter-pattern issue_report_email_failed \
  --start-time $(( ($(date +%s) - 86400) * 1000 )) --query 'events[].message' --output text
```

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
| NAT gateway, one AZ, light data | ~$34 |
| ALB hour + LCUs (light traffic) | ~$20 |
| Public IPv4: NAT + 2 ALB addresses ($3.65 each) | ~$11 |
| Secrets Manager, 14 secrets | ~$6 |
| KMS key (app tokens), requests | ~$1 |
| CloudWatch alarms and logs, S3, ECR | ~$5 |
| **At 0 tasks** | **~$129** |
| Fargate ARM64 1 vCPU / 2 GB + 29 GiB extra disk, Container Insights, per task | ~$33 |
| **At 2 tasks** | **~$193** |

## Remote state

State is in `s3://camelai-terraform-state-904534089871/camel-bots/terraform.tfstate`. That is camelRun's state
bucket (versioned, encrypted, public access blocked), under a key of its own. OpenTofu locks it with a lock object
next to it (`use_lockfile`). State holds resource IDs and ARNs but no secret values.
