# All cloud calls are mocked; these plans never touch AWS, Cloudflare, or production state.
mock_provider "aws" {
  mock_resource "aws_lb" {
    defaults = {
      arn        = "arn:aws:elasticloadbalancing:us-west-2:904534089871:loadbalancer/app/test/1234567890123456"
      arn_suffix = "app/test/1234567890123456"
      dns_name   = "internal-camel-bots-workerd-1234567890.us-west-2.elb.amazonaws.com"
    }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-west-2:904534089871:listener/app/test/1234567890123456/1234567890123456" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = {
      arn        = "arn:aws:elasticloadbalancing:us-west-2:904534089871:targetgroup/test/1234567890123456"
      arn_suffix = "targetgroup/test/1234567890123456"
    }
  }
  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-west-2:904534089871:certificate/12345678-1234-1234-1234-123456789012"
      domain_validation_options = [
        { domain_name = "bots.camelai.com", resource_record_name = "_test.bots.camelai.com.", resource_record_type = "CNAME", resource_record_value = "_test.acm-validations.aws." },
        { domain_name = "bots-next.camelai.com", resource_record_name = "_test.bots-next.camelai.com.", resource_record_type = "CNAME", resource_record_value = "_test.acm-validations.aws." },
        { domain_name = "origin-mtls-bots.camelai.com", resource_record_name = "_test.origin-mtls-bots.camelai.com.", resource_record_type = "CNAME", resource_record_value = "_test.acm-validations.aws." },
      ]
    }
  }
  mock_resource "aws_lb_trust_store" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-west-2:904534089871:truststore/test/1234567890123456" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:us-west-2:904534089871:camel-bots-test" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-west-2:904534089871:secret:camel-bots/test-AAAAAA" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::904534089871:role/camel-bots-test" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:us-west-2:904534089871:key/12345678-1234-1234-1234-123456789012" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::camel-bots-other-test" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = {
      arn            = "arn:aws:ecr:us-west-2:904534089871:repository/camel-bots"
      repository_url = "904534089871.dkr.ecr.us-west-2.amazonaws.com/camel-bots"
    }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-west-2:904534089871:task-definition/camel-bots-test:1" }
  }
  mock_resource "aws_db_proxy_default_target_group" {
    defaults = { name = "default" }
  }
  mock_data "aws_subnets" { defaults = { ids = ["subnet-11111111", "subnet-22222222"] } }
  mock_data "aws_elb_service_account" { defaults = { arn = "arn:aws:iam::797873946194:root" } }
  mock_data "aws_iam_openid_connect_provider" { defaults = { arn = "arn:aws:iam::904534089871:oidc-provider/token.actions.githubusercontent.com" } }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"ecs-tasks.amazonaws.com\"},\"Action\":\"sts:AssumeRole\"}]}"
    }
  }
}

mock_provider "cloudflare" {
  mock_data "cloudflare_ip_ranges" {
    defaults = { ipv4_cidrs = ["173.245.48.0/20"] }
  }
}

mock_provider "random" {
  mock_resource "random_id" {
    defaults = { hex = "0123456789abcdef" }
  }
}

override_resource {
  target = aws_s3_bucket.workerd
  values = {
    id  = "camel-bots-workerd-0123456789abcdef"
    arn = "arn:aws:s3:::camel-bots-workerd-0123456789abcdef"
  }
}

override_resource {
  target = aws_s3_bucket.snapshots
  values = {
    id  = "camel-bots-snapshots-904534089871"
    arn = "arn:aws:s3:::camel-bots-snapshots-904534089871"
  }
}

override_resource {
  target = aws_s3_bucket.pictures
  values = {
    id  = "camel-bots-pictures-0123456789abcdef"
    arn = "arn:aws:s3:::camel-bots-pictures-0123456789abcdef"
  }
}

override_resource {
  target = aws_secretsmanager_secret.workerd_auth_token
  values = {
    id  = "arn:aws:secretsmanager:us-west-2:904534089871:secret:camel-bots/WORKERD_AUTH_TOKEN-WkRd01"
    arn = "arn:aws:secretsmanager:us-west-2:904534089871:secret:camel-bots/WORKERD_AUTH_TOKEN-WkRd01"
  }
}

