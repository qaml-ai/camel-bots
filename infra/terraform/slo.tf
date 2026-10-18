# Service level objectives, their burn-rate alarms, the watcher's alarms, the public health check and the SLO dashboard
# (docs/operations/slos.md). The SLIs are the nodes' EMF lines (src/ops/metrics.ts, namespace CamelBots, on while
# METRICS=emf) and the load balancer's metrics.
#
# Each SLO is a share of good events over a 30-day budget (1 - objective). Its burn rate is the bad share now divided
# by that budget: 1 spends the budget in exactly 30 days, 14.4 spends 2% of it in an hour. Alarms are the multiwindow
# pair from Google's SRE workbook, as composites of two windows each, so a short spike alone never alarms and a long
# window stops alarming soon after the problem ends:
# - critical (paging): burn over 14.4 over 1 hour and over 5 minutes;
# - warning: burn over 6 over 6 hours and over 30 minutes.
# The windows are CloudWatch periods, aligned to the clock (a 1-hour window is the hour so far), not sliding. A window
# with fewer events than its `min` counts as burning nothing, so a few failures at night do not page. camelRun's
# slo.tf is the same shape.
#
# The windows' own alarms are named slo-window-…, not camel-bots-…: camel-triage files issues from alarms named
# TRIAGE_ALARM_PREFIXES, and a window alone is not a problem. The composites are camel-bots-slo-….
#
# Adding an SLO is one entry in local.slos: its metrics (by id), the bad and total expressions over those ids, and the
# least traffic each window needs.

