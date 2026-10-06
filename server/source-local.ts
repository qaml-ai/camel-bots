// Persistent synthetic volume implementation for local previews and tests only.
// This is not camelRun, S3, or the bot's Durable Object database.
import { randomUUID } from "node:crypto";
import type { Store } from "./store.ts";
import { LIMITS, pathKey } from "./file-pipeline/package.mjs";
import type { SourceRuntime, SourceVolume } from "./source-workspace.ts";
type Row = { data: string; contentType: string; version: number };
export class LocalSourceRuntime implements SourceRuntime {
  readonly kind = "local" as const;
  constructor(private store: Store) {
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS local_source_volumes(id TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS local_source_snapshots(id TEXT PRIMARY KEY,volume TEXT NOT NULL,json TEXT NOT NULL)",
    );
  }
  async me() {
    return { tenant: "local-fixture" };
  }
  async createVolume() {
    const id = "local-vol-" + randomUUID();
    this.store.db
      .prepare("INSERT INTO local_source_volumes VALUES(?,?)")
      .run(id, "{}");
    return { id };
  }
  volume(id: string): SourceVolume {
    const load = () => {
      const row = this.store.db
        .prepare("SELECT json FROM local_source_volumes WHERE id=?")
        .get(id) as { json: string } | undefined;
      if (!row) throw Error("Source volume unavailable");
      return JSON.parse(row.json) as Record<string, Row>;
    };
    return {
      async list(options = {}) {
        const rows = Object.entries(load())
          .filter(
            ([path]) =>
              path.startsWith(options.prefix || "") &&
              (!options.after || path > options.after),
          )
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        const page = rows.slice(0, options.limit || 32);
        return {
          files: page.map(([path, r]) => ({
            path: "/" + path,
            size: Buffer.from(r.data, "base64").length,
            version: r.version,
            contentType: r.contentType,
          })),
          ...(page.length < rows.length ? { next: page.at(-1)![0] } : {}),
        };
      },
      async read(path, options) {
        path = path.startsWith("/") ? path.slice(1) : path;
        pathKey(path);
        const row = load()[path];
        if (!row) throw Error("Source file unavailable");
        const bytes = Buffer.from(row.data, "base64");
        return {
          data: options?.range
            ? bytes.subarray(options.range[0], options.range[1])
            : bytes,
          version: row.version,
          contentType: row.contentType,
        };
      },
      write: async (path, data, options = {}) => {
        pathKey(path);
        const rows = load(),
          old = rows[path];
        if (
          options.version !== undefined &&
          (old?.version || 0) !== options.version
        )
          throw Error("Source changed; reload before saving");
        const bytes = Buffer.from(data);
        if (bytes.length > LIMITS.maxFileBytes)
          throw Error("Source file size limit");
        rows[path] = {
          data: bytes.toString("base64"),
          contentType: options.contentType || "text/plain",
          version: (old?.version || 0) + 1,
        };
        if (
          Object.keys(rows).length > LIMITS.maxFiles ||
          Object.values(rows).reduce(
            (n, r) => n + Buffer.from(r.data, "base64").length,
            0,
          ) > LIMITS.maxTotalBytes
        )
          throw Error("Source workspace quota reached");
        this.store.db
          .prepare("UPDATE local_source_volumes SET json=? WHERE id=?")
          .run(JSON.stringify(rows), id);
      },
      snapshot: async () => {
        const snapshotId = "local-snap-" + randomUUID();
        this.store.db
          .prepare("INSERT INTO local_source_snapshots VALUES(?,?,?)")
          .run(snapshotId, id, JSON.stringify(load()));
        return { id: snapshotId };
      },
      fork: async ({ snapshot }) => {
        const row = this.store.db
          .prepare(
            "SELECT json FROM local_source_snapshots WHERE id=? AND volume=?",
          )
          .get(snapshot, id) as { json: string } | undefined;
        if (!row) throw Error("Snapshot unavailable");
        const forkId = "local-vol-" + randomUUID();
        this.store.db
          .prepare("INSERT INTO local_source_volumes VALUES(?,?)")
          .run(forkId, row.json);
        return { id: forkId };
      },
    };
  }
}
