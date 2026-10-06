# Linux gVisor deployment

The product is integrated locally. New AWS hosting and fresh native Linux validation are awaiting the [concrete approval bundle](aws-preview-approval.md). Historical provider evidence is archived in [Fly deployment](deployment-fly-archive.md); it is not the active setup path.

## Existing approved Linux host

Use Ubuntu 24.04 amd64, Node 22.21.1+, Docker with native local Unix socket, cgroup v2 and official runsc systrap. Installations, Docker configuration changes and service enablement require the hosting approval. [Official gVisor setup](https://gvisor.dev/docs/user_guide/quick_start/docker/) explains runtime registration. The verifier requires `/usr/bin/runsc` and exactly `runtimeArgs: ["--platform=systrap"]` in `/etc/docker/daemon.json`. It refuses remote Docker contexts, missing images and orphaned product containers.

Copy this repository without `.env*`, `.data`, `.git`, existing dependencies or browser evidence. Install the lockfile with `npm ci --ignore-scripts`, then run:

```sh
bash deploy/linux-gvisor.sh
```

This builds only the fixed worker and trusted dependencies, pins its local content-addressed image ID and runs all product tests plus genuine runsc filesystem/network/memory probes. No generated source enters the build context. Save the test output, Docker/runsc versions and image ID as fresh integration evidence. The older prototype results do not satisfy this gate. Physical resource accounting still needs fresh measurements of the complete runner/control/runtime process tree before widening admission or budgets.

## Separate services

Create system users `camel-runner` and `camel-web` and group `camel-control` only after approval. Only camel-runner joins the Docker group. That group is an administrative privilege; the runner is trusted. Deploy root-owned application code at `/opt/camel-bots` and the two provided systemd units. The runner has a private 0700 data directory and restricted 0660 Unix socket. The web unit explicitly hides the Docker socket, runner secrets, allowance file and runner database.

Root-owned 0600 env files live in `/etc/camel-bots`. Start from `deploy/runner.env.example` and `deploy/web.env.example`. Set the same verified `SANDBOX_IMAGE=sha256:...` in both, then enable `RUNNER_APPROVED=true` and `ALLOW_LOCAL_RUNNER=true` only within the approved allowance. Keep `GATEWAY_MODE=disabled` for tests; enabling Discord requires approved credentials, guild, channels and message allowance. Root writes `allowances.json` from the expired example with exact bot IDs; overlapping guild/channel routes reject.

The runner logs `Discord connected`, `Discord disconnected`, or `disabled; no Discord delivery` separately from release activation. Refresh runtime logs to verify application readiness. A started release is a routing activation, not proof of a Discord send. Stop prevents new events while keeping state. Redeploy never changes the bot's database path.

## Private owner access

The prepared default binds the web process to 127.0.0.1:4310 with Fastify TLS (`TLS_CERT`, `TLS_KEY`), password auth and secure cookies. Use an owner-approved local certificate for localhost; no public domain or certificate issuer is configured. SSM port forwarding needs the local Session Manager plugin. After approval, forward remote/local 4310 and open https://localhost:4310. Keep the exact `PUBLIC_ORIGIN`; authenticate with the owner password.

```sh
aws ssm start-session --region us-west-2 --target APPROVED_INSTANCE_ID \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["4310"],"localPortNumber":["4310"]}'
```

See [AWS's port-forwarding instructions](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html). A public domain/access design remains undecided and needs a separate decision.

## Secure handoff and operations

Existing camelRun and Discord keys stay in the ignored local 0600 files. Do not put values in chat, shell arguments, user data, SSM command text or logs. The prepared handoff uses temporary AWS SecureString parameters through stdin, then a fixed root receiver reads them directly into root-owned 0600 env files. It prints only readiness booleans and deletes temporary parameters after receiver confirmation. Parameter prefix, exact instance identity, IAM read permission, expiry and this credential transfer must be approved first. Neither helper runs as part of tests or normal app startup.

Only one runner process owns the directory. On uncertain deployment, use the UI's Reconcile action: it queries the authoritative owner-scoped registry, accepts the expected version or confirmed absence, and otherwise leaves the guard in place. Orphan container cleanup remains an operator task: inspect the exact product label, remove only confirmed orphans and verify absence before restarting the service. Cleanup failures disable new execution. No automatic orphan adoption or broad container removal occurs.

SQLite/full-disk errors fail closed. Before public use: security review, account/OAuth and guild permission verification, physical resource measurements, reconnect/rate tests, backup/restore and retention procedures, multi-host coordination and metering. This is a bounded private preview, not arbitrary discord.js hosting.

The prepared installer `deploy/install-services.sh` requires native Linux root, `CAMEL_PREVIEW_INSTALL_APPROVED=true` and private approved config files. It installs the units and arms expiry while leaving product services stopped. The allowance and TLS key use systemd LoadCredential so root-owned secrets remain readable only by their respective service. Run `systemd-analyze verify` on the approved host; this installer and all systemd units have not executed on Linux yet. No automatic runtime installation or AWS launch is included.

After credential-transfer approval, provide the exact 0600 approval file locally at `.data/aws-preview-approval.json` and remotely at `/etc/camel-bots/approval.json`. Ensure the existing local server file contains an owner password (12+ characters using the supported safe env alphabet) alongside the existing camelRun key; no keys are manually transmitted. Run `node --import tsx scripts/secure-aws-handoff.ts` yourself and confirm STAGE AND INSTALL. The helper binds account/private instance/tag/expiry, stages existing values as SecureStrings through stdin, invokes the fixed root receiver and deletes parameters only after readiness confirmation. The receiver verifies its AWS instance-role principal and keeps the gateway disabled. Interrupted handoff requires metadata reconciliation before retry; no automatic parameter overwrite occurs. Helpers have only synthetic local validation, and have not run against AWS.
