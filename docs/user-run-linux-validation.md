# Operator handoff: reviewable Linux validation

The existing [Linux verifier](../deploy/linux-gvisor.sh) is the user-run entrypoint. It provisions no AWS resources, installs no host runtimes, changes no IAM/network settings and uses synthetic events. It builds the trusted sandbox image and runs the product/security suite on an already approved dedicated Linux host. No duplicate cloud launcher is introduced. The verifier passed on the separately approved disposable AWS retry; Mac and Linux results remain distinct. See aws-runtime-validation.md for source manifests, real probes, measurements, skips and verified teardown.

A user-run script does not remove IAM, operating-system permissions or execution review. The overnight installer was rejected when retained context did not establish approval. The direct user retry in this execution thread was subsequently accepted through ordinary automatic review; installation and native Linux validation completed without a manual override or alternate execution path. Both attempts' resources are gone. Future hosts still require their own accepted exact scope.

## Decisions and preconditions before execution

An operator must choose an exact existing dedicated native Linux amd64/cgroup-v2 host, its instance/root-volume IDs if hosted on AWS, and whether the relevant approval boundary permits installation and validation there. The previous instance i-062654a8d3799592a is terminated and vol-0644d31395381f763 is deleted; neither can be reused. This handoff authorizes no new launch. Do not remove the old lifecycle state or replay its launcher to get another instance.

If a future separately approved disposable AWS host is used, retain the previously agreed maximum of one private c6a.large, one encrypted 16 GiB gp3 root disk, US$1 total and two hours from launch. Confirm fresh official compute, disk and NAT/transfer pricing and bound transfer before downloads; credits do not remove the limit. Arm a root-owned absolute guest shutdown/termination timer at 105 minutes, verify it active, and arm an independent exact-instance cleanup watchdog before installing anything. Verify instance shutdown behavior=terminate, root DeleteOnTermination, no public IP/keypair, IMDSv2/hop limit 1, exact task tags and the approved existing profile/private subnet/zero-ingress group. Recheck attached and inline IAM policies without widening them. Expiry alone is insufficient: the operator owns subsequent terminated-state and root-disk-absence verification.

Host prerequisites are verified official Docker, runsc systrap with its matching sidecars, Node 22.21.1 and a compiler for the fixed C bridge. Docker access belongs only to the dedicated test UID, not a production web identity. Use the reviewed source, lockfile and manifest; exclude .env*, .data, .git, node_modules, dist and customer/private browser files. Transfer no credentials. This verifier must not run against existing customer bot volumes or production containers.

Prepare an isolated private scratch filesystem whose kernel-reported total capacity is <=8 MiB and total inode count is 1–1,024. The verifier rejects an ordinary large-filesystem directory. An 8 MiB ext4 loop filesystem inside the approved test root disk is suitable for disposable persistence tests. tmpfs can test resource limits but cannot establish persistence through a host restart or support production data. No mount is created by the verifier.

## Read-only resource verification by the operator

For a future approved AWS host, set validation_instance_id and validation_root_volume_id to the exact reviewed IDs. These commands inspect only those resources; they do not launch, install, mutate or transfer credentials:

```sh
: "${validation_instance_id:?Set the exact approved test instance ID}"
: "${validation_root_volume_id:?Set the exact approved test root volume ID}"
aws ec2 describe-instances --region us-west-2 \
  --instance-ids "$validation_instance_id" \
  --query 'Reservations[].Instances[].{ID:InstanceId,State:State.Name,Type:InstanceType,Launch:LaunchTime,PublicIP:PublicIpAddress,Subnet:SubnetId,Groups:SecurityGroups,Profile:IamInstanceProfile,Metadata:MetadataOptions,Disks:BlockDeviceMappings,Tags:Tags}'
aws ec2 describe-instance-attribute --region us-west-2 \
  --instance-id "$validation_instance_id" \
  --attribute instanceInitiatedShutdownBehavior
aws ec2 describe-volumes --region us-west-2 \
  --volume-ids "$validation_root_volume_id" \
  --query 'Volumes[].{ID:VolumeId,State:State,Encrypted:Encrypted,GiB:Size,Type:VolumeType,Attachments:Attachments,Tags:Tags}'
```

Reject any ID/tag/profile/subnet/group/type/encryption/termination/expiry mismatch; output is evidence to inspect, not an automatic authorization check. On the host, verify the absolute timer with `systemctl show camel-validation-expiry.timer -p ActiveState -p NextElapseUSecRealtime` and inspect its root-owned unit plus the instance's terminate-on-shutdown setting. Verify the deadline is based on actual launch time and cannot exceed two hours. After teardown, rerun the exact instance and volume reads to establish terminated state and InvalidVolume.NotFound. Do not use the old deleted IDs as a future target.

