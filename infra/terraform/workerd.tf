# Self-hosted workerd fleet (Phase 1; docs/operations/workerd-phase1.md): runs untrusted bot bundles inside
# workerd + QuickJS-NG WASM in private subnets behind an internal ALB, with zero public ingress and strict IAM
# isolation from camel-bots's secrets, snapshots, pictures, KMS keys, SES, and Postgres.
#
# Everything defaults safely to OFF / 0 running tasks so merging dark-ships with zero changes to live camel-bots
# until explicitly enabled via infra/apply.sh.

variable "workerd_count" {
  description = "Desired Fargate task count for the private workerd service, and the minimum autoscaling keeps. 0 keeps the fleet scaled down until enabled."
  type        = number
  default     = 0

  validation {
    condition     = var.workerd_count >= 0 && floor(var.workerd_count) == var.workerd_count
    error_message = "workerd_count must be a non-negative integer."
  }
}

variable "workerd_max_count" {
  description = "Maximum Fargate task count the workerd service scales out to on CPU; workerd_count is the minimum."
  type        = number
  default     = 12

  validation {
    condition     = var.workerd_max_count >= 0 && floor(var.workerd_max_count) == var.workerd_max_count
    error_message = "workerd_max_count must be a non-negative integer."
  }
}

variable "workerd_cpu_target" {
  description = "Average CPU utilization (percent) that autoscaling targets for the workerd service."
  type        = number
  default     = 50

  validation {
    condition     = var.workerd_cpu_target >= 10 && var.workerd_cpu_target <= 90
    error_message = "workerd_cpu_target must be between 10 and 90."
  }
}

variable "workerd_task_cpu" {
  description = "CPU units for each workerd Fargate task (ARM64)."
  type        = number
  default     = 1024
}

variable "workerd_task_memory" {
  description = "Memory (MiB) for each workerd Fargate task."
  type        = number
  default     = 2048
}

variable "workerd_image_tag" {
  description = "Initial image tag for the workerd task definition registered by Terraform. Deploys (infra/workerd-deploy.sh) register later revisions; the service ignores task_definition."
  type        = string
  default     = "bootstrap"
}

variable "workerd_mode" {
  description = "workerd runtime mode passed via WORKERD_MODE: \"single\" (local disk storage) or \"cluster\" (S3-backed peer cluster)."
  type        = string
  default     = "single"

  validation {
    condition     = contains(["single", "cluster"], var.workerd_mode)
    error_message = "workerd_mode must be \"single\" or \"cluster\"."
  }
}

variable "workerd_auth_token_version" {
  description = "Bump to generate a new random WORKERD_AUTH_TOKEN (apply, then roll both workerd and camel-bots)."
  type        = number
  default     = 1
}

variable "workerd_cluster_key_version" {
  description = "Bump to generate a new random 64-hex WORKERD_CLUSTER_KEY (apply, then roll workerd)."
  type        = number
  default     = 1
}

variable "workerd_enabled" {
  description = "Wire WORKERD_URL and WORKERD_AUTH_TOKEN into camel-bots and camel-bots-gateway. False leaves live tasks untouched."
  type        = bool
  default     = false
}

variable "workerd_exec_load_script" {
  description = "When workerd_enabled is true, route loadScript / bundleBot inspection to workerd (WORKERD_EXEC_LOAD_SCRIPT)."
  type        = bool
  default     = false
}

variable "workerd_exec_previews" {
  description = "When workerd_enabled is true, route test-channel preview runs to workerd (WORKERD_EXEC_PREVIEWS)."
  type        = bool
  default     = false
}

variable "workerd_exec_bots" {
  description = "When workerd_enabled is true, comma-separated bot IDs (or \"*\") routed to workerd for live execution (WORKERD_EXEC_BOTS). Empty omits the variable."
  type        = string
  default     = ""
}

variable "workerd_max_concurrent" {
  description = "When workerd_enabled is true, max concurrent workerd executions per camel-bots node (WORKERD_MAX_CONCURRENT)."
  type        = number
  default     = 128

  validation {
    condition     = var.workerd_max_concurrent >= 1 && floor(var.workerd_max_concurrent) == var.workerd_max_concurrent
    error_message = "workerd_max_concurrent must be a positive integer."
  }
}