override_resource {
  target = aws_secretsmanager_secret.workerd_cluster_key
  values = {
    id  = "arn:aws:secretsmanager:us-west-2:904534089871:secret:camel-bots/WORKERD_CLUSTER_KEY-WkRd02"
    arn = "arn:aws:secretsmanager:us-west-2:904534089871:secret:camel-bots/WORKERD_CLUSTER_KEY-WkRd02"
  }
}

override_resource {
  target = aws_ecr_repository.workerd
  values = {
    arn            = "arn:aws:ecr:us-west-2:904534089871:repository/camel-bots-workerd"
    repository_url = "904534089871.dkr.ecr.us-west-2.amazonaws.com/camel-bots-workerd"
  }
}

override_resource {
  target = aws_iam_role.workerd_task
  values = {
    arn = "arn:aws:iam::904534089871:role/camel-bots-workerd-task"
  }
}

override_resource {
  target = aws_iam_role.workerd_task_execution
  values = {
    arn = "arn:aws:iam::904534089871:role/camel-bots-workerd-task-execution"
  }
}

override_resource {
  target = aws_security_group.task
  values = { id = "sg-camel-bots-task" }
}

override_resource {
  target = aws_security_group.workerd_alb
  values = { id = "sg-camel-bots-workerd-alb" }
}

override_resource {
  target = aws_security_group.workerd
  values = { id = "sg-camel-bots-workerd" }
}

variables {
  origin_mtls_ca_bucket  = "test-origin-ca"
  origin_mtls_ca_key     = "origin-ca.pem"
  origin_mtls_ca_version = "v1"
}

