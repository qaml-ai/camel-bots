import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { S3ObjectStore } from "../server/source-s3.ts";
import { SourceWorkspace } from "../server/source-workspace.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { Store } from "../server/store.ts";
import {
  SourceObjectQuota,
  SourceObjectClient,
  listenSourceObjects,
  journaledSourceObjects,
} from "../server/source-objects.ts";
import { hash } from "../server/file-pipeline/package.mjs";
test("actual SDK HTTP local S3-compatible adapter enforces conditional immutable writes, encryption request, bounded keys and source pipeline restart (no AWS)", async (t) => {
  let missingStatus = 404;
  const objects = new Map<string, Buffer>(),
    requests: {
      method: string;
      key: string;
      conditional?: string;
      encrypted?: string;
    }[] = [];
  const server = createServer(async (req, res) => {
    const key = new URL(req.url!, "http://127.0.0.1").pathname;
    requests.push({
      method: req.method!,
      key,
      conditional: req.headers["if-none-match"] as string,
      encrypted: req.headers["x-amz-server-side-encryption"] as string,
    });
    if (req.method === "PUT") {
      const chunks = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const bytes = Buffer.concat(chunks);
      if (objects.has(key)) {
        res.writeHead(412, { "content-type": "application/xml" });
        res.end("<Error><Code>PreconditionFailed</Code></Error>");
        return;
      }
      objects.set(key, bytes);
      res.writeHead(200, { etag: '"' + hash(bytes) + '"' });
      res.end();
    } else if (req.method === "GET") {
      const bytes = objects.get(key);
      if (!bytes) {
        res.writeHead(missingStatus, { "content-type": "application/xml" });
        res.end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      res.writeHead(200, {
        "content-length": bytes.length,
        "content-type": "application/octet-stream",
      });
      res.end(bytes);
    } else {
      res.writeHead(405);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address() as { port: number },
    root = mkdtempSync(join(tmpdir(), "local-s3-source-")),
    store = new Store(join(root, "control.sqlite"));
  const sdk = new S3ObjectStore("synthetic-source", "private-fixture", {
    region: "us-west-2",
    endpoint: `http://127.0.0.1:${address.port}`,
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: {
      accessKeyId: "LOCAL_FIXTURE_ONLY",
      secretAccessKey: "LOCAL_FIXTURE_ONLY",
    },
  });
  t.after(async () => {
    if (publisher) {
      await new Promise<void>((r) => publisher.close(() => r()));
      quota.close();
    }
    sdk.close();
    store.close();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  });
  const key = "blobs/" + hash("first");
  await sdk.putIfAbsent(key, Buffer.from("first"));
  await sdk.putIfAbsent(key, Buffer.from("first"));
  assert.equal((await sdk.get(key))!.toString(), "first");
  await assert.rejects(
    sdk.putIfAbsent(key, Buffer.from("changed")),
    /conflict/,
  );
  await assert.rejects(sdk.get("../arbitrary"), /read failed/);
  await assert.rejects(
    sdk.putIfAbsent("blobs/" + hash("x"), Buffer.alloc(512 * 1024 + 1)),
    /size limit/,
  );
  assert.equal(await sdk.get("blobs/" + "f".repeat(64)), null);
  missingStatus = 403; // Actual S3 behavior without ListBucket permission.
  await assert.rejects(sdk.get("operations/" + "e".repeat(64)), /read failed/);
  let quota = new SourceObjectQuota(join(root, "quota"), {
    maxBytes: 1000000,
    maxObjects: 100,
    maxRequestsPerDay: 1000,
  });
  const socket = join(root, "publisher.sock");
  let publisher = await listenSourceObjects(
    journaledSourceObjects(sdk, quota),
    quota,
    socket,
  );

  const client = new SourceObjectClient(socket);
  assert.equal(await client.get("operations/" + "e".repeat(64)), null);
  const unexpectedKey = "operations/" + "c".repeat(64);
  objects.set(
    "/synthetic-source/private-fixture/" + unexpectedKey,
    Buffer.from("external incumbent"),
  );
  assert.equal(await client.get(unexpectedKey), null);
  await assert.rejects(
    client.putIfAbsent(unexpectedKey, Buffer.from("different claim")),
    /rejected/,
  );
  assert.equal(
    objects
      .get("/synthetic-source/private-fixture/" + unexpectedKey)!
      .toString(),
    "external incumbent",
  );
  const unknownWrite = "operations/" + "d".repeat(64);
  quota.reserve(unknownWrite, Buffer.from("uncertain"));
  await assert.rejects(client.get(unknownWrite), /rejected/); // A failed write intent is never assumed absent.
  const runtime = new LocalSourceRuntime(store),
    pipeline = new SourceWorkspace(store, client, runtime),
    bot = store.create("owner", "Synthetic S3");
  await pipeline.migrate(bot);
  const release = structuredClone(bot.sourceRelease!);
  await new Promise<void>((r) => publisher.close(() => r()));
  quota.close();
  quota = new SourceObjectQuota(join(root, "quota"), {
    maxBytes: 1000000,
    maxObjects: 100,
    maxRequestsPerDay: 1000,
  });
  publisher = await listenSourceObjects(
    journaledSourceObjects(sdk, quota),
    quota,
    socket,
  );
  const restarted = new SourceWorkspace(store, client, runtime);
  assert.deepEqual((await restarted.resolve(release)).files, bot.files);
  const writes = requests.filter((r) => r.method === "PUT");
  assert(writes.length > 5);
  assert(
    writes.every((r) => r.conditional === "*" && r.encrypted === "AES256"),
  );
  assert(
    requests.every((r) =>
      r.key.startsWith("/synthetic-source/private-fixture/"),
    ),
  );
  objects.set(
    "/synthetic-source/private-fixture/packages/" + release.packageHash,
    Buffer.from("corrupt"),
  );
  await assert.rejects(restarted.resolve(release), /corrupt/);
});
