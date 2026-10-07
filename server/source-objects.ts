// Trusted server-to-server Unix capability. No arbitrary hosts, URLs, bucket
// selection, filesystem paths or AWS identity are exposed to web/Worker code.
import { request, createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, rmdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { LIMITS } from "./file-pipeline/package.mjs";
import type { ObjectStore } from "./file-pipeline/store.mjs";
import { assertNoMaintenance } from "../scripts/maintenance.ts";

const Key = z
  .string()
  .regex(/^(blobs|packages|releases|operations|preparations)\/[a-f0-9]{64}$/);
const Input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("get"), key: Key }).strict(),
  z
    .object({
      action: z.literal("put"),
      key: Key,
      bytes: z
        .string()
        .max(4 * 1024 * 1024)
        .regex(
          /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
        ),
    })
    .strict(),
]);
const max = (key: string) =>
  key.startsWith("packages/")
    ? LIMITS.maxPackageBytes
    : key.startsWith("blobs/")
      ? LIMITS.maxFileBytes
      : 4096;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export class SourceObjectClient implements ObjectStore {
  constructor(private socket: string) {
    if (
      !socket.startsWith("/") ||
      socket.length > 300 ||
      /[\r\n\0]/.test(socket)
    )
      throw Error("Private source object socket required");
  }
  private call(input: z.infer<typeof Input>): Promise<any> {
    Input.parse(input);
    const body = JSON.stringify(input);
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socket,
          agent: false,
          path: "/objects",
          method: "POST",
          timeout: 25000,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let raw = Buffer.alloc(0);
          res.on("data", (part) => {
            raw = Buffer.concat([raw, part]);
            if (raw.length > 4 * 1024 * 1024 + 8192) req.destroy();
          });
          res.on("error", () =>
            reject(Error("Private source publisher unavailable")),
          );
          res.on("aborted", () =>
            reject(Error("Private source publisher unavailable")),
          );
          res.on("end", () => {
            try {
              if (res.statusCode !== 200) throw Error();
              resolve(JSON.parse(raw.toString()));
            } catch {
              reject(Error("Private source publisher rejected operation"));
            }
          });
        },
      );
      req.on("error", () =>
        reject(Error("Private source publisher unavailable")),
      );
      req.on("timeout", () => req.destroy());
      req.end(body);
    });
  }
  async get(key: string) {
    const result = await this.call({ action: "get", key });
    if (result.bytes === null) return null;
    const bytes = z
        .string()
        .max(4 * 1024 * 1024)
        .parse(result.bytes),
      data = Buffer.from(bytes, "base64");
    if (data.length > max(key) || data.toString("base64") !== bytes)
      throw Error("Invalid private source object response");
    return data;
  }
  async putIfAbsent(key: string, bytes: Uint8Array) {
    if (bytes.length > max(key)) throw Error("Object size limit");
    await this.call({
      action: "put",
      key,
      bytes: Buffer.from(bytes).toString("base64"),
    });
  }
}
export class SourceObjectQuota {
  private db: DatabaseSync;
  constructor(
    private directory: string,
    private limits: {
      maxBytes: number;
      maxObjects: number;
      maxRequestsPerDay: number;
    },
    binding = "synthetic-test-only",
  ) {
    assertNoMaintenance(directory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(join(directory, ".owner"), { mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "objects.sqlite"));
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA max_page_count=4096; CREATE TABLE IF NOT EXISTS objects(key TEXT PRIMARY KEY,bytes INTEGER NOT NULL,sha TEXT NOT NULL); CREATE TABLE IF NOT EXISTS requests(day TEXT PRIMARY KEY,n INTEGER NOT NULL)",
    );
    chmodSync(join(directory, "objects.sqlite"), 0o600);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS identity(id INTEGER PRIMARY KEY CHECK(id=1),binding TEXT NOT NULL)",
    );
    const old = this.db
      .prepare("SELECT binding FROM identity WHERE id=1")
      .get() as { binding: string } | undefined;
    if (old && old.binding !== binding) {
      this.db.close();
      rmdirSync(join(directory, ".owner"));
      throw Error("Source quota identity differs; preserve and reconcile");
    }
    this.db.prepare("INSERT OR IGNORE INTO identity VALUES(1,?)").run(binding);
  }
  reserve(key: string, bytes?: Buffer, now = Date.now()) {
    Key.parse(key);
    assertNoMaintenance(this.directory);
    const day = new Date(now).toISOString().slice(0, 10);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const n =
        (
          this.db.prepare("SELECT n FROM requests WHERE day=?").get(day) as
            { n: number } | undefined
        )?.n || 0;
      // One conditional Put can perform one conflict read; S3 maxAttempts=1.
      if (n + 2 > this.limits.maxRequestsPerDay)
        throw Error("Source request allowance reached");
      this.db.prepare("DELETE FROM requests WHERE day<?").run(day);
      this.db
        .prepare(
          "INSERT INTO requests VALUES(?,2) ON CONFLICT(day) DO UPDATE SET n=n+2",
        )
        .run(day);
      if (bytes) {
        if (bytes.length > max(key)) throw Error("Object size limit");
        if (
          /^(blobs|packages)\//.test(key) &&
          key.split("/")[1] !== digest(bytes)
        )
          throw Error("Content-addressed object mismatch");
        const old = this.db
          .prepare("SELECT bytes,sha FROM objects WHERE key=?")
          .get(key) as { bytes: number; sha: string } | undefined;
        if (old && (old.bytes !== bytes.length || old.sha !== digest(bytes)))
          throw Error("Immutable source object conflict");
        if (!old) {
          const total = this.db
            .prepare(
              "SELECT count(*) n,coalesce(sum(bytes),0) bytes FROM objects",
            )
            .get() as { n: number; bytes: number };
          if (
            total.n >= this.limits.maxObjects ||
            total.bytes + bytes.length > this.limits.maxBytes
          )
            throw Error("Source storage allowance reached");
          this.db
            .prepare("INSERT INTO objects VALUES(?,?,?)")
            .run(key, bytes.length, digest(bytes));
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  hasWriteIntent(key: string) {
    Key.parse(key);
    assertNoMaintenance(this.directory);
    return !!this.db.prepare("SELECT 1 FROM objects WHERE key=?").get(key);
  }
  close() {
    this.db.close();
    rmdirSync(join(this.directory, ".owner"));
  }
}
export async function listenSourceObjects(
  store: ObjectStore,
  quota: SourceObjectQuota,
  socket: string,
) {
  if (existsSync(socket))
    throw Error("Source socket exists; reconcile previous process");
  let active = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (active >= 4) {
      res.statusCode = 429;
      res.end('{"error":"Private source publisher busy"}');
      return;
    }
    active++;
    try {
      if (req.method !== "POST" || req.url !== "/objects") throw Error();
      let raw = Buffer.alloc(0);
      for await (const part of req) {
        raw = Buffer.concat([raw, part]);
        if (raw.length > 4 * 1024 * 1024 + 8192) throw Error();
      }
      const input = Input.parse(JSON.parse(raw.toString()));
      if (input.action === "get") {
        quota.reserve(input.key);
        const bytes = await store.get(input.key);
        if (bytes && bytes.length > max(input.key)) throw Error();
        res.end(JSON.stringify({ bytes: bytes?.toString("base64") ?? null }));
      } else {
        const bytes = Buffer.from(input.bytes, "base64");
        quota.reserve(input.key, bytes);
        await store.putIfAbsent(input.key, bytes);
        res.end('{"stored":true}');
      }
    } catch {
      res.statusCode = 400;
      res.end('{"error":"Private source publisher rejected operation"}');
    } finally {
      active--;
    }
  });
  server.requestTimeout = 25000;
  server.headersTimeout = 10000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      chmodSync(socket, 0o660);
      resolve();
    });
  });
  return server;
}

// The dedicated prefix has one publisher, and every immutable write is journaled
// BEFORE contacting S3. Unknown keys need no negative GET (S3 returns 403 without
// ListBucket). A write intent survives failure/restart: its reads always contact
// S3 and fail closed. Conditional PUT still checks any unexpected remote object;
// this optimization never permits overwriting or infers absence from a 403.
export function journaledSourceObjects(
  store: ObjectStore,
  quota: SourceObjectQuota,
): ObjectStore {
  return {
    get: async (key) => (quota.hasWriteIntent(key) ? store.get(key) : null),
    putIfAbsent: (key, bytes) => store.putIfAbsent(key, bytes),
  };
}
