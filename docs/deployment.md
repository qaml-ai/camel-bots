# Linux gVisor deployment

For the current public self-service product, use [dedicated launch configuration and activation gates](public-launch.md). Earlier preview/shared-resource examples below remain historical or staging-only.

The product is integrated locally. The directly approved disposable AWS retry passed the full native Linux verifier and real quota/OOM/CPU probes; its exact instance and root disk were removed before expiry. Production service activation remains unverified. See the [actual AWS evidence](aws-runtime-validation.md) and [reviewable operator handoff](user-run-linux-validation.md). Historical provider evidence is archived in [Fly deployment](deployment-fly-archive.md); it is not the active setup path.

## Existing approved Linux host

Use Ubuntu 24.04 amd64, Node 22.21.1+, Docker with native local Unix socket, cgroup v2 and official runsc systrap. Installations, Docker configuration changes and service enablement require the hosting approval. [Official gVisor setup](https://gvisor.dev/docs/user_guide/quick_start/docker/) explains runtime registration. The verifier requires `/usr/bin/runsc` and exactly `runtimeArgs: ["--platform=systrap"]` in `/etc/docker/daemon.json`. It refuses remote Docker contexts, missing images and orphaned product containers.

Before validation, an approved operator must prepare a private scratch filesystem with total capacity <=8 MiB and <=1,024 inodes and set TMPDIR to it (for example, a bounded tmpfs for disposable fixtures). deploy/linux-gvisor.sh checks its actual kernel statfs capacity before building/running. The verifier creates no host mounts or runtime installations. The separate approved AWS bootstrap prepared an isolated ext4 loop filesystem inside its disposable root disk. Every persistent tenant data path and rehearsal path must likewise sit on a bounded filesystem; a missing mount falls back to a large filesystem and is rejected before generated runtime entry. Use persistent disk-backed volumes for production, not tmpfs. Larger project-quota filesystems are currently unsupported.

Copy this repository without `.env*`, `.data`, `.git`, existing dependencies or browser evidence. Install the lockfile with `npm ci --ignore-scripts`, then run:

```sh
bash deploy/linux-gvisor.sh
```

This builds the fixed native bridge, pinned workerd binary/config/adapter and trusted control dependencies, pins its local content-addressed image ID and runs native DO persistence/migration tests plus genuine runsc filesystem/network/memory probes. Run as an unprivileged Docker-authorized validation UID, not root; sandbox UID matches that host UID so 0700 tenant mounts stay private. No generated source enters the build context. Save the test output, Docker/runsc versions and image ID as fresh integration evidence. The older prototype results do not satisfy this gate. Fresh fixture RSS/startup measurements are retained in the AWS evidence; shared-page deduplication, complete charged-memory accounting and separate production service capacity still need validation before widening admission or budgets.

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

Only one runner process owns the directory via a lifetime SQLite exclusive lock on the stable `.runner-owner.sqlite` file, with a `.owner` compatibility marker. A recognized new-protocol marker can recover after process death; a live owner or unknown/legacy marker stays fenced. Never remove or replace the ownership SQLite file. See [runner drain and recovery](runner-recovery.md) for restart, replay, and external-effect uncertainty boundaries. On uncertain deployment, use the UI's Reconcile action: it queries the authoritative owner-scoped registry, accepts the expected version or confirmed absence, and otherwise leaves the guard in place. Orphan container cleanup remains an operator task: inspect the exact product label, remove only confirmed orphans and verify absence before restarting the service. Cleanup failures disable new execution. No automatic orphan adoption or broad container removal occurs.

Native DO localDisk is experimental local persistence, without managed replication/failover. Tenant paths are `tenants/SHA256(owner,bot)` with stable namespace/object IDs; only that private directory and a transient private subtree within it are mounted at /data and /tmp. The temporary subtree shares the bounded backing filesystem and is removed after verified container termination; pinned runsc did not enforce guest tmpfs nr_inodes. The trusted broker retains legacy state separately without destructive conversion. Code rollback does not roll back data. Snapshot a stopped tenant directory before upgrade and rehearse versioned additive migrations on a copy. Provision private kernel-bounded persistent filesystems and bounded rehearsal scratch before enabling any Linux runtime. statfs admission enforces <=8 MiB total capacity and <=1,024 total inodes, regardless of post-write checks. Confirm real runsc ENOSPC for both byte and inode exhaustion before claiming enforcement. The broker now validates each deployment migration against a closed current-data copy before activation, records tested artifact/migration/snapshot hashes, and retains the old release on failure. Backup/restore remains required before broadening use. See [fresh validation bundle](workerd-validation.md). SQLite/full-disk errors fail closed. Before public use: security review, account/OAuth and guild permission verification, physical resource measurements, reconnect/rate tests, backup/restore and retention procedures, multi-host coordination and metering. This is a bounded private preview, not arbitrary discord.js hosting.

The prepared installer `deploy/install-services.sh` requires native Linux root, `CAMEL_PREVIEW_INSTALL_APPROVED=true` and private approved config files. It installs the units and arms expiry while leaving product services stopped. The allowance and TLS key use systemd LoadCredential so root-owned secrets remain readable only by their respective service. Run `systemd-analyze verify` on the approved host; all three service units passed systemd-analyze verify on Linux. The production installer and application service activation have not run; their secret/UID/socket restrictions remain a gate. No automatic runtime installation or AWS launch is included.

After credential-transfer approval, provide the exact 0600 approval file locally at `.data/aws-preview-approval.json` and remotely at `/etc/camel-bots/approval.json`. Ensure the existing local server file contains an owner password (12+ characters using the supported safe env alphabet) alongside the existing camelRun key; no keys are manually transmitted. Run `node --import tsx scripts/secure-aws-handoff.ts` yourself and confirm STAGE AND INSTALL. The helper binds account/private instance/tag/expiry, stages existing values as SecureStrings through stdin, invokes the fixed root receiver and deletes parameters only after readiness confirmation. The receiver verifies its AWS instance-role principal and keeps the gateway disabled. Interrupted handoff requires metadata reconciliation before retry; no automatic parameter overwrite occurs. Helpers have only synthetic local validation, and have not run against AWS.

## Source storage

Live source workspaces are disabled until configured separately; existing inline projects and runtime DO data remain preserved. Start from source-storage.env.example for an already approved source provider/private object store. The trusted web identity owns source preparation and immutable package resolution; it still has no Docker/runner data access. Exact-prefix S3 permissions and any KMS permission require separate authorization; this task created none. Fixture mode always uses local synthetic source/storage. See [source pipeline](source-workspace.md) and [completed bounded AWS validation](aws-runtime-validation.md).
