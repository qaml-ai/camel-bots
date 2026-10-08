output "url" {
  value = "https://${var.hostname}"
}

output "alb_dns_name" {
  value = aws_lb.main.dns_name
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

output "vpc_id" {
  value = aws_vpc.main.id
}
