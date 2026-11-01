# Left over from the Cloudflare load-balancing cutover that moved the traffic to the parallel mTLS origin. It is done
# (origin-mtls.md, "Retiring the original"): the hostnames are plain proxied CNAMEs to the one load balancer again, and
# nothing reads these.
#
# They stay declared so production's prod.tfvars, which still sets them, keeps planning; delete them together with
# those keys.
variable "origin_mtls_edge_prepared" {
  type        = bool
  default     = false
  nullable    = false
  description = "Deprecated: no Cloudflare pools or load balancers remain. Remove with its prod.tfvars key."
}

variable "origin_mtls_edge_enabled" {
  type        = bool
  default     = false
  nullable    = false
  description = "Deprecated: the application's hostnames are DNS records again. Remove with its prod.tfvars key."
}

variable "origin_mtls_edge_weight" {
  type        = number
  default     = 0
  description = "Deprecated: there is one origin to weight. Remove with its prod.tfvars key."
}

variable "origin_mtls_original_fallback" {
  type        = bool
  default     = true
  nullable    = false
  description = "Deprecated: the original load balancer no longer exists. Remove with its prod.tfvars key."
}