locals {
  slo_windows = {
    "1h"  = { period = 3600, burn = 14.4, severity = "critical" }
    "5m"  = { period = 300, burn = 14.4, severity = "critical" }
    "6h"  = { period = 21600, burn = 6, severity = "warning" }
    "30m" = { period = 1800, burn = 6, severity = "warning" }
  }
  slo_pairs = { critical = ["1h", "5m"], warning = ["6h", "30m"] }

  lb_metric = { LoadBalancer = aws_lb.main.arn_suffix }
  person    = { Source = "person" }

  slos = {
    # 5xx from the nodes and from the ALB itself, of every request (the dashboard API, the interactions endpoint, the
    # web app, MCP). The 7 days to 2026-10-17: 137 node and 187 ALB 5xx of 512k requests (0.063%; the worst day 0.14%,
    # the DB failover). So 99.9%; critical at 1.44% for an hour.
    api = {
      title       = "API availability"
      description = "5xx (node or ALB) share of requests to bots.camelai.com"
      objective   = 0.999
      metrics = {
        target = { namespace = "AWS/ApplicationELB", name = "HTTPCode_Target_5XX_Count", dimensions = local.lb_metric }
        elb    = { namespace = "AWS/ApplicationELB", name = "HTTPCode_ELB_5XX_Count", dimensions = local.lb_metric }
        req    = { namespace = "AWS/ApplicationELB", name = "RequestCount", dimensions = local.lb_metric }
      }
      bad   = "FILL(target, 0) + FILL(elb, 0)"
      total = "FILL(req, 0)"
      min   = { "1h" = 600, "5m" = 100, "6h" = 3600, "30m" = 300 }
    }
    # Slash commands, buttons, menus and forms answered with a 5xx or after Discord's 3 seconds ("This interaction
    # failed"), and handlers' replies Discord didn't know the interaction for (its ack never landed), of the
    # interactions answered. About 3,300 a day on 2026-10-17; interaction_late (over 2 s old or 1 s to ack, a superset)
    # was 5-30 a day and interaction_unknown_webhook 2-22. So 99.5%; critical at 7.2% for an hour.
    interactions = {
      title       = "Interaction acks"
      description = "Share of interactions answered with a 5xx, past 3 s, or whose webhook Discord didn't know"
      objective   = 0.995
      metrics = {
        failed  = { namespace = "CamelBots", name = "FailedInteractions", dimensions = {} }
        unknown = { namespace = "CamelBots", name = "UnknownWebhooks", dimensions = {} }
        all     = { namespace = "CamelBots", name = "Interactions", dimensions = {} }
      }
      bad   = "FILL(failed, 0) + FILL(unknown, 0)"
      total = "FILL(all, 0)"
      min   = { "1h" = 30, "5m" = 10, "6h" = 100, "30m" = 20 }
    }
    # Bot events the platform failed: the runtime or a commit failed (reason host), or the event's owner could not be
    # reached (event_not_run, retried), of all events run. A bot's own errors and limits are not ours. About 60k
    # events a day; event_not_run was 8-51 a day (231 on 2026-10-14). 99.5% to start: tighten once a week of
    # FailedEvents is known.
    events = {
      title       = "Bot events"
      description = "Share of bot events that failed on our side (host failures, owner unreachable)"
      objective   = 0.995
      metrics = {
        failed = { namespace = "CamelBots", name = "FailedEvents", dimensions = {} }
        all    = { namespace = "CamelBots", name = "Events", dimensions = {} }
      }
      bad   = "FILL(failed, 0)"
      total = "FILL(all, 0)"
      min   = { "1h" = 200, "5m" = 50, "6h" = 1000, "30m" = 100 }
    }
    # Events people sent (messages, commands, buttons, reactions, joins: not schedules or agents' turns) whose handler
    # started over 3 s after the event (src/ops/metrics.ts SLOW_EVENT_MS): the inbox, routing and a busy bot's queue.
    # 99%: tighten once EventDelayMs's baseline is known.
    event_latency = {
      title       = "Event latency"
      description = "Share of people's events whose handler started over 3 s after the event"
      objective   = 0.99
      metrics = {
        slow = { namespace = "CamelBots", name = "SlowEvents", dimensions = local.person }
        all  = { namespace = "CamelBots", name = "Events", dimensions = local.person }
      }
      bad   = "FILL(slow, 0)"
      total = "FILL(all, 0)"
      min   = { "1h" = 100, "5m" = 20, "6h" = 500, "30m" = 50 }
    }
    # Bots' agent turns (ctx.agent) refused at one of camelRun's limits or failing at start, and turns camelRun failed
    # or its tenant cap stopped, of the turns asked for. A bot's own budget and mistakes are not ours. About 1,000 agent
    # turns a day. 98%: on 2026-10-17 the definitions limit refused every bot with agents for 38 minutes, which is
    # well past 28.8% for the hour.
    agent_turns = {
      title       = "Agent turns"
      description = "Share of bots' agent turns refused at camelRun's limits or failed by camelRun"
      objective   = 0.98
      metrics = {
        start_failed = { namespace = "CamelBots", name = "FailedTurnStarts", dimensions = {} }
        end_failed   = { namespace = "CamelBots", name = "FailedTurnEnds", dimensions = {} }
        starts       = { namespace = "CamelBots", name = "TurnStarts", dimensions = {} }
      }
      bad   = "FILL(start_failed, 0) + FILL(end_failed, 0)"
      total = "FILL(starts, 0)"
      min   = { "1h" = 10, "5m" = 5, "6h" = 30, "30m" = 10 }
    }
  }

  slo_children = merge([for slo, spec in local.slos : { for window, w in local.slo_windows : "${slo}-${window}" => merge(w, { slo = slo, window = window, spec = spec }) }]...)
  slo_metric   = { for slo, spec in local.slos : slo => [for id, m in spec.metrics : concat([m.namespace, m.name], flatten([for k, v in m.dimensions : [k, v]]), [{ id = id, stat = "Sum", visible = false }])] }
}

