# Terraform for camel-bots

This directory describes retained infrastructure from the ECS deployment in AWS account `904534089871`,
`us-west-2`, and its Cloudflare DNS records. The ECS services have zero desired and running tasks.
Cloudflare Workers serve both production hostnames. Use the [production operations runbook](../../docs/operations/README.md)
for releases, rollback and diagnostics.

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
| `github-deploy.tf` | the legacy AWS role for the former GitHub deployment job |

## Custom origin authentication

The former ALB origin used custom Cloudflare Authenticated Origin Pulls. See the history and retained resources in
[origin-mtls.md](origin-mtls.md).

## Prerequisites

- OpenTofu >= 1.11 (ephemeral resources and write-only attributes). Run `tofu init`. The provider lock file is committed.
- AWS credentials for `904534089871`. The provider refuses any other account.
- `CLOUDFLARE_API_TOKEN` with DNS edit on `camelai.com` (and zone read, to look it up by name).

## Plan and apply

Use `infra/apply.sh` to plan and apply operator-approved changes to retained infrastructure. Review every change the
script prints before confirming. The retained stack declares DNS records for `bots.camelai.com` and
`bots-next.camelai.com` that point to the old ALB. Reconcile ownership with the Worker's custom domains before
applying any change that would recreate or update those records.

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
   the changed `prod.tfvars`.

`prod.tfvars` holds settings passed as `name=value` arguments. `app_env` describes the legacy Node task environment.
A task-definition replacement registers a new revision. The Worker release runs in the separate
[Deploy workflow](../../.github/workflows/deploy.yml).

The Postgres instance, the snapshots bucket and generated secrets have `prevent_destroy`. The ALB and the instance
also have deletion protection in AWS.

## Former ECS architecture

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
  its bots run, so it runs once.
- **Task definition** (`ecs.tf`). This copies camelRun's: ARM64, `initProcessEnabled` (an init as PID 1 forwards
  signals and reaps v8-exec processes), no `user`, and Fargate's default capabilities. The entrypoint, agent-launcher,
  starts as root, runs the node as uid 1000 and each v8-exec as a uid of its own under its seccomp filter, and those
  default capabilities are what it needs. `stopTimeout` is 120 s, for the node's drain. Bots' SQLite files are under
  `/data`, on the task's 50 GiB of ephemeral storage. The environment is `PUBLIC_URL`, `S3_BUCKET`, `S3_PREFIX`,
  `AWS_REGION`, `TOKEN_KMS_KEY_ID`, `ISSUE_REPORT_TO`, `ISSUE_REPORT_FROM`, `DISCORD_SHARDS` and `var.app_env`, and
  `SES_CONFIGURATION_SET` with `mail_feedback_enabled` ([Former SES delivery](#former-ses-delivery)). Secrets are
  injected from Secrets Manager.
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

## Retained AWS secrets

The ECS task definitions wire each secret as an environment variable of the same name, from `camel-bots/<VARIABLE>`:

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

Terraform creates the entries for hand-set secrets. The generated values use write-only attributes.
`infra/secrets.sh status` checks AWS secret metadata without printing values. Some AWS entries still supply
the control-plane secret sync. See the [Worker secret runbook](../../docs/operations/manual-secrets.md) before
changing a retained source.

## Former camelRun tenant

The ECS deployment used the unbilled `camel-bots` tenant created on 2026-10-08. Local Node development
uses its own tenant. For current application models and credentials, see the production
[model settings](../../docs/operations/README.md#model-settings) and [Worker secret runbook](../../docs/operations/manual-secrets.md).

### camel-builder's definition and agents, per environment

The Node deployment's builder used camelRun keys per environment (`src/api/builder.ts`):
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

## Deploying

Production releases run through the [Worker Deploy workflow](../../docs/operations/README.md#deploys).
The former ECS deploy registered new task definitions from ECR images and waited for load balancer health,
smoke and gateway drain checks. ECS could roll an unhealthy service back independently of the other service.

### Incident on 2026-11-01

A Terraform apply deleted an ALB target group while the ECS deploy was between registering its task definition
and updating the services. The deploy failed with `InvalidParameterException: target group … does not exist`.
Main's code did not reach the fleet for about 80 minutes. Two orphan tasks per service stayed up with a
registration pointing at the deleted target group.

## Maintenance scripts

For routine production diagnostics and supported maintenance, use the [team ops MCP](../../docs/operations/observability.md).
The former ECS Exec route needs a running ECS task. The [reviewer wrapper](../reviewer.sh) is retained as the record
of that procedure. See [reviewer accounts](../../docs/operations/README.md#reviewer-accounts) for the current
provisioning gap.

## Alarms

The retained AWS alarms target the SNS topic `camel-bots-alerts` and its `alert_email` subscription. See the
[operations runbook](../../docs/operations/README.md#alerts-who-hears-what) for Worker alerts.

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

The three ALB alarms were intended to watch the serving load balancer (`local.ingress` in `alarms.tf`). Until
2026-11-01 they followed the load balancer the mTLS cutover had already emptied, so 5xx on the serving one went
unwatched (1,770 on 2026-10-24).

## Former SES delivery

The ECS nodes sent issue-report digests, owner notices, Get help emails and email codes through SES from
`camel-bots@mail.camelai.com`. The `camel-bots-mail` configuration set forwarded bounces and complaints to
support@camelai.com via SNS. `mail_feedback_enabled` wired the setting into ECS task definitions after the
subscription was confirmed. The retained SES identity `mail.camelai.com` belongs to camelRun.

Production Workers use Cloudflare Email Sending. For delivery errors, use [Worker logs](../../docs/operations/README.md#reading-the-logs).

## Historical AWS logs

| Log group | Configured retention |
|---|---|
| `/ecs/camel-bots` (streams `nodes/…`, `gateway/…`) | 30 days |
| `/aws/rds/instance/camel-bots/postgresql` | 30 days |
| `/aws/ecs/containerinsights/camel-bots/performance` | 1 day |

## Former ECS stack cost estimates (us-west-2, on-demand, before tax)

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