locals {
  workerd_name           = "${var.name}-workerd"
  workerd_container_name = "workerd"
  workerd_port           = 8787
  workerd_cluster_port   = 7000
  workerd_image          = "${aws_ecr_repository.workerd.repository_url}:${var.workerd_image_tag}"
  workerd_url            = "http://${aws_lb.workerd.dns_name}:${local.workerd_port}"

  # Merged into camel-bots / camel-bots-gateway environment (ecs.tf); empty when workerd_enabled is false.
  workerd_app_environment = var.workerd_enabled ? merge(
    {
      WORKERD_URL              = local.workerd_url
      WORKERD_MAX_CONCURRENT   = tostring(var.workerd_max_concurrent)
      WORKERD_EXEC_LOAD_SCRIPT = var.workerd_exec_load_script ? "on" : "off"
      WORKERD_EXEC_PREVIEWS    = var.workerd_exec_previews ? "on" : "off"
    },
    trimspace(var.workerd_exec_bots) != "" ? { WORKERD_EXEC_BOTS = trimspace(var.workerd_exec_bots) } : {},
  ) : {}

  # Merged into camel-bots / camel-bots-gateway secrets (secrets.tf); empty when workerd_enabled is false.
  workerd_app_secrets = var.workerd_enabled ? {
    WORKERD_AUTH_TOKEN = aws_secretsmanager_secret.workerd_auth_token.arn
  } : {}
}

# --- ECR ---

resource "aws_ecr_repository" "workerd" {
  name                 = local.workerd_name
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "workerd" {
  repository = aws_ecr_repository.workerd.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 30 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 30 }
      action       = { type = "expire" }
    }]
  })
}

# --- Dedicated private S3 bucket ---

resource "random_id" "workerd" {
  byte_length = 8
}

