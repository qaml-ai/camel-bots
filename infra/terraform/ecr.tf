resource "aws_ecr_repository" "app" {
  name                 = var.name
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 30 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 30 }
      action       = { type = "expire" }
    }]
  })
}

# The account's pull-through cache of ECR Public (public.ecr.aws, which mirrors Docker's official images under
# docker/library/). The image build can pull its base images from
# 904534089871.dkr.ecr.us-west-2.amazonaws.com/ecr-public/docker/library/<image>:<tag>, so a public registry's
# anonymous rate limits ("toomanyrequests") cannot fail a deploy. The first pull of a tag creates its repository under
# ecr-public/ and imports the image; later pulls are served from our registry, which checks upstream for a newer
# image at most once a day. ECR Public needs no upstream credentials. The rule is account-wide: camelRun may pull
# through it too (its roles then need the same ecr-public/* statement as github-deploy.tf's).
resource "aws_ecr_pull_through_cache_rule" "ecr_public" {
  ecr_repository_prefix = "ecr-public"
  upstream_registry_url = "public.ecr.aws"
}
