# The alert-triage agent's tool server on the nodes (src/ops/triage.ts, docs/operations/triage-agent.md). Off by
# default: /ops/triage/mcp is a 404 until `triage` is true and the GitHub App's credentials are wired in
# (inject_github_app, secrets.tf). Each is a scalar so infra/apply.sh can set it: infra/apply.sh triage=true.

variable "triage" {
  description = "Serve the triage agent's tools at /ops/triage/mcp (TRIAGE=on). Needs inject_github_app = true (infra/apply.sh refuses otherwise). Then roll the services."
  type        = bool
  default     = false
}

variable "triage_writes" {
  description = "What the triage tools write (TRIAGE_WRITES). on: real issues in TRIAGE_REPO as the camel-triage GitHub App, within the caps (docs/operations/triage-agent.md, \"Going live\"). dry-run: nothing reaches GitHub, each write is recorded as what it would have been. off: every write is refused. infra/apply.sh refuses on without triage = true. Then roll the services."
  type        = string
  default     = "dry-run"
  validation {
    condition     = contains(["on", "dry-run", "off"], var.triage_writes)
    error_message = "triage_writes is on, dry-run or off."
  }
}

variable "triage_digest" {
  description = "Email the triage agent's daily digest to the alert address (TRIAGE_DIGEST=email); false records it only."
  type        = bool
  default     = false
}

variable "triage_alarms" {
  description = "Let the triage tools read this account's CloudWatch alarms on each tick (TRIAGE_ALARM_PREFIXES) and keep them as occurrences. Adds cloudwatch:DescribeAlarms to the nodes' task role. Needs triage = true. Then roll the services (docs/operations/triage-agent.md, \"AWS alarms\")."
  type        = bool
  default     = false
}

variable "triage_alarm_prefixes" {
  description = "The name prefixes (comma separated) of the alarms read: this service's and camelRun's, which are in the same account and region."
  type        = string
  default     = "camel-bots-,camelai-agent-runtime-"
}

locals {
  triage_alarms = var.triage && var.inject_github_app && var.triage_alarms
  triage_environment = var.triage && var.inject_github_app ? merge({
    TRIAGE        = "on"
    TRIAGE_WRITES = var.triage_writes
    TRIAGE_DIGEST = var.triage_digest ? "email" : "off"
  }, local.triage_alarms ? { TRIAGE_ALARM_PREFIXES = var.triage_alarm_prefixes } : {}) : {}
  # Neither action has resource-level permissions (AWS takes only "*" for them), so this lets the nodes read the
  # state, configuration and history of state changes of every alarm in the account and region. Reading is all: no alarm can be changed with it.
  # Which alarms the app follows is the prefixes' to say.
  triage_alarm_statements = local.triage_alarms ? [{
    Sid      = "TriageReadAlarms"
    Effect   = "Allow"
    Action   = ["cloudwatch:DescribeAlarms", "cloudwatch:DescribeAlarmHistory"]
    Resource = "*"
  }] : []
}
