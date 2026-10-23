# Public load balancer in front of the nodes (ecs.tf), behind Cloudflare: bots.camelai.com and bots-next.camelai.com are
# proxied CNAMEs to it (dns.tf), and only Cloudflare's addresses may connect. It terminates TLS with an ACM certificate.

# --- Security group ---

# Only Cloudflare reaches the load balancer, as camelRun's (infra/terraform/alb.tf in qaml-ai/run): the hostname is
# proxied, so Cloudflare's addresses are the only legitimate sources. The ALB is IPv4 only, so only Cloudflare's IPv4
# ranges matter. The list is read at each plan: a range Cloudflare adds shows up as a rule to add.
# This identifies the Cloudflare network, not our account. Custom origin mTLS (origin-mtls.tf) supplies that check.
data "cloudflare_ip_ranges" "cloudflare" {}

resource "aws_security_group" "alb" {
  name        = "${var.name}-alb"
  description = "camel-bots load balancer: HTTPS and HTTP redirect from Cloudflare only"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${var.name}-alb" }
}

resource "aws_vpc_security_group_ingress_rule" "alb_cloudflare" {
  for_each = {
    for pair in setproduct(["https", "http"], data.cloudflare_ip_ranges.cloudflare.ipv4_cidrs) :
    "${pair[0]} ${pair[1]}" => { port = pair[0] == "https" ? 443 : 80, cidr = pair[1], name = upper(pair[0]) }
  }
  security_group_id = aws_security_group.alb.id
  ip_protocol       = "tcp"
  from_port         = each.value.port
  to_port           = each.value.port
  cidr_ipv4         = each.value.cidr
  description       = "${each.value.name} from Cloudflare"
}

resource "aws_vpc_security_group_egress_rule" "alb_to_tasks" {
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = local.app_port
  to_port                      = local.app_port
  description                  = "camel-bots nodes"
}

# --- Access logs ---

resource "aws_s3_bucket" "alb_logs" {
  bucket = "${var.name}-alb-logs-${var.account_id}"
}

resource "aws_s3_bucket_ownership_controls" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "alb_logs" {
  bucket                  = aws_s3_bucket.alb_logs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ALB access logs support SSE-S3 only.
resource "aws_s3_bucket_server_side_encryption_configuration" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = 90
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# us-west-2 predates the logdelivery service principal: logs are written by Elastic Load Balancing's account there.
data "aws_elb_service_account" "main" {}

resource "aws_s3_bucket_policy" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AlbAccessLogs"
        Effect    = "Allow"
        Principal = { AWS = data.aws_elb_service_account.main.arn }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.alb_logs.arn}/${var.name}/AWSLogs/${var.account_id}/*"
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.alb_logs.arn, "${aws_s3_bucket.alb_logs.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.alb_logs]
}

# --- Load balancer ---

resource "aws_lb" "main" {
  name                       = var.name
  load_balancer_type         = "application"
  internal                   = false
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.alb.id]
  idle_timeout               = var.alb_idle_timeout
  drop_invalid_header_fields = true
  enable_deletion_protection = true
  tags                       = { Name = var.name }

  access_logs {
    bucket  = aws_s3_bucket.alb_logs.id
    prefix  = var.name
    enabled = true
  }

  depends_on = [aws_s3_bucket_policy.alb_logs]
}

resource "aws_lb_target_group" "main" {
  name        = var.name
  target_type = "ip"
  protocol    = "HTTP"
  port        = local.app_port
  vpc_id      = aws_vpc.main.id
  # SIGTERM comes once this ends; then the node drains (finishes events, snapshots and releases its bots). Long enough
  # for the longest request through the ALB to finish: previews' long polls (20 s), camel-builder chat's (25 s),
  # camel-builder MCP's turn waits (40 s). At 5 s (and 15 s before), the ALB cut those under way, an ELB 502 each, on
  # every deploy (access logs 2026-10-17: preview?wait=1 open 4-19 s). The ALB ends a target's draining as soon as its
  # requests are done, so a deploy waits this long only behind one; a bot's live log (server-sent events, up to 10
  # minutes) is cut at the end and its page reconnects.
  deregistration_delay = 45

  health_check {
    # 200 while accepting work; 503 once draining. Every 5 s, so a new task is in service about 10 s after it listens.
    path                = "/healthz"
    matcher             = "200"
    interval            = 5
    timeout             = 3
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = { Name = var.name }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = aws_acm_certificate_validation.main.certificate_arn

  # Explicit off supports rollback without deleting the staged trust store.
  # Verify (not passthrough) authenticates the client at the ALB itself.
  mutual_authentication {
    mode                             = var.origin_mtls_enforced ? "verify" : "off"
    trust_store_arn                  = var.origin_mtls_enforced ? one(aws_lb_trust_store.origin[*].arn) : null
    ignore_client_certificate_expiry = var.origin_mtls_enforced ? false : null
  }

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.main.arn
  }
}

# /internal/* is node-to-node forwarding (INTERNAL_SECRET), on the same port as everything else: peers call it on
# each other's private address, never through here.
resource "aws_lb_listener_rule" "internal_not_public" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  condition {
    path_pattern {
      values = ["/internal", "/internal/*"]
    }
  }

  action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      protocol    = "HTTPS"
      port        = "443"
      status_code = "HTTP_301"
    }
  }
}