## Official runtime sources and verification

Docker: use its [official signed Ubuntu APT repository](https://docs.docker.com/engine/install/ubuntu/), with the repository key and signed metadata checked. Do not disable signature checking.

gVisor: use the [official installation guidance](https://gvisor.dev/docs/user_guide/install/). The prior signed-repository attempt failed with NO_PUBKEY 6FC6D554E32BD943. The prepared recovery download origin was `https://storage.googleapis.com/gvisor/releases/release/latest/x86_64/gvisor.tar.bz2` and the adjacent `.sha512`, checked by `sha512sum -c` before extraction. This provides integrity verification over HTTPS, not an independent signature. The directly authorized retry executed the pinned release-20260928.0 archive with matching sidecars and verified the published plus pinned checksum. Its exact hash is in evidence/aws-validation-retry.json. Resolve and record an exact release version plus archive checksum for a future attempt; the mutable `latest` URL alone is not a version pin. Install matching runsc sidecars and record `runsc --version`; do not substitute runc.

Node: [official v22.21.1 distribution](https://nodejs.org/dist/v22.21.1/) with the exact linux-x64 archive's SHA-256 entry from SHASUMS256.txt checked before extraction. workerd: the exact npm version 1.20261006.1 and platform package integrity are fixed in package-lock.json; use `npm ci --ignore-scripts` and verify `workerd 2026-10-06`. The sandbox's Node base image is fixed by digest in Dockerfile.sandbox. No model or generated-code installation script runs on the host.

## Exact validation invocation once prerequisites are satisfied

From the reviewed repository root, as the dedicated unprivileged Docker-authorized test UID, with the prepared scratch path below:

```sh
umask 077
mkdir -p validation-evidence
env -i PATH=/usr/local/bin:/usr/bin:/bin \
  TMPDIR=/var/lib/camel-validation/scratch GATEWAY_MODE=disabled \
  TSX_DISABLE_CACHE=1 NODE_DISABLE_COMPILE_CACHE=1 \
  npm ci --ignore-scripts --registry=https://registry.npmjs.org
set -o pipefail
env -i PATH=/usr/local/bin:/usr/bin:/bin \
  TMPDIR=/var/lib/camel-validation/scratch GATEWAY_MODE=disabled \
  TSX_DISABLE_CACHE=1 NODE_DISABLE_COMPILE_CACHE=1 \
  timeout --signal=TERM --kill-after=20s 20m \
  bash deploy/linux-gvisor.sh 2>&1 | tee validation-evidence/linux-check.txt
```

The outer 20-minute test timeout is a process limit, not an EC2 cost cap or teardown guarantee; the independently verified guest/local timers remain required. Installation and npm downloads also count toward the overall two-hour/US$1 allowance. Start only with enough time and budget left for evidence retrieval and cleanup. No Docker socket, key or volume is passed to generated JavaScript. The Linux browser test is skipped unless an independently approved installed browser is explicitly enabled. Every skip must remain visible in the saved log. Disable trusted compiler caches in the small fixture scratch, or provision them separately; they filled disposable scratch after repeated checks during this run. Production trusted-process caches must not share a tenant data volume.

Capture exact Docker/runsc/workerd versions, immutable image ID, reviewed source hashes, test results, guest timer state, genuine isolation/ENOSPC/OOM evidence and any failures. The suite does not supply complete Sentry/Gofer/gateway/control memory and cold-start measurements, production systemd validation or live Discord readiness; those are separate gates listed in [workerd-validation.md](workerd-validation.md). Do not widen runtime limits or select ordinary-process execution when a gate fails.

## Cleanup and evidence

The verifier checks that no labelled test sandbox remains after success. Failure or outer timeout can interrupt that final check: the operator must reconcile only this dedicated test's recorded containers, preserving logs before cleanup. Do not run broad container deletion against a shared host. Retrieve the evidence before the absolute expiry, terminate only the exact approved disposable instance, verify its state is terminated, and confirm its exact root volume is absent (InvalidVolume.NotFound). Delete an available leftover disk only after exact ID/task-tag checks and within the existing cleanup authorization. Retain API errors rather than implying success. Never delete shared IAM profiles, groups, endpoints or networking.

The prior [AWS evidence](evidence/aws-validation.json) records historical blocked installation and early teardown. The [retry evidence](evidence/aws-validation-retry.json) records the completed Linux run and independently verified exact teardown. The original Mac product checks remain separate. Real S3 source publication, live camelRun filesystem authoring/inference and Discord messages are outside this operator fixture run.
