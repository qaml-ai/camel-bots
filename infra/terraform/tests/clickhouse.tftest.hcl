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
  mock_resource "aws_efs_file_system" {
    defaults = {
      id  = "fs-0123456789abcdef0"
      arn = "arn:aws:elasticfilesystem:us-west-2:904534089871:file-system/fs-0123456789abcdef0"
    }
  }
  mock_resource "aws_efs_access_point" {
    defaults = {
      id  = "fsap-0123456789abcdef0"
      arn = "arn:aws:elasticfilesystem:us-west-2:904534089871:access-point/fsap-0123456789abcdef0"
    }
  }
  mock_resource "aws_service_discovery_private_dns_namespace" {
    defaults = {
      id  = "ns-0123456789abcdef0"
      arn = "arn:aws:servicediscovery:us-west-2:904534089871:namespace/ns-0123456789abcdef0"
    }
  }
  mock_resource "aws_service_discovery_service" {
    defaults = {
      id  = "srv-0123456789abcdef0"
      arn = "arn:aws:servicediscovery:us-west-2:904534089871:service/srv-0123456789abcdef0"
    }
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
  target = aws_s3_bucket.clickhouse_backups
  values = {
    id  = "camel-bots-clickhouse-backups-0123456789abcdef"
    arn = "arn:aws:s3:::camel-bots-clickhouse-backups-0123456789abcdef"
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
  target = aws_secretsmanager_secret.clickhouse_password
  values = {
    id  = "arn:aws:secretsmanager:us-west-2:904534089871:secret:camel-bots/CLICKHOUSE_PASSWORD-ChPw01"
    arn = "arn:aws:secretsmanager:us-west-2:904534089871:secret:camel-bots/CLICKHOUSE_PASSWORD-ChPw01"
  }
}

override_resource {
  target = aws_security_group.task
  values = { id = "sg-camel-bots-task" }
}

override_resource {
  target = aws_security_group.clickhouse
  values = { id = "sg-camel-bots-clickhouse" }
}

override_resource {
  target = aws_security_group.clickhouse_efs
  values = { id = "sg-camel-bots-clickhouse-efs" }
}

variables {
  origin_mtls_ca_bucket  = "test-origin-ca"
  origin_mtls_ca_key     = "origin-ca.pem"
  origin_mtls_ca_version = "v1"
}

run "default_dark_ship_safe" {
  command = plan

  # Service defaults safely to 0 tasks on ARM64 Fargate in private subnets.
  assert {
    condition     = aws_ecs_service.clickhouse.desired_count == 0
    error_message = "clickhouse_desired_count must default to 0 for safe dark-shipping."
  }
  assert {
    condition     = aws_ecs_task_definition.clickhouse.runtime_platform[0].cpu_architecture == "ARM64" && aws_ecs_task_definition.clickhouse.runtime_platform[0].operating_system_family == "LINUX"
    error_message = "ClickHouse task definition must target LINUX ARM64 (Graviton)."
  }
  assert {
    condition     = aws_ecs_task_definition.clickhouse.cpu == "2048" && aws_ecs_task_definition.clickhouse.memory == "4096"
    error_message = "ClickHouse default CPU/memory must be 2048/4096."
  }
  assert {
    condition     = aws_ecs_service.clickhouse.network_configuration[0].assign_public_ip == false
    error_message = "ClickHouse task must never receive a public IP."
  }
  assert {
    condition     = aws_ecs_service.clickhouse.deployment_minimum_healthy_percent == 0 && aws_ecs_service.clickhouse.deployment_maximum_percent == 100
    error_message = "Single-node EFS ClickHouse must deploy stop-before-start (0%/100%) to prevent concurrent EFS data locking."
  }
  assert {
    condition     = aws_ecs_service.clickhouse.deployment_circuit_breaker[0].enable && aws_ecs_service.clickhouse.deployment_circuit_breaker[0].rollback
    error_message = "ClickHouse service must enable the deployment circuit breaker with rollback."
  }

  # Encrypted EFS persistent storage mounted in all private subnets with POSIX access point at /var/lib/clickhouse.
  assert {
    condition     = aws_efs_file_system.clickhouse.encrypted == true && length(aws_efs_mount_target.clickhouse) == 2
    error_message = "ClickHouse EFS must be encrypted with one mount target per private subnet."
  }
  assert {
    condition     = aws_efs_access_point.clickhouse.posix_user[0].uid == 101 && aws_efs_access_point.clickhouse.posix_user[0].gid == 101 && aws_efs_access_point.clickhouse.root_directory[0].path == "/clickhouse"
    error_message = "ClickHouse EFS access point must pin uid/gid 101 at /clickhouse."
  }
  assert {
    condition     = one(aws_ecs_task_definition.clickhouse.volume).efs_volume_configuration[0].transit_encryption == "ENABLED" && one(aws_ecs_task_definition.clickhouse.volume).efs_volume_configuration[0].authorization_config[0].iam == "ENABLED"
    error_message = "ClickHouse EFS volume must enable transit encryption and IAM authorization."
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.clickhouse.container_definitions)[0].mountPoints[0].containerPath == "/var/lib/clickhouse" && jsondecode(aws_ecs_task_definition.clickhouse.container_definitions)[0].mountPoints[0].readOnly == false
    error_message = "ClickHouse container must mount EFS read-write at /var/lib/clickhouse."
  }

  # Cloud Map private DNS endpoint (clickhouse.camel-bots.internal:8123).
  assert {
    condition     = aws_service_discovery_private_dns_namespace.internal.name == "camel-bots.internal" && aws_service_discovery_service.clickhouse.name == "clickhouse"
    error_message = "ClickHouse must register under Cloud Map private DNS namespace camel-bots.internal."
  }
  assert {
    condition     = local.clickhouse_url == "http://clickhouse.camel-bots.internal:8123"
    error_message = "ClickHouse internal URL must be http://clickhouse.camel-bots.internal:8123."
  }

  # Zero changes to camel-bots / camel-bots-gateway when clickhouse_enabled = false.
  assert {
    condition     = length(local.clickhouse_app_environment) == 0 && length(local.clickhouse_app_secrets) == 0
    error_message = "clickhouse_app_environment and clickhouse_app_secrets must be empty when clickhouse_enabled is false."
  }
  assert {
    condition     = !contains(keys(local.app_environment), "CLICKHOUSE_URL") && !contains(keys(local.task_secrets), "CLICKHOUSE_PASSWORD")
    error_message = "Live camel-bots environment and secrets must stay untouched when clickhouse_enabled is false."
  }

  # Backup S3 bucket hardening.
  assert {
    condition     = aws_s3_bucket_public_access_block.clickhouse_backups.block_public_acls && aws_s3_bucket_public_access_block.clickhouse_backups.block_public_policy && aws_s3_bucket_public_access_block.clickhouse_backups.ignore_public_acls && aws_s3_bucket_public_access_block.clickhouse_backups.restrict_public_buckets
    error_message = "ClickHouse backup bucket must block all public access."
  }
  assert {
    condition     = one(aws_s3_bucket_server_side_encryption_configuration.clickhouse_backups.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "AES256"
    error_message = "ClickHouse backup bucket must enforce AES256 encryption."
  }

  # Output structure.
  assert {
    condition     = output.clickhouse.service == "camel-bots-clickhouse" && output.clickhouse.internal_url == "http://clickhouse.camel-bots.internal:8123" && output.clickhouse.database == "camel_bots" && output.clickhouse.user == "camel_bots" && output.clickhouse.password_secret_arn == aws_secretsmanager_secret.clickhouse_password.arn
    error_message = "clickhouse output must expose service, internal_url, database, user, efs_file_system_id, backups_bucket, and password_secret_arn."
  }
}

run "strict_iam_and_network_isolation" {
  command = plan

  # Security group admits TCP 8123 ONLY from camel-bots / camel-bots-gateway task SG (no CIDR ingress).
  assert {
    condition     = aws_vpc_security_group_ingress_rule.clickhouse_from_task.cidr_ipv4 == null && aws_vpc_security_group_ingress_rule.clickhouse_from_task.referenced_security_group_id == aws_security_group.task.id && aws_vpc_security_group_ingress_rule.clickhouse_from_task.from_port == 8123 && aws_vpc_security_group_ingress_rule.clickhouse_from_task.to_port == 8123
    error_message = "ClickHouse SG must permit TCP 8123 ONLY from aws_security_group.task."
  }

  # EFS SG admits NFS TCP 2049 ONLY from ClickHouse SG.
  assert {
    condition     = aws_vpc_security_group_ingress_rule.clickhouse_efs_from_clickhouse.cidr_ipv4 == null && aws_vpc_security_group_ingress_rule.clickhouse_efs_from_clickhouse.referenced_security_group_id == aws_security_group.clickhouse.id && aws_vpc_security_group_ingress_rule.clickhouse_efs_from_clickhouse.from_port == 2049 && aws_vpc_security_group_ingress_rule.clickhouse_efs_from_clickhouse.to_port == 2049
    error_message = "ClickHouse EFS SG must permit TCP 2049 ONLY from aws_security_group.clickhouse."
  }

  # Execution role reads ONLY CLICKHOUSE_PASSWORD secret.
  assert {
    condition     = jsondecode(aws_iam_role_policy.clickhouse_task_execution_secrets.policy).Statement[0].Action == "secretsmanager:GetSecretValue" && jsondecode(aws_iam_role_policy.clickhouse_task_execution_secrets.policy).Statement[0].Resource == aws_secretsmanager_secret.clickhouse_password.arn
    error_message = "ClickHouse execution role must ONLY be allowed to read CLICKHOUSE_PASSWORD."
  }

  # Task role has ZERO access to snapshots, pictures, KMS, SES, Secrets Manager, or RDS.
  assert {
    condition     = !strcontains(aws_iam_role_policy.clickhouse_task.policy, aws_s3_bucket.snapshots.arn) && !strcontains(aws_iam_role_policy.clickhouse_task.policy, aws_s3_bucket.pictures.arn) && !strcontains(aws_iam_role_policy.clickhouse_task.policy, "kms:") && !strcontains(aws_iam_role_policy.clickhouse_task.policy, "ses:") && !strcontains(aws_iam_role_policy.clickhouse_task.policy, "secretsmanager:") && !strcontains(aws_iam_role_policy.clickhouse_task.policy, "rds")
    error_message = "ClickHouse task role must have zero snapshots, pictures, KMS, SES, Secrets Manager, or RDS permissions."
  }
}

run "enabled_wires_app_env_and_secret" {
  command = plan

  variables {
    clickhouse_enabled       = true
    clickhouse_desired_count = 1
  }

  assert {
    condition     = aws_ecs_service.clickhouse.desired_count == 1
    error_message = "clickhouse_desired_count = 1 must set desired_count = 1."
  }
  assert {
    condition     = local.app_environment["CLICKHOUSE_URL"] == "http://clickhouse.camel-bots.internal:8123" && local.app_environment["CLICKHOUSE_DATABASE"] == "camel_bots" && local.app_environment["CLICKHOUSE_USER"] == "camel_bots"
    error_message = "Enabling ClickHouse must wire CLICKHOUSE_URL, CLICKHOUSE_DATABASE, and CLICKHOUSE_USER into app_environment."
  }
  assert {
    condition     = local.task_secrets["CLICKHOUSE_PASSWORD"] == aws_secretsmanager_secret.clickhouse_password.arn
    error_message = "Enabling ClickHouse must wire CLICKHOUSE_PASSWORD into task_secrets."
  }
  assert {
    condition     = contains([for e in jsondecode(aws_ecs_task_definition.app["nodes"].container_definitions)[0].environment : e.name], "CLICKHOUSE_URL") && contains([for s in jsondecode(aws_ecs_task_definition.app["nodes"].container_definitions)[0].secrets : s.name], "CLICKHOUSE_PASSWORD")
    error_message = "camel-bots nodes task definition must receive CLICKHOUSE_URL and CLICKHOUSE_PASSWORD when enabled."
  }
  assert {
    condition     = contains([for e in jsondecode(aws_ecs_task_definition.app["gateway"].container_definitions)[0].environment : e.name], "CLICKHOUSE_URL") && contains([for s in jsondecode(aws_ecs_task_definition.app["gateway"].container_definitions)[0].secrets : s.name], "CLICKHOUSE_PASSWORD")
    error_message = "camel-bots-gateway task definition must receive CLICKHOUSE_URL and CLICKHOUSE_PASSWORD when enabled."
  }
  assert {
    condition     = !contains(keys(local.app_environment), "CLICKHOUSE_READS") && !contains(keys(local.app_environment), "PG_BOT_EVENTS_RETENTION_DAYS")
    error_message = "Phase 1B flags (CLICKHOUSE_READS, PG_BOT_EVENTS_RETENTION_DAYS) must default OFF even when clickhouse_enabled = true."
  }
}

run "phase1b_reads_and_retention_opt_in" {
  command = plan

  variables {
    clickhouse_enabled           = true
    clickhouse_desired_count     = 1
    clickhouse_reads_enabled     = true
    pg_bot_events_retention_days = 14
  }

  assert {
    condition     = local.app_environment["CLICKHOUSE_READS"] == "true" && local.app_environment["PG_BOT_EVENTS_RETENTION_DAYS"] == "14"
    error_message = "Enabling Phase 1B flags must wire CLICKHOUSE_READS=true and PG_BOT_EVENTS_RETENTION_DAYS into app_environment."
  }
  assert {
    condition     = contains([for e in jsondecode(aws_ecs_task_definition.app["nodes"].container_definitions)[0].environment : e.name], "CLICKHOUSE_READS") && contains([for e in jsondecode(aws_ecs_task_definition.app["nodes"].container_definitions)[0].environment : e.name], "PG_BOT_EVENTS_RETENTION_DAYS")
    error_message = "camel-bots nodes task definition must receive CLICKHOUSE_READS and PG_BOT_EVENTS_RETENTION_DAYS when enabled."
  }
}

run "reject_retention_below_minimum" {
  command = plan
  plan_options { target = [aws_ecs_task_definition.app] }

  variables {
    clickhouse_enabled           = true
    pg_bot_events_retention_days = 3
  }

  expect_failures = [var.pg_bot_events_retention_days]
}

run "reject_multi_node_desired_count" {
  command = plan
  plan_options { target = [aws_ecs_service.clickhouse] }

  variables {
    clickhouse_desired_count = 2
  }

  expect_failures = [var.clickhouse_desired_count]
}

run "reject_latest_image_tag" {
  command = plan
  plan_options { target = [aws_ecs_task_definition.clickhouse] }

  variables {
    clickhouse_image = "clickhouse/clickhouse-server:latest"
  }

  expect_failures = [var.clickhouse_image]
}