run "default_dark_ship_safe" {
  command = plan

  # Fleet defaults safely to 0 tasks on ARM64 Fargate with private networking (and no autoscaling target).
  assert {
    condition     = aws_ecs_service.workerd.desired_count == 0
    error_message = "workerd_count must default to 0 for safe dark-shipping."
  }
  assert {
    condition     = length(aws_appautoscaling_target.workerd) == 0 && length(aws_appautoscaling_policy.workerd_cpu) == 0
    error_message = "workerd autoscaling target and policy must not be created when workerd_count == 0."
  }
  assert {
    condition     = aws_ecs_task_definition.workerd.runtime_platform[0].cpu_architecture == "ARM64" && aws_ecs_task_definition.workerd.runtime_platform[0].operating_system_family == "LINUX"
    error_message = "workerd task definition must target LINUX ARM64 (Graviton)."
  }
  assert {
    condition     = aws_ecs_task_definition.workerd.cpu == "1024" && aws_ecs_task_definition.workerd.memory == "2048"
    error_message = "workerd default CPU/memory must be 1024/2048."
  }
  assert {
    condition     = aws_ecs_service.workerd.network_configuration[0].assign_public_ip == false
    error_message = "workerd tasks must never get public IPs."
  }
  assert {
    condition     = aws_ecs_service.workerd.deployment_minimum_healthy_percent == 100 && aws_ecs_service.workerd.deployment_maximum_percent == 200
    error_message = "workerd service must use start-before-stop rolling deploys (100/200)."
  }
  assert {
    condition     = aws_ecs_service.workerd.deployment_circuit_breaker[0].enable && aws_ecs_service.workerd.deployment_circuit_breaker[0].rollback
    error_message = "workerd service must enable the deployment circuit breaker with rollback."
  }

  # Internal ALB + /ready health check + 180s idle timeout.
  assert {
    condition     = aws_lb.workerd.internal == true && aws_lb.workerd.load_balancer_type == "application" && aws_lb.workerd.idle_timeout == 180
    error_message = "workerd ALB must be internal, application type, with idle_timeout = 180."
  }
  assert {
    condition     = aws_lb_target_group.workerd.port == 8787 && aws_lb_target_group.workerd.protocol == "HTTP" && aws_lb_target_group.workerd.target_type == "ip" && tostring(aws_lb_target_group.workerd.deregistration_delay) == "30"
    error_message = "workerd target group must target IP port 8787 HTTP with 30s deregistration delay."
  }
  assert {
    condition     = aws_lb_target_group.workerd.health_check[0].path == "/ready" && aws_lb_target_group.workerd.health_check[0].matcher == "200" && aws_lb_target_group.workerd.health_check[0].interval == 15 && aws_lb_target_group.workerd.health_check[0].timeout == 5 && aws_lb_target_group.workerd.health_check[0].healthy_threshold == 2 && aws_lb_target_group.workerd.health_check[0].unhealthy_threshold == 3
    error_message = "workerd health check must probe GET /ready expecting 200 (15s/5s/2/3)."
  }
  assert {
    condition     = aws_lb_listener.workerd.port == 8787 && aws_lb_listener.workerd.protocol == "HTTP"
    error_message = "workerd internal listener must serve HTTP on port 8787."
  }

  # ECR repository hardening.
  assert {
    condition     = aws_ecr_repository.workerd.name == "camel-bots-workerd" && aws_ecr_repository.workerd.image_tag_mutability == "IMMUTABLE" && aws_ecr_repository.workerd.image_scanning_configuration[0].scan_on_push == true && aws_ecr_repository.workerd.encryption_configuration[0].encryption_type == "AES256"
    error_message = "workerd ECR repository must be IMMUTABLE with scan_on_push and AES256."
  }

  # Dedicated private S3 bucket hardening.
  assert {
    condition     = aws_s3_bucket.workerd.bucket == "camel-bots-workerd-0123456789abcdef"
    error_message = "workerd S3 bucket must use the dedicated random_id suffix."
  }
  assert {
    condition     = aws_s3_bucket_ownership_controls.workerd.rule[0].object_ownership == "BucketOwnerEnforced"
    error_message = "workerd S3 bucket must enforce BucketOwnerEnforced."
  }
  assert {
    condition     = aws_s3_bucket_public_access_block.workerd.block_public_acls && aws_s3_bucket_public_access_block.workerd.block_public_policy && aws_s3_bucket_public_access_block.workerd.ignore_public_acls && aws_s3_bucket_public_access_block.workerd.restrict_public_buckets
    error_message = "workerd S3 bucket must block all public access."
  }
  assert {
    condition     = aws_s3_bucket_versioning.workerd.versioning_configuration[0].status == "Enabled"
    error_message = "workerd S3 bucket must have versioning enabled."
  }
  assert {
    condition     = one(aws_s3_bucket_server_side_encryption_configuration.workerd.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "AES256"
    error_message = "workerd S3 bucket must use AES256 encryption."
  }
  assert {
    condition     = jsondecode(aws_s3_bucket_policy.workerd.policy).Statement[0].Sid == "DenyInsecureTransport" && jsondecode(aws_s3_bucket_policy.workerd.policy).Statement[0].Effect == "Deny" && jsondecode(aws_s3_bucket_policy.workerd.policy).Statement[0].Condition.Bool["aws:SecureTransport"] == "false"
    error_message = "workerd S3 bucket policy must deny non-TLS requests."
  }

  # Zero changes to camel-bots / camel-bots-gateway when workerd_enabled = false.
  assert {
    condition     = length(local.workerd_app_environment) == 0 && length(local.workerd_app_secrets) == 0
    error_message = "workerd_app_environment and workerd_app_secrets must be empty when workerd_enabled is false."
  }
  assert {
    condition     = !contains(keys(local.app_environment), "WORKERD_URL") && !contains(keys(local.task_secrets), "WORKERD_AUTH_TOKEN")
    error_message = "Live camel-bots environment and secrets must stay untouched when workerd_enabled is false."
  }

  # Container definition env/secrets/stopTimeout/initProcessEnabled on workerd itself.
  assert {
    condition     = jsondecode(aws_ecs_task_definition.workerd.container_definitions)[0].stopTimeout == 60 && jsondecode(aws_ecs_task_definition.workerd.container_definitions)[0].linuxParameters.initProcessEnabled == true
    error_message = "workerd container must set stopTimeout=60 and initProcessEnabled=true."
  }
  assert {
    condition     = length(jsondecode(aws_ecs_task_definition.workerd.container_definitions)[0].secrets) == 2 && toset([for s in jsondecode(aws_ecs_task_definition.workerd.container_definitions)[0].secrets : s.name]) == toset(["WORKERD_AUTH_TOKEN", "WORKERD_CLUSTER_KEY"])
    error_message = "workerd container must receive ONLY WORKERD_AUTH_TOKEN and WORKERD_CLUSTER_KEY as secrets."
  }
  assert {
    condition     = one([for e in jsondecode(aws_ecs_task_definition.workerd.container_definitions)[0].environment : e.value if e.name == "AWS_REGION"]) == "us-west-2" && one([for e in jsondecode(aws_ecs_task_definition.workerd.container_definitions)[0].environment : e.value if e.name == "WORKERD_CLUSTER_BUCKET"]) == "s3://camel-bots-workerd-0123456789abcdef/prod" && one([for e in jsondecode(aws_ecs_task_definition.workerd.container_definitions)[0].environment : e.value if e.name == "WORKERD_MODE"]) == "single"
    error_message = "workerd container must receive AWS_REGION, WORKERD_CLUSTER_BUCKET, and default WORKERD_MODE=single."
  }

  # Output structure.
  assert {
    condition     = output.workerd.service == "camel-bots-workerd" && output.workerd.bucket == "camel-bots-workerd-0123456789abcdef" && output.workerd.ecr_repository_url == "904534089871.dkr.ecr.us-west-2.amazonaws.com/camel-bots-workerd" && output.workerd.internal_url == "http://${aws_lb.workerd.dns_name}:8787" && output.workerd.auth_token_secret_arn == aws_secretsmanager_secret.workerd_auth_token.arn && output.workerd.cluster_key_secret_arn == aws_secretsmanager_secret.workerd_cluster_key.arn
    error_message = "workerd output must expose service, internal_url, bucket, ecr_repository_url, auth_token_secret_arn, and cluster_key_secret_arn."
  }
}

run "strict_iam_and_network_isolation" {
  command = plan

  # workerd task execution role may read ONLY WORKERD_AUTH_TOKEN and WORKERD_CLUSTER_KEY.
  assert {
    condition     = length(jsondecode(aws_iam_role_policy.workerd_task_execution_secrets.policy).Statement) == 1 && jsondecode(aws_iam_role_policy.workerd_task_execution_secrets.policy).Statement[0].Action == "secretsmanager:GetSecretValue" && jsondecode(aws_iam_role_policy.workerd_task_execution_secrets.policy).Statement[0].Resource == [aws_secretsmanager_secret.workerd_auth_token.arn, aws_secretsmanager_secret.workerd_cluster_key.arn]
    error_message = "workerd execution role must ONLY be allowed to read WORKERD_AUTH_TOKEN and WORKERD_CLUSTER_KEY."
  }

  # workerd task role has ONLY dedicated S3 bucket + ECS Exec permissions (no snapshots, pictures, KMS, SES, Secrets Manager, RDS).
  assert {
    condition     = length(jsondecode(aws_iam_role_policy.workerd_task.policy).Statement) == 3 && !strcontains(aws_iam_role_policy.workerd_task.policy, aws_s3_bucket.snapshots.arn) && !strcontains(aws_iam_role_policy.workerd_task.policy, aws_s3_bucket.pictures.arn) && !strcontains(aws_iam_role_policy.workerd_task.policy, "kms:") && !strcontains(aws_iam_role_policy.workerd_task.policy, "ses:") && !strcontains(aws_iam_role_policy.workerd_task.policy, "secretsmanager:") && !strcontains(aws_iam_role_policy.workerd_task.policy, "rds")
    error_message = "workerd task role must have zero snapshots, pictures, KMS, SES, Secrets Manager, or RDS permissions."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.workerd_task.policy).Statement[0].Resource == "${aws_s3_bucket.workerd.arn}/*" && jsondecode(aws_iam_role_policy.workerd_task.policy).Statement[1].Resource == aws_s3_bucket.workerd.arn
    error_message = "workerd task role S3 permissions must be scoped strictly to aws_s3_bucket.workerd."
  }

  # Security groups: zero public ingress; internal ALB accepts 8787 ONLY from camel-bots task SG.
  assert {
    condition     = aws_vpc_security_group_ingress_rule.workerd_alb_from_task.cidr_ipv4 == null && aws_vpc_security_group_ingress_rule.workerd_alb_from_task.referenced_security_group_id == aws_security_group.task.id && aws_vpc_security_group_ingress_rule.workerd_alb_from_task.from_port == 8787 && aws_vpc_security_group_ingress_rule.workerd_alb_from_task.to_port == 8787
    error_message = "workerd ALB must accept TCP 8787 ONLY from aws_security_group.task (no CIDR ingress)."
  }
  assert {
    condition     = aws_vpc_security_group_egress_rule.workerd_alb_to_workerd.referenced_security_group_id == aws_security_group.workerd.id && aws_vpc_security_group_egress_rule.workerd_alb_to_workerd.from_port == 8787 && aws_vpc_security_group_egress_rule.workerd_alb_to_workerd.to_port == 8787
    error_message = "workerd ALB egress must be restricted to TCP 8787 to aws_security_group.workerd."
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.workerd_cluster_peers.referenced_security_group_id == aws_security_group.workerd.id && aws_vpc_security_group_ingress_rule.workerd_cluster_peers.from_port == 7000 && aws_vpc_security_group_ingress_rule.workerd_cluster_peers.to_port == 7000
    error_message = "workerd cluster peers rule must allow TCP 7000 from aws_security_group.workerd."
  }

  # github_deploy role includes workerd ECR, task-definition tag, service update, and PassRole.
  assert {
    condition     = strcontains(aws_iam_role_policy.github_deploy.policy, aws_ecr_repository.workerd.arn) && strcontains(aws_iam_role_policy.github_deploy.policy, "service/camel-bots/camel-bots-workerd") && strcontains(aws_iam_role_policy.github_deploy.policy, "task-definition/camel-bots-workerd:*") && strcontains(aws_iam_role_policy.github_deploy.policy, aws_iam_role.workerd_task.arn) && strcontains(aws_iam_role_policy.github_deploy.policy, aws_iam_role.workerd_task_execution.arn)
    error_message = "github_deploy role must grant deploy permissions for camel-bots-workerd."
  }
}

