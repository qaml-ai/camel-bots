# GitHub Actions deploys main (.github/workflows/deploy.yml) by assuming this role through the account's existing
# GitHub OIDC provider (shared with camelRun; not managed here). Only jobs in the repository's `production`
# environment can assume it, and that environment only admits the main branch.

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

resource "aws_iam_role" "github_deploy" {
  name = "${var.name}-github-deploy"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          # The repository uses GitHub's immutable subject (owner and repository ids alongside their names).
          "token.actions.githubusercontent.com:sub" = [for subject in var.github_subjects : "repo:${subject}:environment:production"]
        }
      }
    }]
  })
}

# What infra/ecs-deploy.sh does: push the image, register task definition revisions copied from the latest, roll the
# services and watch them become healthy.
resource "aws_iam_role_policy" "github_deploy" {
  name = "ecs-deploy"
  role = aws_iam_role.github_deploy.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload", "ecr:DescribeImages",
          "ecr:GetDownloadUrlForLayer", "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart",
        ]
        Resource = [aws_ecr_repository.app.arn, aws_ecr_repository.workerd.arn]
      },
      # The build's base images, through the pull-through cache (ecr.tf). The first pull of a tag creates its
      # repository and imports the image.
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:BatchImportUpstreamImage", "ecr:CreateRepository",
          "ecr:GetDownloadUrlForLayer",
        ]
        Resource = "arn:aws:ecr:${var.region}:${var.account_id}:repository/${aws_ecr_pull_through_cache_rule.ecr_public.ecr_repository_prefix}/*"
      },
      # Authenticated pulls straight from public.ecr.aws (aws ecr-public get-login-password), far above the anonymous
      # limit: a fallback if the cache is ever unavailable.
      { Effect = "Allow", Action = ["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"], Resource = "*" },
      # Task definitions can't be scoped by family for these two actions.
      { Effect = "Allow", Action = ["ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"], Resource = "*" },
      {
        Effect = "Allow"
        Action = ["ecs:TagResource"]
        Resource = concat(
          [for service in local.services : "arn:aws:ecs:${var.region}:${var.account_id}:task-definition/${service.family}:*"],
          ["arn:aws:ecs:${var.region}:${var.account_id}:task-definition/${local.workerd_name}:*"],
        )
      },
      {
        Effect = "Allow"
        Action = ["ecs:DescribeServices", "ecs:UpdateService"]
        Resource = concat(
          [for service in local.services : "arn:aws:ecs:${var.region}:${var.account_id}:service/${local.cluster_name}/${service.name}"],
          ["arn:aws:ecs:${var.region}:${var.account_id}:service/${local.cluster_name}/${local.workerd_name}"],
        )
      },
      {
        Effect    = "Allow"
        Action    = ["ecs:ListTasks", "ecs:DescribeTasks"]
        Resource  = "*"
        Condition = { ArnEquals = { "ecs:cluster" = "arn:aws:ecs:${var.region}:${var.account_id}:cluster/${local.cluster_name}" } }
      },
      {
        Effect = "Allow"
        Action = "iam:PassRole"
        Resource = [
          aws_iam_role.task.arn,
          aws_iam_role.task_execution.arn,
          aws_iam_role.workerd_task.arn,
          aws_iam_role.workerd_task_execution.arn,
        ]
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
      {
        Effect   = "Allow"
        Action   = ["elasticloadbalancing:DescribeTargetGroups", "elasticloadbalancing:DescribeTargetHealth"]
        Resource = "*"
      },
    ]
  })
}
