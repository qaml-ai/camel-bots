# Custom origin authentication for camel-bots

This is the former ECS origin runbook. Cloudflare Worker custom domains now serve production. See the
[Worker deploy runbook](../../docs/operations/README.md#deploys) for current releases and rollback. The procedures
below describe the retained AWS listener and its canary.

The former public origin served `bots.camelai.com` and its other names (Terraform `HOSTNAMES`) behind Cloudflare.
The retained listener requires a Cloudflare client certificate on every connection with `mutual_authentication` set to `mode = "verify"`
against a trust store built from a CA we control. The Cloudflare IP allowlist stays in place as well; the two together
are what makes the origin reachable only through our Cloudflare account.

There is one load balancer (`${var.name}-mtls`), one target group and one HTTPS listener. The retirement of the
original load balancer on 2026-11-01 removed the last switch that could turn verification off, so this is a
Cloudflare-side setting now, not a Terraform one.

## Inputs

| Input | Meaning |
|---|---|
| `origin_mtls_ca_bucket` | S3 bucket holding the CA bundle (versioned, private) |
| `origin_mtls_ca_key` | object key of the bundle |
| `origin_mtls_ca_version` | the exact version id; `"null"` is rejected |
| `origin_mtls_canary_hostname` | a name served by the same listener for off-path tests (`example.test`) |

All three CA inputs are set together and the bundle is pinned by version, so the trust anchor changes only when someone
changes the version id. The trust store is created only when they are set; **the ingress listener needs it**, so a
configuration without the CA cannot plan. Values live in `prod.tfvars` (the state bucket) and are passed by
`infra/apply.sh`; the bundle in S3 is public material only — private keys never enter Terraform, git, state or logs.

## Certificate and Cloudflare side (operator)

1. Generate a dedicated origin-pull CA and leaf certificates (RSA 4096 / SHA-256 for ALB compatibility). The CA needs
   `CA:TRUE` and `keyCertSign,cRLSign`; leaves need `CA:FALSE`, `digitalSignature`, `extendedKeyUsage=clientAuth`. Keep
   the CA key offline and encrypted, set a renewal owner, and alert at least 30 days before expiry.
2. Prefer custom **per-hostname** Authenticated Origin Pulls. Zone-level AOP changes the certificate presented to every
   proxied origin in `camelai.com`, including services that already require mTLS of their own — inventory them first.
3. Upload the **public** CA bundle to the versioned bucket and set the three inputs to it. Upload the client leaf and key
   through Cloudflare's AOP API over an operator channel; never in a Terraform resource (provider-sensitive values can
   still land in state) and never in a ticket or a log.
4. Verify Cloudflare is actually presenting the certificate. A public `/healthz` through Cloudflare is **not** proof
   when the listener is enforcing: without a certificate it fails. Use the canary hostname, or `curl --connect-to` from
   a host the security group admits, with and without the client certificate.
5. Port 80 only redirects to 443. It never forwards to the application, so it needs no certificate. Node-to-node traffic
   and the load balancer's own health checks do not go through the HTTPS listener either.

## Testing a change without touching the serving name

`origin_mtls_canary_hostname` is a second name on the same listener with its own ACM certificate, pointed at the load
balancer by a proxied Cloudflare record (terraform, `origin-mtls-parallel.tf`). Nothing links to it, so a CA rotation or
a listener change is tried there first, then on the real names.

## Rotation and recovery for the retained origin

To rotate a CA: upload a bundle containing the **old and new** public CAs, apply its new version id, rotate Cloudflare's
leaves, verify, then remove the old CA from the bundle in a second version id. Rotating a leaf inside the same CA needs
no Terraform change. Routine overlap rotation is not immediate revocation; revocation lists are not implemented.

There is no ALB-side "turn mTLS off" any more. If the origin certificate is broken, requests fail at the load balancer
until Cloudflare presents a certificate the trust store accepts — so the recovery path is a Cloudflare AOP change, and
the way to prove a fix is the canary hostname. This is deliberate: the previous arrangement had an ALB switch that the
availability runbook turned off, which left the origin reachable with only the IP allowlist.

## Local validation

```sh
cd infra/terraform
tofu init -backend=false -input=false -lockfile=readonly
tofu fmt -check
tofu validate
tofu test -filter=tests/origin-mtls.tftest.hcl
```

Tests mock the cloud providers. They cover the CA input rules (all three together, pinned, non-blank), that the trust
store is created only when the CA is configured, and that the ingress listener verifies with expiry checked and keeps
both TLS diagnostics on. They do not prove a real Cloudflare-to-ALB handshake.

References: [custom zone AOP](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/set-up/zone-level/),
[custom hostname AOP](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/set-up/per-hostname/),
[ALB mTLS](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/configuring-mtls-with-elb.html).

## History: how it got here

- 2026-10-23: a parallel mTLS origin was created beside the original, ECS registered tasks in both target groups, and
  Cloudflare load balancing moved the hostnames to it (first as a canary hostname, then by weight). The original stayed
  as a pool and a fallback; that transition is what `origin-mtls-parallel.tf` still is, minus the pools.
- 2026-11-01: the migration was finished in two applies. First the proxied DNS records were repointed at the mTLS origin,
  while the Cloudflare load balancer still owned the names (inert, no request affected). Then the original load
  balancer, its target group, listeners and `/internal` rule, the Cloudflare load balancer with its pools and monitors,
  and the two `-original-` alarms were deleted, which rolled both services once.

The earlier rollout plan, with its `origin_mtls_parallel_*` and `origin_mtls_edge_*` switches, is in the git history
(PRs #520, #521, #599, #600).
