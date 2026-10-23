# All cloud calls are mocked; these plans never read production or apply resources.
# Target trust configuration: including the HTTPS listener reaches legacy DNS
# import blocks, which OpenTofu 1.12 cannot execute in a mocked test context.
# The full listener schema is checked by tofu validate.
mock_provider "aws" {
  mock_resource "aws_lb_trust_store" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-west-2:904534089871:truststore/test/1234567890123456" }
  }
}
mock_provider "cloudflare" {}
mock_provider "random" {}

run "default_does_not_enforce_or_create_trust" {
  command = plan
  plan_options { target = [aws_lb_trust_store.origin] }
  assert {
    condition     = length(aws_lb_trust_store.origin) == 0
    error_message = "Default must preserve availability without creating trust resources."
  }
}
run "stage_without_enforcement" {
  command = plan
  plan_options { target = [aws_lb_trust_store.origin] }
  variables {
    origin_mtls_ca_bucket  = "test-origin-ca"
    origin_mtls_ca_key     = "origin-ca.pem"
    origin_mtls_ca_version = "v1"
  }
  assert {
    condition     = length(aws_lb_trust_store.origin) == 1 && aws_lb_trust_store.origin[0].ca_certificates_bundle_s3_object_version == "v1"
    error_message = "Staging must pin the CA version without requiring client certificates."
  }
}
run "enforcement_requires_staged_trust" {
  command = plan
  plan_options { target = [aws_lb_trust_store.origin] }
  variables {
    origin_mtls_ca_bucket  = "test-origin-ca"
    origin_mtls_ca_key     = "origin-ca.pem"
    origin_mtls_ca_version = "v1"
    origin_mtls_enforced   = true
  }
  assert {
    condition     = length(aws_lb_trust_store.origin) == 1 && aws_lb_trust_store.origin[0].ca_certificates_bundle_s3_object_version == "v1"
    error_message = "Enforcement must retain the configured, version-pinned trust store."
  }
}
run "reject_enforcement_without_ca" {
  command = plan
  plan_options { target = [aws_lb_trust_store.origin] }
  variables { origin_mtls_enforced = true }
  expect_failures = [var.origin_mtls_enforced]
}
run "reject_unpinned_ca" {
  command = plan
  plan_options { target = [aws_lb_trust_store.origin] }
  variables {
    origin_mtls_ca_bucket = "test-origin-ca"
    origin_mtls_ca_key    = "origin-ca.pem"
  }
  expect_failures = [var.origin_mtls_ca_bucket]
}
run "reject_partial_ca" {
  command = plan
  plan_options { target = [aws_lb_trust_store.origin] }
  variables { origin_mtls_ca_key = "origin-ca.pem" }
  expect_failures = [var.origin_mtls_ca_bucket]
}
run "reject_blank_ca_version" {
  command = plan
  plan_options { target = [aws_lb_trust_store.origin] }
  variables {
    origin_mtls_ca_bucket  = "test-origin-ca"
    origin_mtls_ca_key     = "origin-ca.pem"
    origin_mtls_ca_version = " "
  }
  expect_failures = [var.origin_mtls_ca_bucket]
}

run "reject_unversioned_s3_object" {
  command = plan
  plan_options { target = [aws_lb_trust_store.origin] }
  variables {
    origin_mtls_ca_bucket  = "test-origin-ca"
    origin_mtls_ca_key     = "origin-ca.pem"
    origin_mtls_ca_version = "null"
  }
  expect_failures = [var.origin_mtls_ca_bucket]
}
