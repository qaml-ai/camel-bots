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

variable "triage_alarm_channel" {
  description = "The id of the camelRun webhook channel CloudWatch alarm state changes are delivered to (scripts/triage-agent.ts --alarms --apply prints it). Empty: no alarm reaches the triage agent. Needs triage = true and the EventBridge connection made first (infra/alarm-connection.sh connect); docs/operations/triage-agent.md, \"AWS alarms\"."
  type        = string
  default     = ""
  validation {
    condition     = can(regex("^[A-Za-z0-9_-]{0,80}$", var.triage_alarm_channel))
    error_message = "triage_alarm_channel is a camelRun channel id (letters, digits, _ and -), or empty."
  }
}

variable "triage_alarm_extra_accounts" {
  description = "Other AWS accounts (12 digits each, comma separated) whose alarms the triage tools keep, besides this one: camelRun's, once its alarms are sent to the same channel."
  type        = string
  default     = ""
}

locals {
  triage_alarms = var.triage && var.inject_github_app && var.triage_alarm_channel != ""
  triage_environment = var.triage && var.inject_github_app ? merge({
    TRIAGE        = "on"
    TRIAGE_WRITES = var.triage_writes
    TRIAGE_DIGEST = var.triage_digest ? "email" : "off"
    }, local.triage_alarms ? {
    TRIAGE_ALARM_CHANNEL  = var.triage_alarm_channel
    TRIAGE_ALARM_ACCOUNTS = join(",", compact(concat([var.account_id], split(",", var.triage_alarm_extra_accounts))))
  } : {}) : {}
}

# --- AWS alarms to the triage agent: EventBridge -> a camelRun webhook channel ---
# SNS can't post to a webhook channel (it signs with certificates and wants its subscription confirmed), so the alarms'
# state changes are taken from EventBridge, where CloudWatch puts every one, and sent to the channel by an API
# destination. The channel checks a token in a header (ALARMS_TOKEN_HEADER, src/ops/triage-agent.ts), which the
# destination's connection adds. The connection holds that token, so it is made by infra/alarm-connection.sh from
# camel-bots/ALARM_WEBHOOK_TOKEN (Secrets Manager) and only looked up here: the token is never in state or a plan.
# The SNS topic and its email are untouched.

data "aws_cloudwatch_event_connection" "alarm_webhook" {
  count = local.triage_alarms ? 1 : 0
  name  = "${var.name}-alarm-webhook"
}

resource "aws_cloudwatch_event_api_destination" "alarm_webhook" {
  count               = local.triage_alarms ? 1 : 0
  name                = "${var.name}-alarm-webhook"
  description         = "The triage agent's alarm channel on camelRun"
  connection_arn      = data.aws_cloudwatch_event_connection.alarm_webhook[0].arn
  invocation_endpoint = "${trimsuffix(lookup(var.app_env, "CAMELRUN_URL", "https://run.camelai.com"), "/")}/channels/webhook/${var.triage_alarm_channel}"
  http_method         = "POST"
  # A storm of state changes is spread out, not sent at once: the channel has its own cap on top.
  invocation_rate_limit_per_second = 1
}

# This service's alarms only (alarms.tf names them all "<name>-..."), and only changes to ALARM or back to OK:
# INSUFFICIENT_DATA says nothing to act on.
resource "aws_cloudwatch_event_rule" "alarm_webhook" {
  count       = local.triage_alarms ? 1 : 0
  name        = "${var.name}-alarm-webhook"
  description = "CloudWatch alarm state changes of ${var.name}, for the triage agent"
  event_pattern = jsonencode({
    source        = ["aws.cloudwatch"]
    "detail-type" = ["CloudWatch Alarm State Change"]
    detail = {
      alarmName = [{ prefix = "${var.name}-" }]
      state     = { value = ["ALARM", "OK"] }
    }
  })
}

resource "aws_iam_role" "alarm_webhook" {
  count = local.triage_alarms ? 1 : 0
  name  = "${var.name}-alarm-webhook"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = var.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "alarm_webhook" {
  count = local.triage_alarms ? 1 : 0
  name  = "invoke-api-destination"
  role  = aws_iam_role.alarm_webhook[0].name
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "events:InvokeApiDestination", Resource = "${aws_cloudwatch_event_api_destination.alarm_webhook[0].arn}/*" }]
  })
}

resource "aws_cloudwatch_event_target" "alarm_webhook" {
  count    = local.triage_alarms ? 1 : 0
  rule     = aws_cloudwatch_event_rule.alarm_webhook[0].name
  arn      = aws_cloudwatch_event_api_destination.alarm_webhook[0].arn
  role_arn = aws_iam_role.alarm_webhook[0].arn
  # camelRun down: tried again for an hour, then dropped. The alarm's email went out through SNS all the same.
  retry_policy {
    maximum_event_age_in_seconds = 3600
    maximum_retry_attempts       = 10
  }
}