# One alarm per SLO and window, with no actions: the composites below carry them.
resource "aws_cloudwatch_metric_alarm" "slo_window" {
  for_each            = local.slo_children
  alarm_name          = "slo-window-${var.name}-${each.value.slo}-${each.value.window}"
  alarm_description   = "${each.value.spec.title}: burn rate over ${each.value.burn} in the last ${each.value.window} (objective ${each.value.spec.objective * 100}%). One window of the ${each.value.severity} composite ${var.name}-slo-${each.value.slo}-${each.value.severity}."
  evaluation_periods  = 1
  threshold           = each.value.burn
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "burn"
    expression  = "IF(${each.value.spec.total} >= ${each.value.spec.min[each.value.window]}, (${each.value.spec.bad}) / (${each.value.spec.total}), 0) / (1 - ${each.value.spec.objective})"
    label       = "${each.value.spec.title} burn rate (${each.value.window})"
    return_data = true
  }
  dynamic "metric_query" {
    for_each = each.value.spec.metrics
    content {
      id = metric_query.key
      metric {
        namespace   = metric_query.value.namespace
        metric_name = metric_query.value.name
        dimensions  = metric_query.value.dimensions
        stat        = "Sum"
        period      = each.value.period
      }
    }
  }
}

resource "aws_cloudwatch_composite_alarm" "slo" {
  for_each          = merge([for slo, spec in local.slos : { for severity, windows in local.slo_pairs : "${slo}-${severity}" => { slo = slo, spec = spec, severity = severity, windows = windows } }]...)
  alarm_name        = "${var.name}-slo-${each.value.slo}-${each.value.severity}"
  alarm_description = "${each.value.spec.title} (${each.value.spec.description}; objective ${each.value.spec.objective * 100}% over 30 days) is burning its error budget ${local.slo_windows[each.value.windows[0]].burn}x over both ${join(" and ", each.value.windows)}. Dashboard ${var.name}-slo; runbook: docs/operations/slos.md."
  alarm_rule        = join(" AND ", [for window in each.value.windows : "ALARM(\"${aws_cloudwatch_metric_alarm.slo_window["${each.value.slo}-${window}"].alarm_name}\")"])
  alarm_actions     = each.value.severity == "critical" ? local.critical_topics : local.alarm_topics
  ok_actions        = each.value.severity == "critical" ? local.critical_topics : local.alarm_topics
}

# --- The watcher (src/ops/watcher.ts) ---

# Its rounds as a heartbeat: none for 20 minutes means no node holds its lease or every node is down, and nothing else
# of ours would say so (its own findings and emails stop with it).
resource "aws_cloudwatch_metric_alarm" "watcher_heartbeat" {
  alarm_name          = "${var.name}-watcher-heartbeat"
  alarm_description   = "The ops watcher has not finished a round for 20 minutes (ops_watcher_round, every 5 minutes): its checks and alerts are off. Look at scripts/ops.ts health and the nodes' logs (ops_watcher_failed)."
  namespace           = "CamelBots"
  metric_name         = "WatcherRounds"
  statistic           = "Sum"
  period              = 600
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.critical_topics
  ok_actions          = local.critical_topics
}

# The watcher's platform faults page as they come due (each once, src/ops/watcher.ts newFaults): the definitions limit,
# camelRun refusing bots' turns, the inbox dropping events, the smoke failing, the gateway gone. Its email says which.
# No OK action: the count is back to 0 the next round, while the fault may well go on (its resolved email says when it
# is over).
resource "aws_cloudwatch_metric_alarm" "critical_faults" {
  alarm_name          = "${var.name}-critical-faults"
  alarm_description   = "The ops watcher opened a critical platform fault (CriticalFaults). Its email to OPS_ALERT_TO says which; scripts/ops.ts findings lists them; docs/operations/observability.md has each check's first step."
  namespace           = "CamelBots"
  metric_name         = "CriticalFaults"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.critical_topics
}

resource "aws_cloudwatch_metric_alarm" "warn_faults" {
  alarm_name          = "${var.name}-warn-faults"
  alarm_description   = "The ops watcher opened a platform fault of severity warn (WarnFaults). Its email says which; scripts/ops.ts findings lists them."
  namespace           = "CamelBots"
  metric_name         = "WarnFaults"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
}