resource "aws_s3_bucket" "workerd" {
  bucket = "${local.workerd_name}-${random_id.workerd.hex}"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_ownership_controls" "workerd" {
  bucket = aws_s3_bucket.workerd.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "workerd" {
  bucket                  = aws_s3_bucket.workerd.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "workerd" {
  bucket = aws_s3_bucket.workerd.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "workerd" {
  bucket = aws_s3_bucket.workerd.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "workerd" {
  bucket     = aws_s3_bucket.workerd.id
  depends_on = [aws_s3_bucket_versioning.workerd]

  rule {
    id     = "expire-noncurrent-versions"
    status = "Enabled"
    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 30
    }
    expiration {
      expired_object_delete_marker = true
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "aws_s3_bucket_policy" "workerd" {
  bucket = aws_s3_bucket.workerd.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.workerd.arn, "${aws_s3_bucket.workerd.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.workerd]
}

# --- Generated write-only auth token secret ---

resource "aws_secretsmanager_secret" "workerd_auth_token" {
  name        = "${var.secret_prefix}/WORKERD_AUTH_TOKEN"
  description = "Shared bearer token authenticating camel-bots nodes to the private workerd fleet (generated by Terraform)."

  lifecycle {
    prevent_destroy = true
  }
}

ephemeral "random_password" "workerd_auth_token" {
  length  = 64
  special = false
}

resource "aws_secretsmanager_secret_version" "workerd_auth_token" {
  secret_id                = aws_secretsmanager_secret.workerd_auth_token.id
  secret_string_wo         = ephemeral.random_password.workerd_auth_token.result
  secret_string_wo_version = var.workerd_auth_token_version
}

# --- Generated write-only 64-hex cluster key secret ---

resource "aws_secretsmanager_secret" "workerd_cluster_key" {
  name        = "${var.secret_prefix}/WORKERD_CLUSTER_KEY"
  description = "Shared 64-hex cluster key authenticating workerd peer-to-peer RPCs (generated by Terraform)."

  lifecycle {
    prevent_destroy = true
  }
}

ephemeral "random_bytes" "workerd_cluster_key" {
  length = 32
}

resource "aws_secretsmanager_secret_version" "workerd_cluster_key" {
  secret_id                = aws_secretsmanager_secret.workerd_cluster_key.id
  secret_string_wo         = ephemeral.random_bytes.workerd_cluster_key.hex
  secret_string_wo_version = var.workerd_cluster_key_version
}

# --- Dedicated least-privilege IAM roles ---
# Strict isolation: ZERO access to snapshots, pictures, kms.app_tokens, SES, RDS, or any camel-bots app secrets.

resource "aws_iam_role" "workerd_task_execution" {
  name               = "${local.workerd_name}-task-execution"
  description        = "camel-bots workerd ECS task execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "workerd_task_execution" {
  role       = aws_iam_role.workerd_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "workerd_task_execution_secrets" {
  name = "workerd-task-secrets"
  role = aws_iam_role.workerd_task_execution.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = "secretsmanager:GetSecretValue"
      Resource = [
        aws_secretsmanager_secret.workerd_auth_token.arn,
        aws_secretsmanager_secret.workerd_cluster_key.arn,
      ]
    }]
  })
}

resource "aws_iam_role" "workerd_task" {
  name               = "${local.workerd_name}-task"
  description        = "camel-bots workerd ECS task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "workerd_task" {
  name = "${local.workerd_name}-task"
  role = aws_iam_role.workerd_task.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "WorkerdObjects"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.workerd.arn}/*"
      },
      {
        Sid      = "WorkerdBucketList"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = aws_s3_bucket.workerd.arn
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

# --- Private networking & internal ALB (ZERO public ingress) ---

resource "aws_security_group" "workerd_alb" {
  name        = "${local.workerd_name}-alb"
  description = "Internal workerd ALB: TCP 8787 from camel-bots tasks only"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${local.workerd_name}-alb" }
}

resource "aws_vpc_security_group_ingress_rule" "workerd_alb_from_task" {
  security_group_id            = aws_security_group.workerd_alb.id
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = local.workerd_port
  to_port                      = local.workerd_port
  description                  = "camel-bots tasks"
}

resource "aws_vpc_security_group_egress_rule" "workerd_alb_to_workerd" {
  security_group_id            = aws_security_group.workerd_alb.id
  referenced_security_group_id = aws_security_group.workerd.id
  ip_protocol                  = "tcp"
  from_port                    = local.workerd_port
  to_port                      = local.workerd_port
  description                  = "workerd tasks"
}

resource "aws_security_group" "workerd" {
  name        = local.workerd_name
  description = "workerd tasks: 8787 from internal ALB and camel-bots tasks, 7000 from peers"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = local.workerd_name }
}

resource "aws_vpc_security_group_ingress_rule" "workerd_from_alb" {
  security_group_id            = aws_security_group.workerd.id
  referenced_security_group_id = aws_security_group.workerd_alb.id
  ip_protocol                  = "tcp"
  from_port                    = local.workerd_port
  to_port                      = local.workerd_port
  description                  = "workerd internal ALB"
}

resource "aws_vpc_security_group_ingress_rule" "workerd_from_task" {
  security_group_id            = aws_security_group.workerd.id
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = local.workerd_port
  to_port                      = local.workerd_port
  description                  = "camel-bots tasks"
}

resource "aws_vpc_security_group_ingress_rule" "workerd_cluster_peers" {
  security_group_id            = aws_security_group.workerd.id
  referenced_security_group_id = aws_security_group.workerd.id
  ip_protocol                  = "tcp"
  from_port                    = local.workerd_cluster_port
  to_port                      = local.workerd_cluster_port
  description                  = "workerd cluster peer-to-peer"
}

# S3 (gateway endpoint), ECR, CloudWatch Logs, and Secrets Manager from private subnets.
resource "aws_vpc_security_group_egress_rule" "workerd_all_ipv4" {
  security_group_id = aws_security_group.workerd.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_lb" "workerd" {
  name                       = local.workerd_name
  internal                   = true
  load_balancer_type         = "application"
  subnets                    = aws_subnet.private[*].id
  security_groups            = [aws_security_group.workerd_alb.id]
  idle_timeout               = 180
  drop_invalid_header_fields = true
  tags                       = { Name = local.workerd_name }
}

resource "aws_lb_target_group" "workerd" {
  name_prefix          = "wkrd-"
  target_type          = "ip"
  protocol             = "HTTP"
  port                 = local.workerd_port
  vpc_id               = aws_vpc.main.id
  deregistration_delay = 30

  health_check {
    path                = "/ready"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = { Name = local.workerd_name }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_lb_listener" "workerd" {
  load_balancer_arn = aws_lb.workerd.arn
  port              = local.workerd_port
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.workerd.arn
  }
}

# --- ECS log group, task definition & service ---

resource "aws_cloudwatch_log_group" "workerd" {
  name              = "/ecs/${local.workerd_name}"
  retention_in_days = 30
}

resource "aws_ecs_task_definition" "workerd" {
  family                   = local.workerd_name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.workerd_task_cpu
  memory                   = var.workerd_task_memory
  execution_role_arn       = aws_iam_role.workerd_task_execution.arn
  task_role_arn            = aws_iam_role.workerd_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  container_definitions = jsonencode([{
    name      = local.workerd_container_name
    image     = local.workerd_image
    essential = true
    portMappings = [
      { containerPort = local.workerd_port, protocol = "tcp" },
      { containerPort = local.workerd_cluster_port, protocol = "tcp" },
    ]
    environment = [
      { name = "PORT", value = tostring(local.workerd_port) },
      { name = "AWS_REGION", value = var.region },
      { name = "WORKERD_MODE", value = var.workerd_mode },
      { name = "WORKERD_S3_BUCKET", value = aws_s3_bucket.workerd.id },
      { name = "WORKERD_CLUSTER_BUCKET", value = "s3://${aws_s3_bucket.workerd.id}/prod" },
    ]
    secrets = [
      { name = "WORKERD_AUTH_TOKEN", valueFrom = aws_secretsmanager_secret.workerd_auth_token.arn },
      { name = "WORKERD_CLUSTER_KEY", valueFrom = aws_secretsmanager_secret.workerd_cluster_key.arn },
    ]
    stopTimeout     = 60
    linuxParameters = { initProcessEnabled = true }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.workerd.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "workerd"
        mode                  = "non-blocking"
        max-buffer-size       = "25m"
      }
    }
  }])
}

resource "aws_ecs_service" "workerd" {
  name                   = local.workerd_name
  cluster                = aws_ecs_cluster.main.id
  task_definition        = aws_ecs_task_definition.workerd.arn
  desired_count          = var.workerd_count
  launch_type            = "FARGATE"
  platform_version       = "LATEST"
  enable_execute_command = true
  propagate_tags         = "SERVICE"

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 30
  availability_zone_rebalancing      = "ENABLED"

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    assign_public_ip = false
    security_groups  = [aws_security_group.workerd.id]
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.workerd.arn
    container_name   = local.workerd_container_name
    container_port   = local.workerd_port
  }

  depends_on = [
    aws_lb_listener.workerd,
    aws_iam_role_policy.workerd_task_execution_secrets,
    aws_secretsmanager_secret_version.workerd_auth_token,
    aws_secretsmanager_secret_version.workerd_cluster_key,
  ]

  lifecycle {
    # Deploys (infra/workerd-deploy.sh) roll new task definition revisions.
    ignore_changes = [task_definition]
  }
}

# --- ECS Application Auto Scaling (CPU target tracking) ---

resource "aws_appautoscaling_target" "workerd" {
  count              = var.workerd_count > 0 ? 1 : 0
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.workerd.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.workerd_count
  max_capacity       = max(var.workerd_count, var.workerd_max_count)
}

resource "aws_appautoscaling_policy" "workerd_cpu" {
  count              = var.workerd_count > 0 ? 1 : 0
  name               = "${local.workerd_name}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.workerd[0].service_namespace
  resource_id        = aws_appautoscaling_target.workerd[0].resource_id
  scalable_dimension = aws_appautoscaling_target.workerd[0].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value = var.workerd_cpu_target
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
    scale_out_cooldown = 60
    scale_in_cooldown  = 300
  }
}
