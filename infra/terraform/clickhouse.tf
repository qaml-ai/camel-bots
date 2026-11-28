# Self-hosted single-node ClickHouse for analytics/telemetry (Phase 1A): runs ARM64 Fargate in private subnets on
# the existing camel-bots ECS cluster, with multi-AZ encrypted EFS persistence at /var/lib/clickhouse, a dedicated
# private S3 bucket for BACKUP TO S3 / cold MergeTree parts, and AWS Cloud Map private DNS
# (clickhouse.camel-bots.internal:8123) for <1 ms VPC-internal access at ~$0.50/mo with $0 NAT egress.
#
# Why EFS instead of Fargate managed EBS?
# Fargate EBS volumes are AZ-pinned and ephemeral to a task's lifecycle (deleted when a task stops or redeploys).
# EFS is natively multi-AZ, survives task restarts/deploys/AZ failovers automatically, supports encryption at rest
# and in transit (TLS + IAM Access Point), and requires zero manual AZ pinning. Single-node safety is enforced via
# desired_count in {0, 1} and deployment min/max 0%/100% so two tasks never concurrently open /var/lib/clickhouse.
#
# Everything defaults safely to OFF (clickhouse_desired_count = 0, clickhouse_enabled = false) so merging
# dark-ships with zero changes to live camel-bots or camel-bots-gateway until explicitly enabled.

variable "clickhouse_enabled" {
  description = "Wire CLICKHOUSE_URL, CLICKHOUSE_DATABASE, CLICKHOUSE_USER, and CLICKHOUSE_PASSWORD into camel-bots and camel-bots-gateway. False leaves live tasks untouched."
  type        = bool
  default     = false
}

variable "clickhouse_desired_count" {
  description = "Desired Fargate task count for the single-node ClickHouse service (0 or 1). 0 keeps ClickHouse scaled down until enabled."
  type        = number
  default     = 0

  validation {
    condition     = var.clickhouse_desired_count == 0 || var.clickhouse_desired_count == 1
    error_message = "clickhouse_desired_count must be 0 or 1 (single-node ClickHouse backed by shared EFS)."
  }
}

variable "clickhouse_task_cpu" {
  description = "CPU units for the ClickHouse Fargate task (ARM64 Graviton)."
  type        = number
  default     = 2048
}

variable "clickhouse_task_memory" {
  description = "Memory (MiB) for the ClickHouse Fargate task."
  type        = number
  default     = 4096
}

variable "clickhouse_image" {
  description = "Pinned ARM64-capable ClickHouse container image (Docker Hub LTS or account ECR mirror/pull-through cache)."
  type        = string
  default     = "clickhouse/clickhouse-server:24.8-alpine"

  validation {
    condition     = length(trimspace(var.clickhouse_image)) > 0 && !endswith(trimspace(var.clickhouse_image), ":latest")
    error_message = "clickhouse_image must be non-empty and pinned to an explicit tag or digest (not :latest)."
  }
}

variable "clickhouse_database" {
  description = "Default ClickHouse database name created on boot and targeted by camel-bots."
  type        = string
  default     = "camel_bots"

  validation {
    condition     = can(regex("^[a-zA-Z_][a-zA-Z0-9_]{0,63}$", var.clickhouse_database))
    error_message = "clickhouse_database must be a valid SQL identifier (letters, digits, underscores)."
  }
}

variable "clickhouse_user" {
  description = "ClickHouse HTTP username configured on boot and used by camel-bots."
  type        = string
  default     = "camel_bots"

  validation {
    condition     = can(regex("^[a-zA-Z_][a-zA-Z0-9_]{0,63}$", var.clickhouse_user))
    error_message = "clickhouse_user must be a valid identifier (letters, digits, underscores)."
  }
}

variable "clickhouse_password_version" {
  description = "Bump to generate a new random CLICKHOUSE_PASSWORD (apply, then roll ClickHouse and camel-bots)."
  type        = number
  default     = 1
}

variable "clickhouse_reads_enabled" {
  description = "Enable ClickHouse OLAP read cutover (CLICKHOUSE_READS=true) on camel-bots and camel-bots-gateway once backfill --verify passes. Only takes effect when clickhouse_enabled = true."
  type        = bool
  default     = false
}

