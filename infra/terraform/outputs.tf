output "url" {
  value = "https://${var.hostname}"
}

output "alb_dns_name" {
  value = local.origin_dns_name
}

output "ecr_repository_url" {
  value = aws_ecr_repository.app.repository_url
}

output "github_deploy_role_arn" {
  description = "The AWS_DEPLOY_ROLE_ARN variable of the repository's production environment."
  value       = aws_iam_role.github_deploy.arn
}

output "database" {
  value = {
    host       = aws_db_instance.main.address
    proxy_host = aws_db_proxy.main.endpoint
    identifier = aws_db_instance.main.identifier
    secret_arn = aws_secretsmanager_secret.database_master.arn
  }
}

output "snapshots_bucket" {
  value = aws_s3_bucket.snapshots.id
}

output "services" {
  value = { for key, service in aws_ecs_service.app : key => service.name }
}

output "secrets" {
  description = "Secret ARNs by variable name."
  value       = local.task_secrets
}

output "alerts_topic_arn" {
  value = aws_sns_topic.alerts.arn
}

output "mail_feedback" {
  description = "Where the nodes' bounces and complaints go (mail.tf): SES_CONFIGURATION_SET's value, and the topic support subscribes to."
  value = {
    configuration_set = aws_sesv2_configuration_set.mail.configuration_set_name
    topic_arn         = aws_sns_topic.mail_feedback.arn
  }
}

output "vpc_id" {
  value = aws_vpc.main.id
}

output "workerd" {
  description = "Self-hosted workerd fleet resources (workerd.tf)."
  value = {
    ecr_repository_url     = aws_ecr_repository.workerd.repository_url
    bucket                 = aws_s3_bucket.workerd.id
    internal_url           = local.workerd_url
    service                = aws_ecs_service.workerd.name
    auth_token_secret_arn  = aws_secretsmanager_secret.workerd_auth_token.arn
    cluster_key_secret_arn = aws_secretsmanager_secret.workerd_cluster_key.arn
  }
}

output "clickhouse" {
  description = "Self-hosted ClickHouse analytics service resources (clickhouse.tf)."
  value = {
    service             = aws_ecs_service.clickhouse.name
    internal_url        = local.clickhouse_url
    database            = var.clickhouse_database
    user                = var.clickhouse_user
    efs_file_system_id  = aws_efs_file_system.clickhouse.id
    backups_bucket      = aws_s3_bucket.clickhouse_backups.id
    password_secret_arn = aws_secretsmanager_secret.clickhouse_password.arn
  }
}
