import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockVolume } from "./file-fixtures/mock-volume.mjs";
import { seed, PREFIX, fixture } from "./file-fixtures/fixtures.mjs";
import {
  exportVolume,
  makePackage,
  validatePackage,
  LIMITS,
  pathKey,
  json,
  hash,
} from "../server/file-pipeline/package.mjs";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { ImportService } from "../server/file-pipeline/import-service.mjs";

const identity = { tenant: "mock", subject: "owner", agent: "mock-agent" };
async function setup(t, options) {
  const dir = await mkdtemp(join(tmpdir(), "synthetic-publishing-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = new MockVolume();
  await seed(source);
  const snapshot = await source.snapshot();
  const fork = await source.fork({ snapshot: snapshot.id });
  const store = new LocalObjectStore(dir);
  const service = new ImportService(store, options);
  const binding = {
    ...identity,
    snapshotId: snapshot.id,
    volume: fork,
    prefix: PREFIX,
  };
  service.register("project", binding);
  return {
    source,
    snapshot,
    fork,
    store,
    service,
    binding,
    dir,
    ref: { projectId: "project", snapshotId: snapshot.id },
    context: { identity, idempotencyKey: "one" },
  };
}
test("snapshot isolation, deterministic package, full path/type/binary preservation and sibling exclusion", async (t) => {
  const { source, fork } = await setup(t);
  const first = await exportVolume(fork, PREFIX);
  await source.write(PREFIX + "/README.txt", "mutated", {
    contentType: "text/plain",
  });
  const second = await exportVolume(fork, PREFIX);
  assert.deepEqual(first.bytes, second.bytes);
  assert.notEqual(
    first.manifestHash,
    (await exportVolume(source, PREFIX)).manifestHash,
  );
  const parsed = validatePackage(first.bytes);
  assert.equal(parsed.entries.length, 8);
  for (const entry of fixture) {
    const found = parsed.entries.find((e) => e.path === entry.path);
    assert.deepEqual(found.data, entry.data);
    assert.equal(found.contentType, entry.contentType);
  }
  assert(!first.bytes.includes(Buffer.from("DO_NOT_EXPORT")));
  assert.equal(
    makePackage([...fixture].reverse()).manifestHash,
    first.manifestHash,
  );
});
test("partial failure has no release; durable selection retries identical after service restart/source changes", async (t) => {
  let failed = false;
  const s = await setup(t, {
    fault: ({ phase, index }) => {
      if (!failed && phase === "blob" && index === 2) {
        failed = true;
        throw new Error("synthetic fault");
      }
    },
  });
  const initial = await exportVolume(s.fork, PREFIX);
  await assert.rejects(
    s.service.importReference(s.ref, s.context),
    /synthetic fault/,
  );
  assert.equal(await s.store.get("releases/" + initial.manifestHash), null);
  await s.fork.write(PREFIX + "/README.txt", "tampered private fork", {
    contentType: "text/plain",
  });
  const restarted = new ImportService(s.store);
  restarted.register("project", s.binding);
  const receipt = await restarted.importReference(s.ref, s.context);
  assert.equal(receipt.manifestHash, initial.manifestHash);
  const packageBytes = await s.store.get("packages/" + receipt.packageHash);
  const parsed = validatePackage(packageBytes);
  for (const entry of parsed.entries)
    assert.deepEqual(
      await s.store.get("blobs/" + hash(entry.data)),
      entry.data,
    );
  assert.deepEqual(await restarted.importReference(s.ref, s.context), receipt);
});
test("unknown response after release commit is safe to retry", async (t) => {
  const s = await setup(t, {
    fault: ({ phase }) => {
      if (phase === "afterCommit") throw new Error("lost response");
    },
  });
  const expected = await exportVolume(s.fork, PREFIX);
  await assert.rejects(
    s.service.importReference(s.ref, s.context),
    /lost response/,
  );
  assert(await s.store.get("releases/" + expected.manifestHash));
  s.service.fault = () => {};
  assert.equal(
    (await s.service.importReference(s.ref, s.context)).manifestHash,
    expected.manifestHash,
  );
});
test("concurrent same-key retry is serialized; different expected hash conflicts", async (t) => {
  const s = await setup(t);
  const [a, b] = await Promise.all([
    s.service.importReference(s.ref, s.context),
    s.service.importReference(s.ref, s.context),
  ]);
  assert.deepEqual(a, b);
  await assert.rejects(
    s.service.importReference(
      { ...s.ref, expectedManifestHash: "f".repeat(64) },
      s.context,
    ),
    { code: "IDEMPOTENCY_CONFLICT" },
  );
});
test("reject wrong tenant/agent/subject/actor, stale snapshot/manifest and full source arguments", async (t) => {
  const s = await setup(t);
  for (const change of [
    { tenant: "reviewer" },
    { agent: "other" },
    { subject: "other" },
    { user: "other" },
    { actor: "other" },
  ])
    await assert.rejects(
      s.service.importReference(s.ref, {
        ...s.context,
        identity: { ...identity, ...change },
      }),
      { code: "FORBIDDEN_PROJECT" },
    );
  await assert.rejects(
    s.service.importReference({ ...s.ref, snapshotId: "stale" }, s.context),
    { code: "STALE_SNAPSHOT" },
  );
  await assert.rejects(
    s.service.importReference({ ...s.ref, files: fixture }, s.context),
    { code: "INVALID_REFERENCE" },
  );
  await assert.rejects(
    s.service.importReference(
      { ...s.ref, expectedManifestHash: "0".repeat(64) },
      s.context,
    ),
    { code: "STALE_MANIFEST" },
  );
});
test("reject traversal, Windows paths, encoded separators, NFC aliases and duplicate normalized/case paths", () => {
  for (const p of [
    "../secret",
    "/secret",
    "a/../b",
    "a//b",
    "a\\b",
    "C:foo",
    "a/%2e%2e/b",
    "a\u0000b",
    "a./b",
    "NUL.txt",
    "cafe\u0301.txt",
  ])
    assert.throws(() => pathKey(p), { code: "UNSAFE_PATH" });
  assert.throws(() => makePackage([fixture[0], fixture[0]]), {
    code: "DUPLICATE_PATH",
  });
  assert.throws(
    () => makePackage([fixture[0], { ...fixture[0], path: "PACKAGE.JSON" }]),
    { code: "DUPLICATE_PATH" },
  );
  assert.throws(() => makePackage([{ ...fixture[0], type: "symlink" }]), {
    code: "UNSAFE_FILE_TYPE",
  });
});
test("reject unsafe archives, malformed base64, hash/size/type tampering, unknown fields and noncanonical JSON", () => {
  const pkg = makePackage(fixture);
  for (const bytes of [
    Buffer.from("PK\x03\x04unsafe zip"),
    Buffer.from("ustar"),
  ])
    assert.throws(() => validatePackage(bytes), { code: "INVALID_PACKAGE" });
  for (const edit of [
    (v) => (v.format = "zip"),
    (v) => (v.files[0].base64 = "*"),
    (v) => (v.files[0].base64 = "YQ=="),
    (v) => (v.manifest.files[0].type = "symlink"),
    (v) => (v.files[0].extra = true),
    (v) => v.manifest.totalBytes++,
    (v) => v.manifest.files.reverse(),
    (v) => (v.files[0].path = "../escape"),
  ]) {
    const changed = JSON.parse(pkg.bytes);
    edit(changed);
    assert.throws(() => validatePackage(json(changed)));
  }
  assert.throws(
    () =>
      validatePackage(
        Buffer.from(JSON.stringify(JSON.parse(pkg.bytes), null, 2)),
      ),
    { code: "NON_CANONICAL_PACKAGE" },
  );
  const duplicateKey = pkg.bytes
    .toString()
    .replace('"format":', '"format":"bad","format":');
  assert.throws(() => validatePackage(Buffer.from(duplicateKey)), {
    code: "NON_CANONICAL_PACKAGE",
  });
});
test("file count, individual/total/package size and depth limits", async (t) => {
  assert.throws(() => makePackage(fixture, { ...LIMITS, maxFiles: 7 }), {
    code: "FILE_COUNT_LIMIT",
  });
  assert.throws(() => makePackage(fixture, { ...LIMITS, maxFileBytes: 4 }), {
    code: "FILE_SIZE_LIMIT",
  });
  assert.throws(() => makePackage(fixture, { ...LIMITS, maxTotalBytes: 100 }), {
    code: "TOTAL_SIZE_LIMIT",
  });
  assert.throws(
    () => makePackage(fixture, { ...LIMITS, maxPackageBytes: 100 }),
    { code: "PACKAGE_SIZE_LIMIT" },
  );
  assert.throws(() => pathKey("a/".repeat(17) + "b"), { code: "UNSAFE_PATH" });
  const { fork } = await setup(t);
  await assert.rejects(exportVolume(fork, PREFIX, { ...LIMITS, maxFiles: 7 }), {
    code: "FILE_COUNT_LIMIT",
  });
  await assert.rejects(
    exportVolume(fork, PREFIX, { ...LIMITS, maxFileBytes: 4 }),
    { code: "FILE_SIZE_LIMIT" },
  );
});
test("pagination across 64 files; repeated cursors and out-of-prefix listings fail closed", async () => {
  const v = new MockVolume();
  for (let i = 0; i < 64; i++)
    await v.write(PREFIX + "/" + String(i).padStart(2, "0") + ".txt", "x", {
      contentType: "text/plain",
    });
  assert.equal((await exportVolume(v, PREFIX)).manifest.files.length, 64);
  await v.write(PREFIX + "/65.txt", "x", { contentType: "text/plain" });
  await assert.rejects(exportVolume(v, PREFIX), { code: "FILE_COUNT_LIMIT" });
  const row = {
    path: PREFIX + "/one",
    size: 1,
    version: 1,
    contentType: "text/plain",
  };
  await assert.rejects(
    exportVolume(
      { list: async () => ({ files: [row], next: "same" }) },
      PREFIX,
    ),
    { code: "INVALID_CURSOR" },
  );
  await assert.rejects(
    exportVolume(
      {
        list: async () => ({
          files: [{ ...row, path: "projects/sibling/secret" }],
        }),
      },
      PREFIX,
    ),
    { code: "OUTSIDE_PREFIX" },
  );
  await assert.rejects(
    exportVolume(
      { list: async () => ({ files: [{ ...row, type: "symlink" }] }) },
      PREFIX,
    ),
    { code: "UNSAFE_FILE_TYPE" },
  );
});
test("live API root slash is accepted only at the volume boundary; package paths stay relative", async (t) => {
  const { fork } = await setup(t);
  const list = fork.list.bind(fork);
  fork.list = async (options) => {
    const page = await list(options);
    return {
      ...page,
      files: page.files.map((e) => ({ ...e, path: "/" + e.path })),
    };
  };
  const pkg = await exportVolume(fork, PREFIX);
  assert.equal(pkg.manifestHash, makePackage(fixture).manifestHash);
  assert(pkg.manifest.files.every((e) => !e.path.startsWith("/")));
  fork.list = async (options) => {
    const page = await list(options);
    return {
      ...page,
      files: page.files.map((e) => ({ ...e, path: "//" + e.path })),
    };
  };
  await assert.rejects(exportVolume(fork, PREFIX), { code: "OUTSIDE_PREFIX" });
});
test("version and listing changes mid-export are rejected, cancellation and stalled reads are bounded", async (t) => {
  const { fork } = await setup(t);
  const read = fork.read.bind(fork);
  fork.read = async (path, options) => {
    const r = await read(path, options);
    return { ...r, version: r.version + 1 };
  };
  await assert.rejects(exportVolume(fork, PREFIX), { code: "SOURCE_CHANGED" });
  const s = await setup(t);
  let reads = 0;
  const originalRead = s.fork.read.bind(s.fork);
  s.fork.read = async (path, options) => {
    const r = await originalRead(path, options);
    if (++reads === 1)
      await s.fork.write(PREFIX + "/new.txt", "x", {
        contentType: "text/plain",
      });
    return r;
  };
  await assert.rejects(exportVolume(s.fork, PREFIX), {
    code: "SOURCE_CHANGED",
  });
  await assert.rejects(
    exportVolume(s.fork, PREFIX, LIMITS, AbortSignal.abort()),
    { code: "ABORTED" },
  );
  const start = performance.now();
  await assert.rejects(
    exportVolume({ list: () => new Promise(() => {}) }, PREFIX, {
      ...LIMITS,
      maxMs: 20,
    }),
    { code: "TIME_LIMIT" },
  );
  assert(performance.now() - start < 500);
});
test("object store rejects arbitrary keys and conflicts, and partial blob bytes cannot become a release", async (t) => {
  const s = await setup(t);
  assert.throws(() => s.store.path("../escape"), { code: "UNSAFE_OBJECT_KEY" });
  const key = "blobs/" + "a".repeat(64);
  await s.store.putIfAbsent(key, Buffer.from("first"));
  await assert.rejects(s.store.putIfAbsent(key, Buffer.from("other")), {
    code: "OBJECT_CONFLICT",
  });
  const initial = await exportVolume(s.fork, PREFIX);
  await s.store.putIfAbsent(
    "blobs/" + hash(fixture[0].data),
    Buffer.from("corrupted"),
  );
  await assert.rejects(s.service.importReference(s.ref, s.context), {
    code: "OBJECT_CONFLICT",
  });
  assert.equal(await s.store.get("releases/" + initial.manifestHash), null);
});
test("object store rejects symlink files and namespace directories", async (t) => {
  const s = await setup(t);
  const key = "blobs/" + "b".repeat(64);
  await mkdir(join(s.dir, "blobs"));
  await symlink("/etc/hosts", s.store.path(key));
  await assert.rejects(s.store.get(key), { code: "UNSAFE_STORE_FILE" });
  await assert.rejects(s.store.putIfAbsent(key, Buffer.from("x")), {
    code: "UNSAFE_STORE_FILE",
  });
  await symlink(tmpdir(), join(s.dir, "packages"));
  await assert.rejects(
    s.store.putIfAbsent("packages/" + "c".repeat(64), Buffer.from("x")),
    { code: "UNSAFE_STORE_DIRECTORY" },
  );
});
