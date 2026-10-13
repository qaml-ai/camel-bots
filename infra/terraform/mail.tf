# Email from the nodes: camel-builder's bug reports and feedback (report_issue, src/api/issue-reports.ts), to
# issue_report_to. It goes through Amazon SES with camelRun's domain identity mail.camelai.com, which is in this account
# and region already (Easy DKIM, MAIL FROM bounce.mail.camelai.com, out of the SES sandbox; camelRun's
# infra/terraform/ses-mail.tf): nothing to verify or add to DNS here. The task role may send from issue_report_from only.
# Without these settings (or this permission) reports are still stored, in Postgres (issue_reports).
#
# Bounces and complaints. SES forwards them to the sender, camel-bots@mail.camelai.com, which nobody reads. So the nodes'
# email can be sent in the configuration set camel-bots-mail, whose one event destination publishes its BOUNCE and
# COMPLAINT events to the SNS topic camel-bots-mail-feedback, which emails mail_feedback_email (support). Nothing here
# changes the identity, which is camelRun's: only messages that name the configuration set use it, and SES's account
# suppression list still applies to them. The route is always there; the nodes use it (SES_CONFIGURATION_SET) only with
# mail_feedback_enabled, once support has confirmed the subscription from its first email. README.md, "Bounces and
# complaints", has the order and the rollback.

variable "mail_domain" {
  description = "The SES domain identity the nodes send from (camelRun's, in this account and region)."
  type        = string
  default     = "mail.camelai.com"
}

variable "issue_report_to" {
  description = "Where camel-builder's bug reports and feedback are emailed (comma separated). Empty: alert_email."
  type        = string
  default     = ""
}

variable "mail_feedback_email" {
  description = "Gets the bounces and complaints of the nodes' email, from the camel-bots-mail-feedback topic (the subscription must be confirmed from its first email)."
  type        = string
  default     = "support@camelai.com"
}

variable "mail_feedback_enabled" {
  description = "Send the nodes' email in the camel-bots-mail configuration set (SES_CONFIGURATION_SET), so its bounces and complaints reach mail_feedback_email. Only once that subscription is confirmed (infra/apply.sh refuses otherwise). Then roll the services."
  type        = bool
  default     = false
}

locals {
  issue_report_from          = "camel-bots@${var.mail_domain}"
  mail_configuration_set     = "${var.name}-mail"
  mail_configuration_set_arn = "arn:aws:ses:${var.region}:${var.account_id}:configuration-set/${local.mail_configuration_set}"
  mail_environment = merge({
    ISSUE_REPORT_TO   = var.issue_report_to != "" ? var.issue_report_to : var.alert_email
    ISSUE_REPORT_FROM = local.issue_report_from
  }, var.mail_feedback_enabled ? { SES_CONFIGURATION_SET = aws_sesv2_configuration_set.mail.configuration_set_name } : {})
  # One statement for both resources. A SendEmail that names a configuration set is authorized against the identity
  # and against the configuration set, and ses:FromAddress is in the request context for both (Service Authorization
  # Reference, SES v2, SendEmail: its identity and configuration-set rows both list the key). So the condition holds
  # for each, and the role still sends from issue_report_from only, in the set or not; splitting the statement would
  # change nothing. The set's ARN is spelled out, not read from the resource, so the plan shows the whole policy.
  mail_statements = [{
    Sid       = "SendIssueReports"
    Effect    = "Allow"
    Action    = "ses:SendEmail"
    Resource  = ["arn:aws:ses:${var.region}:${var.account_id}:identity/${var.mail_domain}", local.mail_configuration_set_arn]
    Condition = { StringEquals = { "ses:FromAddress" = local.issue_report_from } }
  }]
}

# Unset options are SES's defaults: sending on, TLS optional, the account's suppression list (BOUNCE, COMPLAINT).
resource "aws_sesv2_configuration_set" "mail" {
  configuration_set_name = local.mail_configuration_set
}

# Standard, and not encrypted: SES could publish to an encrypted topic only with a customer managed key that lets it.
resource "aws_sns_topic" "mail_feedback" {
  name = "${var.name}-mail-feedback"
}

# Only SES, and only for this account's camel-bots-mail. This replaces the topic's default policy; the account's own
# principals keep what their IAM policies give them.
resource "aws_sns_topic_policy" "mail_feedback" {
  arn = aws_sns_topic.mail_feedback.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "SesPublishesMailFeedback"
      Effect    = "Allow"
      Principal = { Service = "ses.amazonaws.com" }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.mail_feedback.arn
      Condition = {
        StringEquals = {
          "AWS:SourceAccount" = var.account_id
          "AWS:SourceArn"     = local.mail_configuration_set_arn
        }
      }
    }]
  })
}

# Pending until someone at mail_feedback_email clicks "Confirm subscription" in its first email: Terraform cannot
# confirm it. SNS deletes an unconfirmed one after 48 hours, and every notification has an unsubscribe link; either
# way, the next apply subscribes the address again (a new confirmation email).
resource "aws_sns_topic_subscription" "mail_feedback_email" {
  topic_arn = aws_sns_topic.mail_feedback.arn
  protocol  = "email"
  endpoint  = var.mail_feedback_email
}

resource "aws_sesv2_configuration_set_event_destination" "mail_feedback" {
  configuration_set_name = aws_sesv2_configuration_set.mail.configuration_set_name
  event_destination_name = "bounces-and-complaints"

  event_destination {
    enabled              = true
    matching_event_types = ["BOUNCE", "COMPLAINT"]
    sns_destination {
      topic_arn = aws_sns_topic.mail_feedback.arn
    }
  }

  # SES must be allowed to publish to the topic before it becomes a destination.
  depends_on = [aws_sns_topic_policy.mail_feedback]
}
