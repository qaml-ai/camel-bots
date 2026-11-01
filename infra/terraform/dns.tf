# The app's names: hostname (bots.camelai.com, PUBLIC_URL) and aliases (bots-next.camelai.com, where it was verified
# before the cutover). One ACM certificate covers them all, validated through Cloudflare, and each is a proxied
# Cloudflare CNAME to the ALB, as camelRun's names (dns.tf, dns-primary.tf in qaml-ai/run). Cloudflare connects to the
# ALB by the name over HTTPS (the camelai.com zone's SSL mode is Full), and the certificate also satisfies Full
# (strict).

locals {
  hostnames = concat([var.hostname], var.aliases)
}

data "cloudflare_zone" "main" {
  filter = { name = var.zone }
}

resource "aws_acm_certificate" "main" {
  domain_name               = var.hostname
  subject_alternative_names = var.aliases
  validation_method         = "DNS"
  tags                      = { Name = var.name }

  lifecycle {
    create_before_destroy = true
  }
}

# Keyed by name, which is known at plan time even while the certificate (and so its validation options) is new.
resource "cloudflare_dns_record" "cert_validation" {
  for_each = toset(local.hostnames)
  zone_id  = data.cloudflare_zone.main.id
  name     = trimsuffix(one([for option in aws_acm_certificate.main.domain_validation_options : option.resource_record_name if option.domain_name == each.key]), ".")
  type     = "CNAME"
  content  = trimsuffix(one([for option in aws_acm_certificate.main.domain_validation_options : option.resource_record_value if option.domain_name == each.key]), ".")
  ttl      = 60
  proxied  = false
  comment  = "ACM validation for ${each.key} (${var.name} ALB)"
}

resource "aws_acm_certificate_validation" "main" {
  certificate_arn         = aws_acm_certificate.main.arn
  validation_record_fqdns = [for record in cloudflare_dns_record.cert_validation : record.name]
}

# The load balancer behind the application's hostnames: the parallel mTLS origin (origin-mtls-parallel.tf), which has
# taken every request since 2026-10-23. The original (alb.tf) is still declared but carries no traffic, and stage 2 of
# its retirement deletes it (origin-mtls.md). Until then both remain valid targets.
locals {
  # Null before the parallel origin exists (`origin_mtls_parallel_enabled = false`).
  parallel_dns_name = one(aws_lb.origin_mtls_parallel[*].dns_name)
  origin_dns_name   = local.parallel_dns_name != null ? local.parallel_dns_name : aws_lb.main.dns_name
}

resource "cloudflare_dns_record" "app" {
  zone_id  = data.cloudflare_zone.main.id
  for_each = toset(local.hostnames)
  name     = each.key
  type     = "CNAME"
  content  = local.origin_dns_name
  ttl      = 1
  proxied  = true
  comment  = "${var.name} ALB"

  # Only once the ALB serves a certificate for the name.
  depends_on = [aws_lb_listener.https]
}

moved {
  from = cloudflare_dns_record.main
  to   = cloudflare_dns_record.app["bots-next.camelai.com"]
}
