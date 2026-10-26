# The nodes service scales on CPU or memory (whichever asks for more), between node_count and node_max_count tasks; the gateway service stays at
# gateway_count (each of its tasks sized to hold every connection alone). A task scaled in drains as in a deploy (SIGTERM, then its bots
# are released to the other nodes). An apply sets desired_count back to node_count, and autoscaling scales out again
# from there.

resource "aws_appautoscaling_target" "nodes" {
  count              = var.node_count > 0 ? 1 : 0
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.app["nodes"].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.node_count
  max_capacity       = max(var.node_count, var.node_max_count)
}

resource "aws_appautoscaling_policy" "nodes_cpu" {
  count              = var.node_count > 0 ? 1 : 0
  name               = "${var.name}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.nodes[0].service_namespace
  resource_id        = aws_appautoscaling_target.nodes[0].resource_id
  scalable_dimension = aws_appautoscaling_target.nodes[0].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value = var.node_cpu_target
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
    # Out within a minute; in only after 5 quiet minutes, since each scale-in moves bots.
    scale_out_cooldown = 60
    scale_in_cooldown  = 300
  }
}

# More nodes spread the bots and lower each node's baseline. A single flooded bot stays on its owner, so the
# backlog cap is what protects that node; this is the backstop for broad growth (the 2026-10-26 OOM).
resource "aws_appautoscaling_policy" "nodes_memory" {
  count              = var.node_count > 0 ? 1 : 0
  name               = "${var.name}-memory"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.nodes[0].service_namespace
  resource_id        = aws_appautoscaling_target.nodes[0].resource_id
  scalable_dimension = aws_appautoscaling_target.nodes[0].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value = var.node_memory_target
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageMemoryUtilization"
    }
    scale_out_cooldown = 60
    scale_in_cooldown  = 300
  }
}