run "enabled_wires_app_env_and_secret" {
  command = plan

  variables {
    workerd_count            = 2
    workerd_enabled          = true
    workerd_exec_load_script = true
    workerd_exec_previews    = true
    workerd_exec_bots        = "bot-a,bot-b"
    workerd_max_concurrent   = 64
    workerd_mode             = "cluster"
  }

  assert {
    condition     = aws_ecs_service.workerd.desired_count == 2
    error_message = "workerd_count = 2 must set desired_count = 2."
  }
  assert {
    condition     = length(aws_appautoscaling_target.workerd) == 1 && aws_appautoscaling_target.workerd[0].service_namespace == "ecs" && aws_appautoscaling_target.workerd[0].scalable_dimension == "ecs:service:DesiredCount" && aws_appautoscaling_target.workerd[0].resource_id == "service/camel-bots/camel-bots-workerd" && aws_appautoscaling_target.workerd[0].min_capacity == 2 && aws_appautoscaling_target.workerd[0].max_capacity == 12
    error_message = "workerd_count > 0 must register ECS autoscaling target (min=workerd_count, max=max(workerd_count, workerd_max_count))."
  }
  assert {
    condition     = length(aws_appautoscaling_policy.workerd_cpu) == 1 && aws_appautoscaling_policy.workerd_cpu[0].name == "camel-bots-workerd-cpu" && aws_appautoscaling_policy.workerd_cpu[0].policy_type == "TargetTrackingScaling" && aws_appautoscaling_policy.workerd_cpu[0].target_tracking_scaling_policy_configuration[0].target_value == 50 && aws_appautoscaling_policy.workerd_cpu[0].target_tracking_scaling_policy_configuration[0].predefined_metric_specification[0].predefined_metric_type == "ECSServiceAverageCPUUtilization" && aws_appautoscaling_policy.workerd_cpu[0].target_tracking_scaling_policy_configuration[0].scale_out_cooldown == 60 && aws_appautoscaling_policy.workerd_cpu[0].target_tracking_scaling_policy_configuration[0].scale_in_cooldown == 300
    error_message = "workerd_count > 0 must register CPU TargetTrackingScaling policy targeting 50% with 60s/300s cooldowns."
  }
  assert {
    condition     = local.app_environment["WORKERD_URL"] == "http://${aws_lb.workerd.dns_name}:8787" && local.app_environment["WORKERD_MAX_CONCURRENT"] == "64" && local.app_environment["WORKERD_EXEC_LOAD_SCRIPT"] == "on" && local.app_environment["WORKERD_EXEC_PREVIEWS"] == "on" && local.app_environment["WORKERD_EXEC_BOTS"] == "bot-a,bot-b"
    error_message = "Enabling workerd must wire WORKERD_URL and all routing flags into app_environment."
  }
  assert {
    condition     = local.task_secrets["WORKERD_AUTH_TOKEN"] == aws_secretsmanager_secret.workerd_auth_token.arn
    error_message = "Enabling workerd must inject WORKERD_AUTH_TOKEN into camel-bots task_secrets."
  }
  assert {
    condition     = contains([for e in jsondecode(aws_ecs_task_definition.app["nodes"].container_definitions)[0].environment : e.name], "WORKERD_URL") && contains([for s in jsondecode(aws_ecs_task_definition.app["nodes"].container_definitions)[0].secrets : s.name], "WORKERD_AUTH_TOKEN")
    error_message = "camel-bots nodes task definition must receive WORKERD_URL and WORKERD_AUTH_TOKEN when enabled."
  }
  assert {
    condition     = contains([for e in jsondecode(aws_ecs_task_definition.app["gateway"].container_definitions)[0].environment : e.name], "WORKERD_URL") && contains([for s in jsondecode(aws_ecs_task_definition.app["gateway"].container_definitions)[0].secrets : s.name], "WORKERD_AUTH_TOKEN")
    error_message = "camel-bots-gateway task definition must receive WORKERD_URL and WORKERD_AUTH_TOKEN when enabled."
  }
  assert {
    condition     = one([for e in jsondecode(aws_ecs_task_definition.workerd.container_definitions)[0].environment : e.value if e.name == "WORKERD_MODE"]) == "cluster"
    error_message = "workerd container must receive WORKERD_MODE=cluster when configured."
  }
}

