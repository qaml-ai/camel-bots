variable "region" {
  type    = string
  default = "us-west-2"
}

variable "account_id" {
  description = "The only AWS account this configuration may touch."
  type        = string
  default     = "904534089871"
}

variable "name" {
  description = "Name of the service and most of its resources. The old deployment's are camel-bots-production-*."
  type        = string
  default     = "camel-bots"
}

variable "hostname" {
  description = "Where people and Discord reach the app (PUBLIC_URL, the interactions endpoint)."
  type        = string
  default     = "bots.camelai.com"
}

variable "aliases" {
  description = "Other names the app answers to, on the same certificate and ALB, in the same zone."
  type        = list(string)
  default     = ["bots-next.camelai.com"]
}

variable "zone" {
  description = "The Cloudflare zone hostname is in (looked up by name)."
  type        = string
  default     = "camelai.com"
}

variable "secret_prefix" {
  description = "Secrets Manager name prefix."
  type        = string
  default     = "camel-bots"
}

# --- Network (network.tf) ---

variable "vpc_cidr" {
  description = "The VPC's range; the old deployment's VPC is 10.77.0.0/16, the default VPC 172.31.0.0/16."
  type        = string
  default     = "10.78.0.0/16"
}

variable "availability_zones" {
  type    = list(string)
  default = ["us-west-2a", "us-west-2b"]
}

# --- Postgres (rds.tf) ---

variable "database_instance_class" {
  type    = string
  default = "db.t4g.large"
}

variable "database_engine_version" {
  description = "Postgres major version; minor versions upgrade automatically."
  type        = string
  default     = "16"
}

variable "database_password_version" {
  description = "Bump to generate a new database password and write it to the instance, database-master and DATABASE_URL in one apply (then roll the service)."
  type        = number
  default     = 1
}

variable "database_use_proxy" {
  description = "The nodes connect to Postgres through RDS Proxy (rds-proxy.tf), not the instance's endpoint. Ships with the next deploy (or a redeploy of the running tag); false goes back to the instance. Off until production's prod.tfvars turns it on (README.md, \"Through RDS Proxy, or not\")."
  type        = bool
  default     = false
}

variable "bot_versions_s3_only" {
  description = "When true, new bot_versions rows store script/source_map/pages only in S3 (blob_key) and leave the inline Postgres columns NULL. Enable only after all running tasks understand blob_key."
  type        = bool
  default     = false
}

# --- Snapshots bucket (s3.tf) ---

variable "noncurrent_version_days" {
  description = "Days before overwritten or deleted snapshot versions are expired."
  type        = number
  default     = 30
}

# --- ECS (ecs.tf) ---

variable "image_tag" {
  description = "Image tag for the task definitions Terraform registers. Deploys (.github/workflows/deploy.yml, infra/ecs-deploy.sh) register later revisions; the services ignore task_definition."
  type        = string
  default     = "bootstrap"
}

variable "nat_per_az" {
  description = "A NAT gateway in each AZ, each AZ's tasks going out through their own (network.tf), so losing an AZ leaves the other's tasks their egress. false: one, in the first AZ."
  type        = bool
  default     = true
}

variable "node_count" {
  description = "Tasks of the nodes service (no gateway shards: interactions, web, internal forwarding, bots), and the least autoscaling keeps. 0 until every secret is filled (README.md, \"Scaling up\"); then 2 or more, so a task lost or replaced leaves one serving."
  type        = number
  default     = 0
}

variable "gateway_count" {
  description = "Tasks of the gateway service: nodes that also hold the Discord gateway connections (the shared app's shards, the own apps'). With gateway_shards = \"leased\", 2 or more split them and take over each other's; with \"all\", 0 or 1."
  type        = number
  default     = 0

  validation {
    condition     = var.gateway_count >= 0 && (var.gateway_shards == "leased" || var.gateway_count <= 1)
    error_message = "gateway_count is 0 or more; above 1 only with gateway_shards = \"leased\" (two \"all\" tasks would both connect everything)."
  }
}

variable "gateway_shards" {
  description = "The gateway service's DISCORD_SHARDS: \"leased\" (each task runs its share, by lease: docs/operations/gateway-leases.md) or \"all\" (one task runs everything; the rollback)."
  type        = string
  default     = "leased"

  validation {
    condition     = contains(["leased", "all"], var.gateway_shards)
    error_message = "gateway_shards is \"leased\" or \"all\"."
  }
}

variable "task_cpu" {
  type    = number
  default = 1024
}

variable "task_memory" {
  type    = number
  default = 2048
}

variable "gateway_task_cpu" {
  description = "The gateway task's CPU units: it holds every shared-app shard and every own app's gateway connection besides its bots."
  type        = number
  default     = 2048
}

variable "gateway_task_memory" {
  type    = number
  default = 4096
}

variable "node_max_count" {
  description = "The most tasks the nodes service scales out to on CPU (autoscaling.tf); node_count is the least."
  type        = number
  default     = 10
}

variable "node_cpu_target" {
  description = "The nodes service's average CPU (percent) that autoscaling keeps it at."
  type        = number
  default     = 60
}

variable "node_memory_target" {
  description = "The nodes service's average memory (percent) that autoscaling keeps it at."
  type        = number
  default     = 70
}

variable "ephemeral_storage_gib" {
  description = "Each task's disk (21 to 200 GiB): the SQLite files of the bots it owns, under /data."
  type        = number
  default     = 50
}

variable "app_env" {
  description = "Non-secret settings for the nodes. Database, storage, URLs and shards are set in ecs.tf."
  type        = map(string)
  default = {
    CAMELRUN_URL          = "https://run.camelai.com"
    BOT_MODEL             = "azure/gpt-6-luna"
    BOT_MODEL_FALLBACK    = "azure/gpt-6.1-terra"
    BUILDER_V2_MODEL      = "azure/gpt-6-luna"
    MANAGER_V2_MODEL      = "azure/gpt-6.1-terra"
    GPT_CREDIT_MULTIPLIER = "0.2"
    BUILDER_PROMPT        = "lean"
    VOICE                 = "on"
    HEAL_MODE          = "on"
    TEMPLATE_STARTS    = "ab"
    REFERRALS          = "on"
    SMOKE_BOT               = "b38b998981b759286"
    CREDIT_SKUS             = "pack500:1565112043063746720,pack1000:1565112331611021502,pack2500:1565112515149570258,plan:1565112639636373534"
    CF_ANALYTICS_INGEST_URL = "https://camel-bots-workerd.miguel-85b.workers.dev/v1/analytics/ingest"
    CF_WORKERD_URL          = "https://camel-bots-workerd.miguel-85b.workers.dev"
    CF_WORKERD_SHARDS       = "b38b998981b759286"
  }
}

variable "builder_v2_new" {
  description = "Deprecated no-op (all builders now run on v2; kept declared until removed from prod.tfvars)."
  type        = bool
  default     = false
}

variable "alb_idle_timeout" {
  type    = number
  default = 120
}

variable "alert_email" {
  description = "Subscribed to the alerts topic (the subscription must be confirmed from the email)."
  type        = string
  default     = "miguel@camelqa.com"
}

variable "github_subjects" {
  description = "OIDC subject prefixes of the repository whose production environment may deploy (gh api repos/qaml-ai/camel-bots/actions/oidc/customization/sub)."
  type        = list(string)
  default     = ["qaml-ai@151090534/camel-bots@1407593551"]
}
