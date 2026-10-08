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

resource "cloudflare_dns_record" "app" {
  for_each = toset(local.hostnames)
  zone_id  = data.cloudflare_zone.main.id
  name     = each.key
  type     = "CNAME"
  content  = aws_lb.main.dns_name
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

# The cutover (2026-10-08): bots.camelai.com and its ACM validation record were made by hand for the old deployment
# (camel-bots-production ALB). Adopted here, the CNAME is repointed at this ALB in place, so the name never goes
# away. ACM gives every certificate for a name in this account the same validation record, so that one is unchanged.
# These blocks can go once applied.
import {
  to = cloudflare_dns_record.app["bots.camelai.com"]
  id = "28430f60fad05000f54916dd3b0b0596/987b75eb93c982bc03cbd97194152b79"
}

import {
  to = cloudflare_dns_record.cert_validation["bots.camelai.com"]
  id = "28430f60fad05000f54916dd3b0b0596/c714cd4ebe6003e7d2e74c5e5b15c56e"
}
