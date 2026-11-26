# The nodes, as Fargate tasks behind the ALB (alb.tf), in two services that differ in DISCORD_SHARDS and size:
#
# - `camel-bots` (node_count tasks, autoscaled: autoscaling.tf): DISCORD_SHARDS=none. Interactions, the web app, bots,
#   internal forwarding.
# - `camel-bots-gateway` (gateway_count tasks): nodes that also hold the Discord gateway connections. With
#   DISCORD_SHARDS=leased (gateway_shards), each task runs its share of the shared app's shards and of the own apps'
#   connections, by lease in Postgres; a task that drains hands its share to the others resumably, and a dead task's
#   is taken over once its heartbeat expires (docs/operations/gateway-leases.md). With "all", one task runs everything.
#   While old and new tasks overlap in a deploy, a connection may be open on both: every event is still run once (its
#   inbox key, event_inbox).
#
# Each service spreads its tasks over both AZs (the private subnets; availability_zone_rebalancing moves them back after
# an AZ recovers). Deploys start the new tasks before stopping the old ones (100% / 200%), and the circuit breaker rolls
# back a revision whose tasks don't become healthy. A replaced task is deregistered (deregistration_delay, alb.tf),
# then SIGTERMed: it drains (finishes events, hands its connections and bots off), and SIGKILL follows only after
# stopTimeout.
#
# Both register in the same target group and are full nodes: any of them may own any bot. Terraform registers the
# first task definition revisions (image_tag); deploys register later ones and roll the services, so the services
# ignore task_definition. See README.md, "Deploying".

locals {
  app_port       = 8080
  container_name = "camel-bots"
  cluster_name   = var.name
  image          = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"

  services = {
    nodes   = { name = var.name, family = var.name, shards = "none", count = var.node_count, cpu = var.task_cpu, memory = var.task_memory }
    gateway = { name = "${var.name}-gateway", family = "${var.name}-gateway", shards = var.gateway_shards, count = var.gateway_count, cpu = var.gateway_task_cpu, memory = var.gateway_task_memory }
  }

  app_environment = merge(var.app_env, local.mail_environment, local.triage_environment, local.workerd_app_environment, local.clickhouse_app_environment, {
    PUBLIC_URL = "https://${var.hostname}"
    # The builder's tools accept agents' identity tokens for these too (an agent on an older definition revision).
    PUBLIC_ALIASES       = join(",", [for alias in var.aliases : "https://${alias}"])
    S3_BUCKET            = aws_s3_bucket.snapshots.id
    S3_PREFIX            = local.snapshot_prefix
    PAGES_PICTURE_BUCKET = var.r2_pictures_enabled ? var.r2_pictures_bucket : aws_s3_bucket.pictures.id
    AWS_REGION           = var.region
    # INTERNAL_URL is not set: each node takes its task's private IPv4 from the ECS metadata endpoint at startup
    # (src/app/main.ts), and peers reach it there on app_port (the task security group admits itself).
    },
    # Seals bring-your-own Discord apps' bot tokens & bot secrets (kms.tf); disable once migrated to TOKEN_ENCRYPTION_KEY.
    var.kms_vault_enabled ? { TOKEN_KMS_KEY_ID = aws_kms_key.app_tokens.arn } : {},
    # Switch PagePictures bucket from AWS S3 to Cloudflare R2 (reuses R2 credentials from r2_object_store_enabled).
    var.r2_pictures_enabled ? {
      PAGES_PICTURE_ENDPOINT = var.r2_object_store_endpoint
      PAGES_PICTURE_REGION   = "auto"
    } : {},
    # Override CF_WORKERD_SHARDS without editing variables.tf (e.g. "*" for 100% Cloudflare DO cutover).
    var.cf_workerd_shards != "" ? { CF_WORKERD_SHARDS = var.cf_workerd_shards } : {},
    var.bot_journey_enabled ? {
      BOT_JOURNEY_ENABLED   = "true"
      BOT_JOURNEY_SALES_URL = "https://camelai.com"
    } : { BOT_JOURNEY_ENABLED = "false" },
    # Postgres through RDS Proxy (rds-proxy.tf): the host the node connects to instead of DATABASE_URL's.
    var.database_use_proxy ? { DATABASE_HOST = aws_db_proxy.main.endpoint } : {},
    # Stop writing bot_versions inline blobs (script, source_map, pages) to Postgres once all nodes read blob_key from S3.
    var.bot_versions_s3_only ? { BOT_VERSIONS_S3_ONLY = "true" } : {},
    # Switch S3ObjectStore from AWS S3 to Cloudflare R2 (camel-bots-blobs).
    var.r2_object_store_enabled ? {
      OBJECT_STORE_ENDPOINT = var.r2_object_store_endpoint
      OBJECT_STORE_BUCKET   = var.r2_object_store_bucket
      OBJECT_STORE_REGION   = "auto"
      OBJECT_STORE_PREFIX   = local.snapshot_prefix
    } : {},
    # Switch OLAP reads from ClickHouse to Cloudflare Workers Analytics Engine.
    var.cf_analytics_reads_enabled ? {
      CF_ANALYTICS_READS      = "true"
      CF_ANALYTICS_ACCOUNT_ID = var.cf_analytics_account_id
    } : {},
    # Switch outbound email from AWS SES to Cloudflare Email Sending (mail.camelai.com).
    var.cf_email_sending_enabled ? {
      CF_EMAIL_SENDING = "true"
    } : {},
  )
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/ecs/${var.name}"
  retention_in_days = 30
}

