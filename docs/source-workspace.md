# Source workspace and immutable deployment packages

The application now integrates the verified file-only prototype from the separate task-7 workspace. That original workspace and its retained synthetic resources are unchanged. This integration uses the installed @camelai/run 0.15.0 interfaces, pinned S3 SDK, local synthetic volume provider, private atomic object store, and an actual SDK HTTP test against a loopback S3-compatible fixture. No new live camelRun volume, snapshot, agent, S3 bucket or IAM credential was created for integration tests; no model inference occurred.

## One source authority

Existing projects keep their inline source/history and existing runtime data. Their builder uses application read_files/write_files and explicitly disables built-in file tools. They do not keep an authoritative second workspace. The owner can choose **Use source workspace** in Source. The server records the original files/hash before creating a project-specific volume and copies the source; it does not migrate the bot's Durable Object data. Creation intent and returned IDs are persisted. An uncertain create or partial copy blocks blind retry and requires reconciliation; the original source backup remains in source_migrations.

For migrated projects, the builder mounts only the project's source volume at /workspace/project, using the server-selected project subpath. Built-in file tools/js_exec fs are authoritative. The old file callbacks disappear. The browser's source display is an imported projection; source saves write the actual volume with the revision observed in the export. Concurrent changes reject stale edits. The source-file endpoint, opt-in migration, tests and publish retain owner/session/origin/CSRF/idempotency checks.

The agent gets prepare_project and import_project. The former snapshots current source and makes a private unmounted export fork; it returns only projectId, snapshotId and expectedManifestHash. The latter accepts that small reference and requires the bound tenant, agent, subject and actor. The caller cannot supply a volume ID, prefix, URL or full-source payload. Neither tool deploys a bot. The fork is a server-owned export lease, not intrinsically write-protected provider storage; privileged server operators remain trusted.

## Package to deployment

A bounded canonical JSON/base64 package preserves authorized relative paths, MIME types and binary bytes. Export uses paginated listing, range reads, version checks and a second listing. SHA-256 covers file bytes, manifest and package. It rejects traversal, symlinks, normalization/case aliases, alternate encodings, unknown fields, version changes and unsafe archives. Source snapshot/fork intent and immutable preparation are persistent; a retry uses the same selected package after restart, rather than selecting new workspace contents.

Import publishes blobs/package before a release receipt. get/put-if-absent operations reject conflicting bytes. A SourceRelease includes release reference, manifestHash, packageHash, fileCount, totalBytes and sourceHash. The control service verifies committed receipt, exact package and every blob before compiling or publishing. Passing workerd rehearsal binds both compiled artifact and source package; even a binary-only workspace change requires a new check before publishing. Versions carry the immutable source reference through the existing deployment interface, and the broker verifies its hash linkage and limits. Old releases resolve their original package. Code rollback never rolls back native DO data.

