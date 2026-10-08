# bots-next.camelai.com: an ACM certificate validated through Cloudflare, and a proxied Cloudflare CNAME to the ALB,
# as camelRun's run.camelai.com (dns-primary.tf in qaml-ai/run). Cloudflare connects to the ALB by this name over
# HTTPS (the camelai.com zone's SSL mode is Full), and the certificate also satisfies Full (strict). bots.camelai.com
# is not managed here: it stays on the old deployment until the cutover.

data "cloudflare_zone" "main" {
  filter = { name = var.zone }
}

resource "aws_acm_certificate" "main" {
  domain_name       = var.hostname
  validation_method = "DNS"
  tags              = { Name = var.name }

  lifecycle {
    create_before_destroy = true
  }
}

resource "cloudflare_dns_record" "cert_validation" {
  for_each = {
    for option in aws_acm_certificate.main.domain_validation_options : option.domain_name => option
  }
  zone_id = data.cloudflare_zone.main.id
  name    = trimsuffix(each.value.resource_record_name, ".")
  type    = each.value.resource_record_type
  content = trimsuffix(each.value.resource_record_value, ".")
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${var.hostname} (${var.name} ALB)"
}

resource "aws_acm_certificate_validation" "main" {
  certificate_arn         = aws_acm_certificate.main.arn
  validation_record_fqdns = [for record in cloudflare_dns_record.cert_validation : record.name]
}

resource "cloudflare_dns_record" "main" {
  zone_id = data.cloudflare_zone.main.id
  name    = var.hostname
  type    = "CNAME"
  content = aws_lb.main.dns_name
  ttl     = 1
  proxied = true
  comment = "${var.name} ALB"

  # Only once the ALB can answer for the name.
  depends_on = [aws_lb_listener.https]
}
