# Alarms, to an SNS topic that emails alert_email (confirm the subscription from the first email).

resource "aws_sns_topic" "alerts" {
  name = "${var.name}-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

locals {
  alarm_topics = [aws_sns_topic.alerts.arn]

  # The original load balancer (alb.tf) and the target group the nodes register in. It is still one of Cloudflare's
  # pools while `origin_mtls_original_fallback` is on, so its own 5xx still mean a sick origin; it is no longer where
  # the traffic is measured.
  original_ingress = {
    LoadBalancer = aws_lb.main.arn_suffix
    TargetGroup  = aws_lb_target_group.main.arn_suffix
  }

  # The ALB that serves bots.camelai.com. Since the 2026-10-23 cutover Cloudflare sends every request to the parallel
  # mTLS origin (origin-mtls-parallel.tf), so this is that one; null before it exists, and the original measures then.
  #
  # Until 2026-11-01 these alarms measured the original, which by then only answered Cloudflare's health probes (4,316
  # requests a day, flat, all `Cloudflare-Traffic-Manager`). The 1,770 ELB 5xx on 2026-10-24 raised nothing, and
  # target_5xx_rate reported "no datapoints were received": the alerting did not follow the traffic when it moved.
  parallel_ingress = one([
    for i, lb in aws_lb.origin_mtls_parallel : {
      LoadBalancer = lb.arn_suffix
      TargetGroup  = aws_lb_target_group.origin_mtls_parallel[i].arn_suffix
    }
  ])
  serving_ingress = local.parallel_ingress == null ? local.original_ingress : local.parallel_ingress
}

resource "aws_cloudwatch_metric_alarm" "unhealthy_hosts" {
  alarm_name          = "${var.name}-unhealthy-hosts"
  alarm_description   = "A camel-bots node has failed its /healthz check for 3 minutes"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  dimensions          = local.serving_ingress
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}

# 5xx the ALB generates itself (no healthy target, target reset or timeout).
resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  alarm_name          = "${var.name}-alb-5xx"
  alarm_description   = "The load balancer returned 5xx (502/503/504) to clients"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_ELB_5XX_Count"
  dimensions          = { LoadBalancer = local.serving_ingress.LoadBalancer }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}

# The nodes' 5xx as a share of requests: over 5% in each of two 5-minute periods, once there are at least 20 requests.
resource "aws_cloudwatch_metric_alarm" "target_5xx_rate" {
  alarm_name          = "${var.name}-target-5xx-rate"
  alarm_description   = "Over 5% of requests to camel-bots nodes returned 5xx"
  evaluation_periods  = 2
  threshold           = 5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics

  metric_query {
    id          = "rate"
    expression  = "IF(requests >= 20, 100 * errors / requests, 0)"
    label       = "5xx %"
    return_data = true
  }
  metric_query {
    id = "errors"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      dimensions  = local.serving_ingress
      stat        = "Sum"
      period      = 300
    }
  }
  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "RequestCount"
      dimensions  = local.serving_ingress
      stat        = "Sum"
      period      = 300
    }
  }
}

# The original load balancer's own 5xx, while it is still a Cloudflare pool. Same shape as the two above; the names
# say "original" so a reader can tell which origin fired. Delete these with the load balancer (origin-mtls.md).
resource "aws_cloudwatch_metric_alarm" "original_alb_5xx" {
  alarm_name          = "${var.name}-original-alb-5xx"
  alarm_description   = "The original load balancer returned 5xx (502/503/504) to clients"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_ELB_5XX_Count"
  dimensions          = { LoadBalancer = local.original_ingress.LoadBalancer }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}

# The original load balancer's nodes' 5xx as a share of its requests: it answers Cloudflare's health probes when the
# traffic is elsewhere, so a rate here means the probes themselves are failing (the fallback is sick).
resource "aws_cloudwatch_metric_alarm" "original_target_5xx_rate" {
  alarm_name          = "${var.name}-original-target-5xx-rate"
  alarm_description   = "Over 5% of requests to the original load balancer's nodes returned 5xx"
  evaluation_periods  = 2
  threshold           = 5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics

  metric_query {
    id          = "rate"
    expression  = "IF(requests >= 20, 100 * errors / requests, 0)"
    label       = "5xx %"
    return_data = true
  }
  metric_query {
    id = "errors"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      dimensions  = local.original_ingress
      stat        = "Sum"
      period      = 300
    }
  }
  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "RequestCount"
      dimensions  = local.original_ingress
      stat        = "Sum"
      period      = 300
    }
  }
}

# One-minute periods: on 2026-10-26 nodes went from normal to out of memory within a few minutes.
resource "aws_cloudwatch_metric_alarm" "memory" {
  for_each            = aws_ecs_service.app
  alarm_name          = "${each.value.name}-memory"
  alarm_description   = "${each.value.name} tasks are above 85% memory"
  namespace           = "AWS/ECS"
  metric_name         = "MemoryUtilization"
  dimensions          = { ClusterName = aws_ecs_cluster.main.name, ServiceName = each.value.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  threshold           = 85
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}

resource "aws_cloudwatch_metric_alarm" "database_cpu" {
  alarm_name          = "${var.name}-database-cpu"
  alarm_description   = "The camel-bots Postgres is above 80% CPU for 15 minutes"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  threshold           = 80
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}

# A burstable instance held to its baseline once its CPU credits run out.
resource "aws_cloudwatch_metric_alarm" "database_cpu_credits" {
  alarm_name          = "${var.name}-database-cpu-credits"
  alarm_description   = "The camel-bots Postgres is running out of CPU credits; move to a larger class"
  namespace           = "AWS/RDS"
  metric_name         = "CPUCreditBalance"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 3
  threshold           = 30
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}

# Storage autoscales to max_allocated_storage (200 GB); this fires near the top or if it cannot grow.
resource "aws_cloudwatch_metric_alarm" "database_storage" {
  alarm_name          = "${var.name}-database-storage"
  alarm_description   = "The camel-bots Postgres has under 5 GB of free storage"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 5 * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}

# Postgres keeps its working set in memory: as the data outgrows the instance, it swaps and every query slows.
resource "aws_cloudwatch_metric_alarm" "database_memory" {
  alarm_name          = "${var.name}-database-memory"
  alarm_description   = "The camel-bots Postgres has under 256 MB of freeable memory for 15 minutes; move to a larger class"
  namespace           = "AWS/RDS"
  metric_name         = "FreeableMemory"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 3
  threshold           = 256 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}

# Swap in use: the working set no longer fits, whatever the freeable memory says.
resource "aws_cloudwatch_metric_alarm" "database_swap" {
  alarm_name          = "${var.name}-database-swap"
  alarm_description   = "The camel-bots Postgres has over 256 MB of swap in use for 15 minutes; move to a larger class"
  namespace           = "AWS/RDS"
  metric_name         = "SwapUsage"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 3
  threshold           = 256 * 1024 * 1024
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics
}