# Over half of bots' agent turns refused for their day's credit, across bots, in two 15-minute windows (at least 20
# turns each): one bot out of budget is its owner's, most of them at once is camelRun's credit check (the 2026-10-15
# credits outage refused every turn this way while each looked like a bot's own budget).
resource "aws_cloudwatch_metric_alarm" "credit_refusals_wide" {
  alarm_name          = "${var.name}-credit-refusals-wide"
  alarm_description   = "Over half of bots' agent turns were refused for credit in two 15-minute windows (TurnStartsBy Outcome=budget): likely camelRun's end-user credit check, not owners' budgets. Compare camelRun's limit alarms; docs/operations/slos.md."
  evaluation_periods  = 2
  threshold           = 0.5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_topics
  ok_actions          = local.alarm_topics

  metric_query {
    id          = "share"
    expression  = "IF(FILL(starts, 0) >= 20, FILL(budget, 0) / starts, 0)"
    label       = "Turns refused for credit (share)"
    return_data = true
  }
  metric_query {
    id = "budget"
    metric {
      namespace   = "CamelBots"
      metric_name = "TurnStartsBy"
      dimensions  = { Outcome = "budget" }
      stat        = "Sum"
      period      = 900
    }
  }
  metric_query {
    id = "starts"
    metric {
      namespace   = "CamelBots"
      metric_name = "TurnStarts"
      stat        = "Sum"
      period      = 900
    }
  }
}

# --- The public health check: from outside AWS's network and ours, every 30 s from several regions ---

resource "aws_route53_health_check" "healthz" {
  type              = "HTTPS"
  fqdn              = var.hostname
  port              = 443
  resource_path     = "/healthz"
  request_interval  = 30
  failure_threshold = 3
  enable_sni        = true
  tags              = { Name = "${var.name}-healthz" }
}

resource "aws_cloudwatch_metric_alarm" "healthz" {
  provider            = aws.us_east_1
  alarm_name          = "${var.name}-healthz"
  alarm_description   = "Route 53's health check of https://${var.hostname}/healthz is failing for 3 minutes (DNS, Cloudflare, the ALB or every node)"
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  dimensions          = { HealthCheckId = aws_route53_health_check.healthz.id }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts_critical_us_east_1.arn]
  ok_actions          = [aws_sns_topic.alerts_critical_us_east_1.arn]
}

# --- The dashboard ---

locals {
  cb              = "CamelBots"
  capacity_search = "SEARCH('{CamelBots,Limit} MetricName=\"CapacityUsedPct\"', 'Maximum', 300)"
  slo_rows        = length(local.slos)
}

