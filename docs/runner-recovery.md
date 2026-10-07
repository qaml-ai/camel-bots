# Runner drain and recovery

The runner remains a single-host service with private local SQLite and native DO
tenant directories. Routine code deployment or service restart retains the
registry, receipts, outbox, enrollment mappings, tombstones, and tenant data.
Code rollback selects a committed release; it does not roll back tenant data.
Loss of the host or its storage needs a verified backup/restore, not another
process taking a lease. This change adds no replication, topology, or cloud
resources.

## Local ownership

`RunnerOwnership` holds a SQLite `BEGIN EXCLUSIVE` lock for the entire broker
lifetime in `.runner-owner.sqlite`. Another broker cannot acquire that lock while
the original process lives, even if its `.owner` marker is known. The OS releases
the lock when the process dies. A new runner can then recover a marker containing
only the exact `camel-bots-local-sqlite-owner-v1` protocol file. Unknown/legacy
markers still require operator reconciliation. The compatibility marker remains
present while the runner owns storage so existing stopped-backup checks continue
to fence live backups.

Never unlink or replace `.runner-owner.sqlite`, copy live runner storage into a
second running service, or remove a live `.owner` marker. The stable lock inode
is part of local ownership. The lock is not a multi-host lease and requires a
local filesystem with SQLite locking. Gvisor preflight still refuses orphan
containers before startup; no automatic adoption or container removal is added.
A crash during first marker initialization may leave an unknown marker and fail
closed. Review that boundary rather than deleting data blindly.

## Graceful stop

SIGINT/SIGTERM fences new broker admission immediately and closes the control
listener. Already admitted per-project queue entries finish in order. Gateway,
relay, and platform shutdown runs before the broker closes SQLite and releases
ownership; pending control requests finish while persistence is available.
`close()` is idempotent and also waits for admitted deletion fences. The service
exits unsuccessfully if any shutdown phase fails. Forced termination at the
existing systemd stop deadline remains a crash boundary, not successful drain.

The bounded queue remains in memory (32 entries per scope, at most four scopes).
It is not a durable inbox. An input interrupted before durable invocation
admission is not acknowledged by this queue and can be delivered again if its
upstream source supports replay. Discord Gateway delivery does not guarantee
replay across a fresh session. No automatic replay of missed inputs is claimed.

## Crash and duplicate policy

| Durable boundary                                   | Recovery policy                                                                                                  |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| No invocation marker                               | The input may be admitted on a later delivery.                                                                   |
| Invocation marker, no receipt                      | Execution may have changed native tenant state. Reject retry and require reconciliation.                         |
| Receipt and pending outbox committed               | Identical input is a duplicate; a changed payload under the same ID rejects. Pending reply may be sent.          |
| Outbox `sending` claim                             | On reopening that bot's state, change to `uncertain`. Never automatically resend.                                |
| Send may have reached Discord, result not recorded | Keep `uncertain`; Discord nonce enforcement is an additional provider guard, not proof of exactly-once delivery. |
| Outbox `sent`                                      | Do not send again.                                                                                               |

The broker receipt and outbox transaction is separate from native tenant SQLite.
Its pre-execution invocation marker deliberately sacrifices automatic retry when
the tenant commit is unknown. An uncertain reply may represent a delivered
message or a reply that was never sent. Reconciliation must account for both.
V2 response effects retain their separate trusted DiscordActions lifecycle;
legacy outbox recovery never executes a V2 response.

`sending` recovery happens on state open, not at every drain. A live relay claim
must remain `sending` until its matching acknowledgement settles it. Release
validation and activation run under the same project queue as events and sends.
Validation rehearses migrations on a closed copy; the current release stays
authoritative on failure. Registry activation commits version, migration checks,
and release together. Crash before commit retains the prior release; crash after
commit exposes the new release. Pending replies accepted under the prior release
remain part of its committed backlog on the same approved route; activating new
code does not erase or reexecute that backlog.

## Verification

`tests/runner-recovery.test.ts` kills synthetic trusted-executor subprocesses
after admission, tenant commit, receipt commit, send claim, simulated external
send, and release validation/activation. It proves live-owner exclusion, stable
lock inode reuse, legacy fencing, retained state, duplicate/conflict rejection,
uncertain-effect suppression, admitted queue drain, and shutdown phase ordering.
These are local fault tests; they do not contact Discord or validate a production
Linux deployment.

The design was informed by read-only inspection of agent-runtime commit
`05006a813882442bce2e5e213490ffee27749d34`: `src/node.ts` stops admission before
waiting for in-flight turns, `src/ownership.ts` fences persistence under claims,
and `tests/deploy-drain.test.ts` distinguishes finished calls from unknown
outcomes. Its cluster handoff and ECS rollout are not copied into this service.