variable "pg_bot_events_retention_days" {
  description = "Bounded Postgres bot_events retention window in days (0 disables pruning; otherwise must be an integer >= 7). Only takes effect when clickhouse_enabled = true."
  type        = number
  default     = 0

  validation {
    condition     = var.pg_bot_events_retention_days == 0 || (var.pg_bot_events_retention_days >= 7 && floor(var.pg_bot_events_retention_days) == var.pg_bot_events_retention_days)
    error_message = "pg_bot_events_retention_days must be 0 (disabled) or an integer >= 7."
  }
}

locals {
  clickhouse_name           = "${var.name}-clickhouse"
  clickhouse_container_name = "clickhouse"
  clickhouse_http_port      = 8123
  clickhouse_namespace_name = "${var.name}.internal"
  clickhouse_hostname       = "clickhouse.${local.clickhouse_namespace_name}"
  clickhouse_url            = "http://${local.clickhouse_hostname}:${local.clickhouse_http_port}"

  # Merged into camel-bots / camel-bots-gateway environment (ecs.tf); empty when clickhouse_enabled is false.
  clickhouse_app_environment = var.clickhouse_enabled ? merge(
    {
      CLICKHOUSE_URL      = local.clickhouse_url
      CLICKHOUSE_DATABASE = var.clickhouse_database
      CLICKHOUSE_USER     = var.clickhouse_user
    },
    var.clickhouse_reads_enabled ? { CLICKHOUSE_READS = "true" } : {},
    var.pg_bot_events_retention_days >= 7 ? { PG_BOT_EVENTS_RETENTION_DAYS = tostring(var.pg_bot_events_retention_days) } : {},
  ) : {}

  # Merged into camel-bots / camel-bots-gateway secrets (secrets.tf); empty when clickhouse_enabled is false.
  clickhouse_app_secrets = var.clickhouse_enabled ? {
    CLICKHOUSE_PASSWORD = aws_secretsmanager_secret.clickhouse_password.arn
  } : {}
}

# --- Generated write-only password secret ---

resource "aws_secretsmanager_secret" "clickhouse_password" {
  name        = "${var.secret_prefix}/CLICKHOUSE_PASSWORD"
  description = "Password authenticating camel-bots nodes to the private ClickHouse service (generated by Terraform)."

  lifecycle {
    prevent_destroy = true
  }
}

ephemeral "random_password" "clickhouse_password" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret_version" "clickhouse_password" {
  secret_id                = aws_secretsmanager_secret.clickhouse_password.id
  secret_string_wo         = ephemeral.random_password.clickhouse_password.result
  secret_string_wo_version = var.clickhouse_password_version
}

# --- Encrypted multi-AZ EFS persistent storage (/var/lib/clickhouse) ---

resource "aws_efs_file_system" "clickhouse" {
  creation_token = "${local.clickhouse_name}-data"
  encrypted      = true

  lifecycle_policy {
    transition_to_ia = "AFTER_30_DAYS"
  }

  tags = { Name = local.clickhouse_name }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_security_group" "clickhouse_efs" {
  name        = "${local.clickhouse_name}-efs"
  description = "ClickHouse EFS: NFS TCP 2049 from ClickHouse ECS task only"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${local.clickhouse_name}-efs" }
}

resource "aws_vpc_security_group_ingress_rule" "clickhouse_efs_from_clickhouse" {
  security_group_id            = aws_security_group.clickhouse_efs.id
  referenced_security_group_id = aws_security_group.clickhouse.id
  ip_protocol                  = "tcp"
  from_port                    = 2049
  to_port                      = 2049
  description                  = "ClickHouse ECS task NFS"
}

resource "aws_efs_mount_target" "clickhouse" {
  count           = length(aws_subnet.private)
  file_system_id  = aws_efs_file_system.clickhouse.id
  subnet_id       = aws_subnet.private[count.index].id
  security_groups = [aws_security_group.clickhouse_efs.id]
}

