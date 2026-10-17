terraform {
  # Ephemeral resources and write-only attributes keep the generated passwords and secrets out of state.
  required_version = ">= 1.11.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }

  # camelRun's state bucket, under a key of its own (camelRun's is agent-runtime/). OpenTofu locks the state with a
  # lock object next to it (no DynamoDB). The bucket was created once by hand; see README.md, "Remote state".
  backend "s3" {
    bucket       = "camelai-terraform-state-904534089871"
    key          = "camel-bots/terraform.tfstate"
    region       = "us-west-2"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      Project   = "camel-bots"
      ManagedBy = "terraform/camel-bots"
    }
  }
}

# Route 53 health checks publish their metrics in us-east-1 only, so their alarm and its topic are there (alerting.tf, slo.tf).
provider "aws" {
  alias               = "us_east_1"
  region              = "us-east-1"
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      Project   = "camel-bots"
      ManagedBy = "terraform/camel-bots"
    }
  }
}

# Reads CLOUDFLARE_API_TOKEN from the environment.
provider "cloudflare" {}
