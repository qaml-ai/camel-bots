# The alert-triage agent's tool server on the nodes (src/ops/triage.ts, docs/operations/triage-agent.md). Off by
# default: /ops/triage/mcp is a 404 until `triage` is true and the GitHub App's credentials are wired in
# (inject_github_app, secrets.tf). Each is a scalar so infra/apply.sh can set it: infra/apply.sh triage=true.

variable "triage" {
  description = "Serve the triage agent's tools at /ops/triage/mcp (TRIAGE=on). Needs inject_github_app = true (infra/apply.sh refuses otherwise). Then roll the services."
  type        = bool
  default     = false
}

variable "triage_writes" {
  description = "What the triage tools write (TRIAGE_WRITES). dry-run: nothing reaches GitHub, each write is recorded as what it would have been. off: every write is refused. Writing for real is not a value yet: it takes a reviewed change here first (docs/operations/triage-agent.md, \"Leaving dry-run\")."
  type        = string
  default     = "dry-run"
  validation {
    condition     = contains(["dry-run", "off"], var.triage_writes)
    error_message = "triage_writes is dry-run or off."
  }
}

variable "triage_digest" {
  description = "Email the triage agent's daily digest to the alert address (TRIAGE_DIGEST=email); false records it only."
  type        = bool
  default     = false
}

locals {
  triage_environment = var.triage && var.inject_github_app ? {
    TRIAGE        = "on"
    TRIAGE_WRITES = var.triage_writes
    TRIAGE_DIGEST = var.triage_digest ? "email" : "off"
  } : {}
}