# Container Insights performance events (metrics only). ECS would create the group with 1-day retention anyway.
resource "aws_cloudwatch_log_group" "container_insights" {
  name              = "/aws/ecs/containerinsights/${local.cluster_name}/performance"
  retention_in_days = 1
}

resource "aws_ecs_cluster" "main" {
  name = local.cluster_name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  depends_on = [aws_cloudwatch_log_group.container_insights]
}

# --- IAM ---

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:ecs:${var.region}:${var.account_id}:*"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
  }
}

# Used by ECS itself: pull the image, write logs, and read the secrets it injects.
resource "aws_iam_role" "task_execution" {
  name               = "${var.name}-task-execution"
  description        = "camel-bots ECS task execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "task_execution" {
  role       = aws_iam_role.task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "task_execution_secrets" {
  name = "task-secrets"
  role = aws_iam_role.task_execution.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = values(local.task_secrets)
    }]
  })
}

# Used by the node: snapshots and pictures in S3, BYO apps' tokens in KMS, issue reports' email in SES, and ECS Exec.
resource "aws_iam_role" "task" {
  name               = "${var.name}-task"
  description        = "camel-bots ECS task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "task" {
  name = "camel-bots-task"
  role = aws_iam_role.task.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.snapshot_statements, local.picture_statements, local.app_token_statements, local.mail_statements, local.triage_alarm_statements, [
      {
        Sid    = "EcsExec"
        Effect = "Allow"
        Action = [
          "ssmmessages:CreateControlChannel",
          "ssmmessages:CreateDataChannel",
          "ssmmessages:OpenControlChannel",
          "ssmmessages:OpenDataChannel",
        ]
        Resource = "*"
      },
    ])
  })
}

# --- Network ---

resource "aws_security_group" "task" {
  name        = "${var.name}-task"
  description = "camel-bots nodes: 8080 from the ALB and from each other"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${var.name}-task" }
}

resource "aws_vpc_security_group_ingress_rule" "task_from_alb" {
  security_group_id            = aws_security_group.task.id
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = local.app_port
  to_port                      = local.app_port
  description                  = "ALB"
}

# Node-to-node forwarding (/internal/*) to the node that owns a bot.
resource "aws_vpc_security_group_ingress_rule" "task_from_task" {
  security_group_id            = aws_security_group.task.id
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = local.app_port
  to_port                      = local.app_port
  description                  = "camel-bots nodes"
}

# Discord, camelRun, S3, ECR, Secrets Manager, Postgres.
resource "aws_vpc_security_group_egress_rule" "task_all_ipv4" {
  security_group_id = aws_security_group.task.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# --- Task definitions and services ---

resource "aws_ecs_task_definition" "app" {
  for_each                 = local.services
  family                   = each.value.family
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  # The bots' SQLite files (DATA_DIR=/data) live on the task's disk; snapshots make them durable.
  ephemeral_storage {
    size_in_gib = var.ephemeral_storage_gib
  }

  container_definitions = jsonencode([{
    name         = local.container_name
    image        = local.image
    essential    = true
    portMappings = [{ containerPort = local.app_port, protocol = "tcp" }]
    environment = [for name, value in merge(local.app_environment, { DISCORD_SHARDS = each.value.shards }) :
    { name = name, value = value }]
    secrets = [for name in sort(keys(local.task_secrets)) : { name = name, valueFrom = local.task_secrets[name] }]
    # SIGTERM starts the node's drain (finish events, snapshot and release bots); SIGKILL follows after this. A ceiling,
    # not a wait: drains take 0.4-12 s (measured 2026-10-17), and a handler may run 120 s (EVENT_LIMITS.max.wallMs).
    stopTimeout = 120
    # As camelRun's: an init as PID 1 forwards signals and reaps v8-exec processes. The entrypoint (agent-launcher)
    # starts as root and needs Fargate's default SETUID, SETGID, CHOWN and KILL capabilities to run the node and each
    # v8-exec as uids of their own, with its seccomp filter: set no `user` here and drop none of those.
    linuxParameters = { initProcessEnabled = true }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.app.name
        awslogs-region        = var.region
        awslogs-stream-prefix = each.key
        mode                  = "non-blocking"
        max-buffer-size       = "25m"
      }
    }
  }])
}

resource "aws_ecs_service" "app" {
  for_each               = local.services
  name                   = each.value.name
  cluster                = aws_ecs_cluster.main.id
  task_definition        = aws_ecs_task_definition.app[each.key].arn
  desired_count          = each.value.count
  launch_type            = "FARGATE"
  platform_version       = "LATEST"
  enable_execute_command = true
  propagate_tags         = "SERVICE"

  # Start-before-stop for both, the gateway included, rolled back by the circuit breaker (see the top of this file).
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 60
  availability_zone_rebalancing      = "ENABLED"

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    assign_public_ip = false
    security_groups  = [aws_security_group.task.id]
  }

  # One target group. Dropping the original's is what rolls both services in this stage (origin-mtls.md).
  load_balancer {
    target_group_arn = aws_lb_target_group.origin_mtls_parallel.arn
    container_name   = local.container_name
    container_port   = local.app_port
  }

  depends_on = [aws_lb_listener.origin_mtls_parallel, aws_iam_role_policy.task_execution_secrets]

  lifecycle {
    # Deploys roll new task definition revisions.
    ignore_changes = [task_definition]
  }
}