Only bot.js or bot.ts, bot.json, migrations.json, README.md and src/*.js/ts/json become the bounded executable-source projection. The compiler bundles static relative project imports from this in-memory projection; it never resolves the host filesystem, external modules, Node, sockets, URLs or dependency packages. Assets and documentation remain packaged bytes without gaining runtime file/network access. package.json/node_modules and unsupported root files reject project import. Single-file native-do-v2 compilation is byte-identical to the pre-integration compiler, preserving existing workerd rollback compatibility.

| Bound                        |                                        Value |
| ---------------------------- | -------------------------------------------: |
| Files per package            |                                           64 |
| Individual packaged file     |                                      512 KiB |
| Total file bytes             |                                        2 MiB |
| Encoded package              |                                        3 MiB |
| Path/depth                   |                240 UTF-8 bytes / 16 segments |
| Export/import phase          |                              20 seconds each |
| Prepare/resolve/list phase   |                              20 seconds each |
| Snapshot selections per bot  |          100, then operator cleanup required |
| Executable-source projection | Existing 24 KiB total / 16 KiB per text file |
| Compiled Worker              |                              Existing 32 KiB |

## Configuration

Fixture mode always uses the local synthetic volume and local object store. It is labelled in the UI and cannot silently contact a live source/S3 provider. Live source workspaces remain disabled by default. An operator can configure SOURCE_WORKSPACE_MODE=camelrun and SOURCE_OBJECT_STORE=local on a separately authorized installation using its existing private camelRun key. The private object directory lives alongside the control database, outside runner DO volumes. Run one trusted control owner; horizontal source coordination and retention/garbage collection remain future work.

The S3 adapter supports an existing approved private bucket/prefix, explicit region, conditional If-None-Match writes, bounded reads and SSE-S3 or an explicitly configured existing KMS key. It uses the normal SDK credential chain; no keys are written to files or given to agents. It does not create buckets, alter policies, grant permissions, issue public URLs, set public ACLs or mount S3 into workerd. The product accepts no caller-supplied endpoint; only the test constructs a loopback endpoint. See deploy/source-storage.env.example. Before using real S3, independently authorize and verify exact-prefix GetObject/PutObject permissions, bucket public-access blocking/encryption, conditional-write behavior and retention; none were tested against AWS here. [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) and [SSE-S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingServerSideEncryption.html) describe the provider behavior this adapter requests.

## Actual verification scope

The reused package and served-tool tests run locally with the SDK testRuntime, including signatures, tenant, expiry and missing authorization. New product tests cover immutable forks after source mutation, binary/sibling selection, actor checks, uncertain create/snapshot/fork guards, current-source CAS, corrupt objects, opt-in backup, restart/rollback and existing DO persistence. The main builder's actual configuration is tested with an injected scripted agent: inline callbacks disable filesystem tools, migrated projects have only source mounts and reference tools. Existing-agent mounts are explicitly reconciled and read back before a model run; unverifiable replacement prevents execution. Asset-only release changes create distinct tested versions. This uses no model/provider run. A real installed headless Chromium browser exercises owner login, opt-in migration, source editing, native workerd simulation/rehearsal, simulated publish/stop/redeploy and reload. HTTP S3 protocol/SDK and encryption-request tests use a loopback fixture, not real S3 enforcement.

The separate prototype's prior small live camelRun filesystem/fork/attached-tool evidence remains historical evidence for its interfaces. This integrated application has not performed a live camelRun authoring round or a real S3 import. Native Mac checks and the full AWS Linux/gVisor verifier passed. Actual /tmp/data inode and byte enforcement, cgroup OOM/CPU throttling, fixture RSS/invocation timings and unit syntax are retained in aws-runtime-validation.md. Production service activation, complete physical memory/capacity accounting and host reboot/backup remain unverified. Local object publication fsyncs file bytes and publishes atomically; power-loss guarantees, multi-host source ownership and cleanup of retained export resources are not established here.

## Interrupted initial migration recovery

An initial import can be resumed only when its owned migration seed, existing volume, snapshot, private fork and expected manifest are all recorded. Recovery verifies the provider tenant and pinned fork manifest, reuses the same immutable import operation, and commits the ready workspace only after package, blobs and release verification. It never creates replacement volumes or writes the working source. Missing creation IDs or changed manifests remain fenced for operator reconciliation. Launch builds perform source setup/recovery before reserving model spend.

The isolated publisher uses its existing durable quota database as a write-intent journal for its dedicated, single-writer bucket prefix. An unjournaled optional key check returns absent without an S3 GET; every write is journaled before conditional publication. S3 returns 403 for missing objects without ListBucket permission. A recorded intent always reads S3; access failures remain errors, never absence. Conditional writes and incumbent byte verification still reject unexpected remote objects, including after journal loss. The journal and objects must be preserved together; direct out-of-band publication and prefix sharing are unsupported. No ListBucket grant is needed.

Historical reservations blocked by the initial migration can be refunded only when the owned seed hash matches unchanged project source, there is no recorded agent, release or deployment version, and no user message was ever persisted. The builder persists its first user message before agent creation or inference, providing positive pre-run evidence. Refunds retain original reservation keys and audit proof; retries cannot reuse them. Reservations with any possible inference remain charged.

A temporary trusted `SOURCE_RECOVERY_PROJECT` UUID can resume one recorded project during normal web startup using existing systemd service credentials. It never accepts HTTP authority or starts inference. Remove the operator setting after recovery; failure retains the uncertain fence and emits only a fixed diagnostic.

## Builder mount preflight

The provider returns rooted volume subpaths, so mount verification compares `project`, `/project` and `/project/` as the same directory. Volume ID, workspace destination, access mode and the entire mount set still match exactly; traversal, encoding, sibling paths and additional mounts fail. Existing correct mounts are not replaced merely because of the rooted spelling. Model spend is reserved immediately before the run, after mount verification and persisted agent ownership.

Legacy mount-check reservations are refundable only for a ready camelRun workspace with its unchanged initial migration package, exactly its original migration export, no deployment versions and no persisted agent binding. Binding is saved before every source-backed model run, so its absence provides positive pre-run evidence. Reservations keep their keys and audited refunds; any bound or subsequently edited project remains charged conservatively.

## Import and activation

`import_project` commits an immutable private source package. `test_bot` rehearses it with disposable data. Neither creates a deployed version or makes the bot reply in Discord. Publish creates the version and activates it through the trusted runner, checking the current tested package, enrollment, pinned artifact and existing data migrations. A ready channel enrollment is reused; mention replies do not require slash-command registration or another bot installation.

In the app composer, an explicit standalone request such as “deploy,” “deploy please” or “publish it” runs the same Publish action as the Releases button, without paid coding inference. Source changes and mixed requests remain coding instructions. A coding-only MCP grant cannot publish through `camel_build_bot`; use `camel_publish_bot` with deployment scope and `confirmDeployment:true`. Raw chat deploy requests return this guidance before reserving model budget. The coding agent receives current recorded connection status and instructions to distinguish packaging, rehearsal and activation; it never gets Discord tokens or a deployment capability.
