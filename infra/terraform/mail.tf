# Email from the nodes: camel-builder's bug reports and feedback (report_issue, src/api/issue-reports.ts), to
# issue_report_to. It goes through Amazon SES with camelRun's domain identity mail.camelai.com, which is in this account
# and region already (Easy DKIM, MAIL FROM bounce.mail.camelai.com, out of the SES sandbox; camelRun's
# infra/terraform/ses-mail.tf): nothing to verify or add to DNS here. The task role may send from issue_report_from only.
# Without these settings (or this permission) reports are still stored, in Postgres (issue_reports).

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

locals {
  issue_report_from = "camel-bots@${var.mail_domain}"
  mail_environment = {
    ISSUE_REPORT_TO   = var.issue_report_to != "" ? var.issue_report_to : var.alert_email
    ISSUE_REPORT_FROM = local.issue_report_from
  }
  mail_statements = [{
    Sid       = "SendIssueReports"
    Effect    = "Allow"
    Action    = "ses:SendEmail"
    Resource  = "arn:aws:ses:${var.region}:${var.account_id}:identity/${var.mail_domain}"
    Condition = { StringEquals = { "ses:FromAddress" = local.issue_report_from } }
  }]
}