resource "aws_efs_access_point" "clickhouse" {
  file_system_id = aws_efs_file_system.clickhouse.id

  # clickhouse/clickhouse-server:24.8-alpine runs clickhouse as uid/gid 101.
  posix_user {
    uid = 101
    gid = 101
  }

  root_directory {
    path = "/clickhouse"
    creation_info {
      owner_uid   = 101
      owner_gid   = 101
      permissions = "0750"
    }
  }

  tags = { Name = local.clickhouse_name }
}

# --- Dedicated private S3 bucket for BACKUP TO S3 / cold MergeTree parts ---

resource "random_id" "clickhouse_backups" {
  byte_length = 8
}

resource "aws_s3_bucket" "clickhouse_backups" {
  bucket = "${local.clickhouse_name}-backups-${random_id.clickhouse_backups.hex}"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_ownership_controls" "clickhouse_backups" {
  bucket = aws_s3_bucket.clickhouse_backups.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "clickhouse_backups" {
  bucket                  = aws_s3_bucket.clickhouse_backups.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "clickhouse_backups" {
  bucket = aws_s3_bucket.clickhouse_backups.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "clickhouse_backups" {
  bucket = aws_s3_bucket.clickhouse_backups.id

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "aws_s3_bucket_policy" "clickhouse_backups" {
  bucket = aws_s3_bucket.clickhouse_backups.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.clickhouse_backups.arn, "${aws_s3_bucket.clickhouse_backups.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.clickhouse_backups]
}

# --- AWS Cloud Map private DNS (clickhouse.camel-bots.internal:8123) ---

resource "aws_service_discovery_private_dns_namespace" "internal" {
  name        = local.clickhouse_namespace_name
  description = "Private VPC service discovery namespace for ${var.name} internal services."
  vpc         = aws_vpc.main.id
  tags        = { Name = local.clickhouse_namespace_name }
}

resource "aws_service_discovery_service" "clickhouse" {
  name = "clickhouse"

  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.internal.id

    dns_records {
      ttl  = 10
      type = "A"
    }

    routing_policy = "MULTIVALUE"
  }

  tags = { Name = local.clickhouse_name }
}

# --- Dedicated least-privilege IAM roles ---
# Strict isolation: ZERO access to snapshots, pictures, workerd, kms.app_tokens, SES, RDS, or camel-bots app secrets.

resource "aws_iam_role" "clickhouse_task_execution" {
  name               = "${local.clickhouse_name}-task-execution"
  description        = "camel-bots ClickHouse ECS task execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "clickhouse_task_execution" {
  role       = aws_iam_role.clickhouse_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "clickhouse_task_execution_secrets" {
  name = "clickhouse-task-secrets"
  role = aws_iam_role.clickhouse_task_execution.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ClickHousePasswordSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = aws_secretsmanager_secret.clickhouse_password.arn
      },
      {
        Sid    = "EcrPullThroughCache"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:BatchImportUpstreamImage",
          "ecr:CreateRepository",
          "ecr:GetDownloadUrlForLayer",
        ]
        Resource = "arn:aws:ecr:${var.region}:${var.account_id}:repository/${aws_ecr_pull_through_cache_rule.ecr_public.ecr_repository_prefix}/*"
      },
    ]
  })
}

resource "aws_iam_role" "clickhouse_task" {
  name               = "${local.clickhouse_name}-task"
  description        = "camel-bots ClickHouse ECS task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "clickhouse_task" {
  name = "${local.clickhouse_name}-task"
  role = aws_iam_role.clickhouse_task.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ClickHouseBackupObjects"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.clickhouse_backups.arn}/*"
      },
      {
        Sid      = "ClickHouseBackupBucketList"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = aws_s3_bucket.clickhouse_backups.arn
      },
      {
        Sid      = "ClickHouseEfsMount"
        Effect   = "Allow"
        Action   = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource = aws_efs_file_system.clickhouse.arn
        Condition = {
          StringEquals = {
            "elasticfilesystem:AccessPointArn" = aws_efs_access_point.clickhouse.arn
          }
        }
      },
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
    ]
  })
}

# --- Private networking (ZERO public ingress) ---
# Both camel-bots and camel-bots-gateway tasks share aws_security_group.task (ecs.tf).

resource "aws_security_group" "clickhouse" {
  name        = local.clickhouse_name
  description = "ClickHouse ECS task: HTTP TCP 8123 from camel-bots and camel-bots-gateway tasks only"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = local.clickhouse_name }
}

