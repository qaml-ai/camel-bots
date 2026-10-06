import {
  exportVolume,
  validatePackage,
  LIMITS,
  hash,
  json,
  fail,
  guard,
  bounded,
} from "./package.mjs";

export class ImportService {
  constructor(store, { limits = LIMITS, fault = () => {} } = {}) {
    this.store = store;
    this.limits = limits;
    this.fault = fault;
    this.projects = new Map();
    this.locks = new Map();
  }
  register(projectId, binding) {
    // Trusted control-plane binding: callers cannot supply arbitrary volumes or paths.
    this.projects.set(projectId, Object.freeze({ ...binding }));
  }
  async importReference(ref, context) {
    if (
      !ref ||
      Object.keys(ref).some(
        (k) => !["projectId", "snapshotId", "expectedManifestHash"].includes(k),
      ) ||
      typeof ref.projectId !== "string" ||
      typeof ref.snapshotId !== "string" ||
      (ref.expectedManifestHash !== undefined &&
        !/^[a-f0-9]{64}$/.test(ref.expectedManifestHash))
    )
      fail("INVALID_REFERENCE");
    const b = this.projects.get(ref.projectId);
    const i = context?.identity;
    if (
      !b ||
      !i ||
      i.tenant !== b.tenant ||
      i.agent !== b.agent ||
      i.subject !== b.subject ||
      (i.user ?? i.actor ?? i.subject) !== b.subject ||
      (i.actor !== undefined && i.actor !== b.subject)
    )
      fail("FORBIDDEN_PROJECT");
    if (ref.snapshotId !== b.snapshotId) fail("STALE_SNAPSHOT");
    if (!context.idempotencyKey || context.idempotencyKey.length > 200)
      fail("IDEMPOTENCY_KEY_REQUIRED");
    const operation = hash(
      json({
        tenant: i.tenant,
        agent: i.agent,
        subject: i.subject,
        key: context.idempotencyKey,
      }),
    );
    const fingerprint = hash(
      json({
        projectId: ref.projectId,
        snapshotId: ref.snapshotId,
        expectedManifestHash: ref.expectedManifestHash ?? null,
      }),
    );
    const previous = this.locks.get(operation) ?? Promise.resolve();
    const task = previous
      .catch(() => {})
      .then(() => this.perform(b, ref, operation, fingerprint, context.signal));
    this.locks.set(operation, task);
    try {
      return await task;
    } finally {
      if (this.locks.get(operation) === task) this.locks.delete(operation);
    }
  }
  async perform(binding, ref, operation, fingerprint, signal) {
    const check = guard(this.limits, signal);
    const until = performance.now() + this.limits.maxMs;
    const call = (action) =>
      bounded(action, check, Math.max(1, until - performance.now()));
    const opKey = "operations/" + operation;
    const claim = json({ fingerprint });
    const old = await call(() => this.store.get(opKey));
    if (old && !old.equals(claim)) fail("IDEMPOTENCY_CONFLICT");
    await call(() => this.store.putIfAbsent(opKey, claim));
    // Persist the exact package selected for this operation before importing any
    // blobs. Retrying after a crash or an unknown outcome never reselects source.
    const preparationKey = "preparations/" + operation;
    const prepared = await call(() => this.store.get(preparationKey));
    let pkg;
    if (prepared) {
      const selection = JSON.parse(prepared);
      const bytes = await call(() =>
        this.store.get("packages/" + selection.packageHash),
      );
      if (!bytes) fail("MISSING_PREPARED_PACKAGE");
      pkg = validatePackage(bytes, this.limits, check);
      if (
        pkg.packageHash !== selection.packageHash ||
        pkg.manifestHash !== selection.manifestHash
      )
        fail("HASH_MISMATCH");
    } else {
      pkg = await exportVolume(
        binding.volume,
        binding.prefix,
        this.limits,
        signal,
      );
      check();
      if (
        ref.expectedManifestHash &&
        pkg.manifestHash !== ref.expectedManifestHash
      )
        fail("STALE_MANIFEST");
      validatePackage(pkg.bytes, this.limits, check);
      await call(() =>
        this.store.putIfAbsent("packages/" + pkg.packageHash, pkg.bytes),
      );
      await call(() =>
        this.store.putIfAbsent(
          preparationKey,
          json({
            packageHash: pkg.packageHash,
            manifestHash: pkg.manifestHash,
          }),
        ),
      );
    }
    const validated = validatePackage(pkg.bytes, this.limits, check);
    for (let index = 0; index < validated.entries.length; index++) {
      const entry = validated.entries[index];
      await call(() =>
        this.store.putIfAbsent("blobs/" + hash(entry.data), entry.data),
      );
      await this.fault({ phase: "blob", index });
      check();
    }
    await call(() =>
      this.store.putIfAbsent("packages/" + pkg.packageHash, pkg.bytes),
    );
    // Publish the release only after every object is durable. No partial release.
    const receipt = {
      release: pkg.release,
      manifestHash: pkg.manifestHash,
      packageHash: pkg.packageHash,
      fileCount: pkg.manifest.files.length,
      totalBytes: pkg.manifest.totalBytes,
    };
    await this.fault({ phase: "beforeCommit" });
    check();
    await call(() =>
      this.store.putIfAbsent("releases/" + pkg.manifestHash, json(receipt)),
    );
    await this.fault({ phase: "afterCommit" });
    check();
    return receipt;
  }
}

export function importToolDefinition(service, { schema, tool }) {
  return tool({
    description:
      "Import the authorized synthetic project at its pinned snapshot; return a private release reference.",
    timeoutMs: 30_000,
    exposure: "both",
    input: schema.Object(
      {
        projectId: schema.String({ maxLength: 80 }),
        snapshotId: schema.String({ maxLength: 120 }),
        expectedManifestHash: schema.Optional(
          schema.String({ pattern: "^[a-f0-9]{64}$" }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: (ref, context) => service.importReference(ref, context),
  });
}
