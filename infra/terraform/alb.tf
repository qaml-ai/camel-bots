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
