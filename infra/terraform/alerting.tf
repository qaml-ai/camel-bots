# Where alarms go (docs/operations/slos.md, "Routing"). Two severities, a topic each in this region (and the critical
# one's twin in us-east-1, where Route 53's health-check metrics are):
# - warning: `${var.name}-alerts` (alarms.tf), emailed to alert_email. Looked at in working hours.
# - critical: `${var.name}-alerts-critical`, emailed to alert_email too, and, once alerts_pager_url is set, to a pager
#   (PagerDuty's CloudWatch integration URL, which confirms its SNS subscription by itself). Someone is woken.
# Either can also post to a Slack channel through AWS Chatbot (alerts_slack_team_id and alerts_slack_channel_id).

variable "alerts_pager_url" {
  description = "HTTPS endpoint the critical topics notify (PagerDuty's Amazon CloudWatch integration URL, https://events.pagerduty.com/integration/<key>/enqueue), or null for none. It confirms the subscription itself."
  type        = string
  default     = null
  validation {
    condition     = var.alerts_pager_url == null || startswith(coalesce(var.alerts_pager_url, "x"), "https://")
    error_message = "alerts_pager_url is an https:// URL."
  }
}

variable "alerts_slack_team_id" {
  description = "Slack workspace id authorized in AWS Chatbot (e.g. T0123ABCD), or null for no Slack alerts."
  type        = string
  default     = null
}

variable "alerts_slack_channel_id" {
  description = "Slack channel id both topics post to (e.g. C0123ABCD), or null for no Slack alerts."
  type        = string
  default     = null
}

resource "aws_sns_topic" "alerts_critical" {
  name = "${var.name}-alerts-critical"
}

resource "aws_sns_topic" "alerts_critical_us_east_1" {
  provider = aws.us_east_1
  name     = "${var.name}-alerts-critical"
}

locals {
  critical_topic_arns = { (var.region) = aws_sns_topic.alerts_critical.arn, "us-east-1" = aws_sns_topic.alerts_critical_us_east_1.arn }
  slack_alerts        = var.alerts_slack_team_id != null && var.alerts_slack_channel_id != null
}

# Email for critical alerts as for warnings (confirm each subscription from its first email).
resource "aws_sns_topic_subscription" "alerts_critical_email" {
  topic_arn = aws_sns_topic.alerts_critical.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_sns_topic_subscription" "alerts_critical_email_us_east_1" {
  provider  = aws.us_east_1
  topic_arn = aws_sns_topic.alerts_critical_us_east_1.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_sns_topic_subscription" "alerts_critical_pager" {
  count                  = var.alerts_pager_url == null ? 0 : 1
  topic_arn              = aws_sns_topic.alerts_critical.arn
  protocol               = "https"
  endpoint               = var.alerts_pager_url
  endpoint_auto_confirms = true
}

resource "aws_sns_topic_subscription" "alerts_critical_pager_us_east_1" {
  count                  = var.alerts_pager_url == null ? 0 : 1
  provider               = aws.us_east_1
  topic_arn              = aws_sns_topic.alerts_critical_us_east_1.arn
  protocol               = "https"
  endpoint               = var.alerts_pager_url
  endpoint_auto_confirms = true
}

data "aws_iam_policy_document" "chatbot_assume" {
  count = local.slack_alerts ? 1 : 0
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["chatbot.amazonaws.com"]
    }
  }
}

# Chatbot only posts; its role may read CloudWatch to render alarm charts, nothing else.
resource "aws_iam_role" "chatbot" {
  count              = local.slack_alerts ? 1 : 0
  name               = "${var.name}-chatbot"
  assume_role_policy = data.aws_iam_policy_document.chatbot_assume[0].json
}

resource "aws_iam_role_policy_attachment" "chatbot_read_only" {
  count      = local.slack_alerts ? 1 : 0
  role       = aws_iam_role.chatbot[0].name
  policy_arn = "arn:aws:iam::aws:policy/CloudWatchReadOnlyAccess"
}

resource "aws_chatbot_slack_channel_configuration" "alerts" {
  count                 = local.slack_alerts ? 1 : 0
  configuration_name    = "${var.name}-alerts"
  iam_role_arn          = aws_iam_role.chatbot[0].arn
  slack_team_id         = var.alerts_slack_team_id
  slack_channel_id      = var.alerts_slack_channel_id
  sns_topic_arns        = [aws_sns_topic.alerts.arn, aws_sns_topic.alerts_critical.arn, aws_sns_topic.alerts_critical_us_east_1.arn]
  guardrail_policy_arns = ["arn:aws:iam::aws:policy/ReadOnlyAccess"]
  logging_level         = "ERROR"
}

output "alerts_critical_topic_arns" {
  description = "The critical alerts topics, by region (subscribe a pager with alerts_pager_url)."
  value       = local.critical_topic_arns
}
