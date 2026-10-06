import { randomUUID } from "node:crypto";
import { fail } from "../../server/file-pipeline/package.mjs";

// Contract fixture, explicitly not a live camelRun implementation.
export class MockVolume {
  constructor(files = new Map()) {
    this.id = "mock-" + randomUUID();
    this.files = new Map(files);
    this.seq = 0;
    this.snapshots = new Map();
  }
  async write(
    path,
    data,
    { contentType = "application/octet-stream", version } = {},
  ) {
    const old = this.files.get(path);
    if (version !== undefined && (old?.version ?? 0) !== version)
      fail("VERSION_CONFLICT");
    const entry = {
      path,
      data: Buffer.from(data),
      version: (old?.version ?? 0) + 1,
      contentType,
      size: Buffer.byteLength(data),
    };
    this.files.set(path, entry);
    this.seq++;
    return { ...entry, data: undefined };
  }
  async read(path, { range } = {}) {
    const entry = this.files.get(path);
    if (!entry) fail("NOT_FOUND");
    return {
      data: Buffer.from(
        range ? entry.data.subarray(range[0], range[1]) : entry.data,
      ),
      version: entry.version,
      contentType: entry.contentType,
    };
  }
  async list({ prefix = "", after, limit = 32 } = {}) {
    const rows = [...this.files.values()]
      .filter((f) => f.path.startsWith(prefix) && (!after || f.path > after))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    return {
      files: rows.slice(0, limit).map(({ data, ...entry }) => entry),
      next: rows.length > limit ? rows[limit - 1].path : undefined,
    };
  }
  async snapshot() {
    const id = "mock-snapshot-" + randomUUID();
    this.snapshots.set(id, new Map(this.files));
    return { id, volume: this.id, seq: this.seq };
  }
  async fork({ snapshot } = {}) {
    if (snapshot && !this.snapshots.has(snapshot)) fail("NOT_FOUND");
    return new MockVolume(snapshot ? this.snapshots.get(snapshot) : this.files);
  }
  async remove(path) {
    this.files.delete(path);
    this.seq++;
  }
}