run "enabled_omits_empty_exec_bots" {
  command = plan

  variables {
    workerd_enabled   = true
    workerd_exec_bots = "   "
  }

  assert {
    condition     = !contains(keys(local.workerd_app_environment), "WORKERD_EXEC_BOTS") && local.workerd_app_environment["WORKERD_EXEC_LOAD_SCRIPT"] == "off" && local.workerd_app_environment["WORKERD_EXEC_PREVIEWS"] == "off" && local.workerd_app_environment["WORKERD_MAX_CONCURRENT"] == "128"
    error_message = "Empty workerd_exec_bots must omit WORKERD_EXEC_BOTS while keeping safe off defaults."
  }
}

run "reject_invalid_workerd_mode" {
  command = plan
  plan_options { target = [aws_ecs_task_definition.workerd] }

  variables {
    workerd_mode = "distributed"
  }

  expect_failures = [var.workerd_mode]
}

run "reject_negative_workerd_count" {
  command = plan
  plan_options { target = [aws_ecs_service.workerd] }

  variables {
    workerd_count = -1
  }

  expect_failures = [var.workerd_count]
}

run "reject_non_positive_max_concurrent" {
  command = plan
  plan_options { target = [aws_ecs_task_definition.app] }

  variables {
    workerd_enabled        = true
    workerd_max_concurrent = 0
  }

  expect_failures = [var.workerd_max_concurrent]
}

run "reject_negative_workerd_max_count" {
  command = plan
  plan_options { target = [aws_appautoscaling_target.workerd] }

  variables {
    workerd_count     = 2
    workerd_max_count = -1
  }

  expect_failures = [var.workerd_max_count]
}

run "reject_out_of_range_workerd_cpu_target" {
  command = plan
  plan_options { target = [aws_appautoscaling_policy.workerd_cpu] }

  variables {
    workerd_count      = 2
    workerd_cpu_target = 95
  }

  expect_failures = [var.workerd_cpu_target]
}