resource "aws_cloudwatch_dashboard" "slo" {
  dashboard_name = "${var.name}-slo"
  dashboard_body = jsonencode({
    widgets = concat(
      [{ type = "text", x = 0, y = 0, width = 24, height = 2, properties = { markdown = "## ${var.name}: SLOs, latency, capacity\nEach SLO's good share (1 hour) against its objective, and its burn rate (1 spends the 30-day budget in 30 days; 14.4 over an hour pages, 6 over 6 hours warns). docs/operations/slos.md; infra/terraform/slo.tf. Critical alarms go to SNS `${aws_sns_topic.alerts_critical.name}`, warnings to `${aws_sns_topic.alerts.name}`." } }],
      flatten([for i, slo in keys(local.slos) : [
        { type = "metric", x = 0, y = 2 + i * 6, width = 12, height = 6, properties = {
          title       = "${local.slos[slo].title}: good share, 1 h (objective ${local.slos[slo].objective * 100}%)", region = var.region, view = "timeSeries",
          annotations = { horizontal = [{ value = local.slos[slo].objective, label = "objective" }] },
          metrics     = concat(local.slo_metric[slo], [[{ expression = "IF(${local.slos[slo].total} > 0, 1 - (${local.slos[slo].bad}) / (${local.slos[slo].total}), 1)", id = "good", label = "good share" }]]),
        period = 3600 } },
        { type = "metric", x = 12, y = 2 + i * 6, width = 12, height = 6, properties = {
          title       = "${local.slos[slo].title}: burn rate", region = var.region, view = "timeSeries",
          annotations = { horizontal = [{ value = 14.4, label = "critical (1 h, 5 min)" }, { value = 6, label = "warning (6 h, 30 min)" }] },
          metrics     = concat([[{ expression = "IF(${local.slos[slo].total} > 0, (${local.slos[slo].bad}) / (${local.slos[slo].total}), 0) / (1 - ${local.slos[slo].objective})", id = "burn", label = "burn rate (5 min)" }]], local.slo_metric[slo]),
        period = 300 } },
      ]]),
      [
        { type = "metric", x = 0, y = 2 + local.slo_rows * 6, width = 8, height = 6, properties = { title = "People's events: delay to handler start (ms)", region = var.region, view = "timeSeries",
          metrics = [
            [local.cb, "EventDelayMs", "Source", "person", { stat = "p50", label = "p50" }],
            [local.cb, "EventDelayMs", "Source", "person", { stat = "p95", label = "p95" }],
            [local.cb, "EventHandledMs", "Source", "person", { stat = "p50", label = "handled p50" }],
            [local.cb, "EventHandledMs", "Source", "person", { stat = "p95", label = "handled p95" }],
        ], period = 300 } },
        { type = "metric", x = 8, y = 2 + local.slo_rows * 6, width = 8, height = 6, properties = { title = "Interactions: ack and Discord's delay (ms)", region = var.region, view = "timeSeries",
          metrics = [
            [local.cb, "InteractionAckMs", { stat = "p50", label = "ack p50" }],
            [local.cb, "InteractionAckMs", { stat = "p95", label = "ack p95" }],
            [local.cb, "InteractionAgeMs", { stat = "p95", label = "age on arrival p95" }],
            [local.cb, "Interactions", { stat = "Sum", label = "interactions", yAxis = "right" }],
        ], period = 300 } },
        { type = "metric", x = 16, y = 2 + local.slo_rows * 6, width = 8, height = 6, properties = { title = "Events by outcome; agent turns by outcome", region = var.region, view = "timeSeries", stacked = true,
          metrics = [
            [{ expression = "SEARCH('{CamelBots,Outcome} MetricName=\"EventsBy\" NOT Outcome=\"ok\"', 'Sum', 300)", id = "e", label = "" }],
            [{ expression = "SEARCH('{CamelBots,Outcome} MetricName=\"TurnStartsBy\" NOT Outcome=\"started\"', 'Sum', 300)", id = "s", label = "" }],
            [{ expression = "SEARCH('{CamelBots,Outcome} MetricName=\"TurnEndsBy\" NOT Outcome=\"done\"', 'Sum', 300)", id = "t", label = "" }],
        ] } },
        { type = "metric", x = 0, y = 8 + local.slo_rows * 6, width = 12, height = 6, properties = { title = "Capacity: share of each limit used (%)", region = var.region, view = "timeSeries",
          annotations = { horizontal = [{ value = 70, label = "warn" }, { value = 85, label = "critical" }] }, yAxis = { left = { min = 0, max = 100 } },
        metrics = [[{ expression = local.capacity_search, id = "c", label = "" }]] } },
        { type = "metric", x = 12, y = 8 + local.slo_rows * 6, width = 12, height = 6, properties = { title = "Watcher: rounds, new platform faults, smokes", region = var.region, view = "timeSeries",
          metrics = [
            [local.cb, "WatcherRounds", { stat = "Sum", label = "rounds" }],
            [local.cb, "CriticalFaults", { stat = "Sum", label = "critical faults", yAxis = "right" }],
            [local.cb, "WarnFaults", { stat = "Sum", label = "warn faults", yAxis = "right" }],
            [local.cb, "FailedSmokes", "Trigger", "periodic", { stat = "Sum", label = "periodic smoke failed", yAxis = "right" }],
            [local.cb, "FailedSmokes", "Trigger", "deploy", { stat = "Sum", label = "deploy smoke failed", yAxis = "right" }],
        ], period = 1800 } },
      ],
    )
  })
}