resource "aws_vpc_security_group_ingress_rule" "clickhouse_from_task" {
  security_group_id            = aws_security_group.clickhouse.id
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = local.clickhouse_http_port
  to_port                      = local.clickhouse_http_port
  description                  = "camel-bots and camel-bots-gateway tasks"
}

# EFS NFS (2049), S3 gateway endpoint, image pulls, CloudWatch Logs, and Secrets Manager.
resource "aws_vpc_security_group_egress_rule" "clickhouse_all_ipv4" {
  security_group_id = aws_security_group.clickhouse.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# --- ECS log group, task definition & service ---

resource "aws_cloudwatch_log_group" "clickhouse" {
  name              = "/ecs/${local.clickhouse_name}"
  retention_in_days = 30
}

resource "aws_ecs_task_definition" "clickhouse" {
  family                   = local.clickhouse_name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.clickhouse_task_cpu
  memory                   = var.clickhouse_task_memory
  execution_role_arn       = aws_iam_role.clickhouse_task_execution.arn
  task_role_arn            = aws_iam_role.clickhouse_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  volume {
    name = "clickhouse-data"

    efs_volume_configuration {
      file_system_id     = aws_efs_file_system.clickhouse.id
      transit_encryption = "ENABLED"

      authorization_config {
        access_point_id = aws_efs_access_point.clickhouse.id
        iam             = "ENABLED"
      }
    }
  }

  container_definitions = jsonencode([{
    name      = local.clickhouse_container_name
    image     = var.clickhouse_image
    essential = true
    user      = "101:101"
    portMappings = [
      { containerPort = local.clickhouse_http_port, protocol = "tcp" },
    ]
    mountPoints = [
      {
        sourceVolume  = "clickhouse-data"
        containerPath = "/var/lib/clickhouse"
        readOnly      = false
      },
    ]
    environment = [
      { name = "CLICKHOUSE_DB", value = var.clickhouse_database },
      { name = "CLICKHOUSE_USER", value = var.clickhouse_user },
      { name = "CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT", value = "1" },
      { name = "CLICKHOUSE_DO_NOT_CHOWN", value = "1" },
      { name = "CLICKHOUSE_BACKUPS_BUCKET", value = aws_s3_bucket.clickhouse_backups.id },
      { name = "AWS_REGION", value = var.region },
    ]
    secrets = [
      { name = "CLICKHOUSE_PASSWORD", valueFrom = aws_secretsmanager_secret.clickhouse_password.arn },
    ]
    ulimits = [
      { name = "nofile", softLimit = 262144, hardLimit = 262144 },
    ]
    healthCheck = {
      command     = ["CMD-SHELL", "wget -qO- http://127.0.0.1:8123/ping | grep -q Ok || exit 1"]
      interval    = 15
      timeout     = 5
      retries     = 3
      startPeriod = 30
    }
    stopTimeout     = 60
    linuxParameters = { initProcessEnabled = true }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.clickhouse.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "clickhouse"
        mode                  = "non-blocking"
        max-buffer-size       = "25m"
      }
    }
  }])
}

resource "aws_ecs_service" "clickhouse" {
  name                   = local.clickhouse_name
  cluster                = aws_ecs_cluster.main.id
  task_definition        = aws_ecs_task_definition.clickhouse.arn
  desired_count          = var.clickhouse_desired_count
  launch_type            = "FARGATE"
  platform_version       = "LATEST"
  enable_execute_command = true
  propagate_tags         = "SERVICE"

  # Single-node EFS safety: stop the old task before starting a replacement so two ClickHouse processes never
  # concurrently lock /var/lib/clickhouse.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    assign_public_ip = false
    security_groups  = [aws_security_group.clickhouse.id]
  }

  service_registries {
    registry_arn = aws_service_discovery_service.clickhouse.arn
  }

  depends_on = [
    aws_efs_mount_target.clickhouse,
    aws_efs_access_point.clickhouse,
    aws_iam_role_policy.clickhouse_task_execution_secrets,
    aws_iam_role_policy.clickhouse_task,
    aws_secretsmanager_secret_version.clickhouse_password,
  ]
}
