import { mkdir, open, readFile, link, unlink, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { fail, hash, LIMITS } from "./package.mjs";

// Local filesystem implementation of private put-if-absent/get object semantics.
// Does not implement or contact S3. The root must be controlled by this service.
export class LocalObjectStore {
  constructor(root) {
    this.root = resolve(root);
  }
  path(key) {
    if (
      !/^(blobs|packages|releases|operations|preparations)\/[a-f0-9]{64}$/.test(
        key,
      )
    )
      fail("UNSAFE_OBJECT_KEY");
    return join(this.root, key);
  }
  maxBytes(key) {
    return key.startsWith("blobs/")
      ? LIMITS.maxFileBytes
      : key.startsWith("packages/")
        ? LIMITS.maxPackageBytes
        : 4096;
  }
  async directory(key, create) {
    const dir = join(this.root, key.split("/")[0]);
    if (create) {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
    }
    const rootStat = await lstat(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
      fail("UNSAFE_STORE_DIRECTORY");
    if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirStat = await lstat(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink())
      fail("UNSAFE_STORE_DIRECTORY");
    return dir;
  }
  async get(key) {
    const file = this.path(key);
    try {
      await this.directory(key, false);
      const s = await lstat(file);
      if (!s.isFile() || s.isSymbolicLink()) fail("UNSAFE_STORE_FILE");
      if (s.size > this.maxBytes(key)) fail("STORE_SIZE_LIMIT");
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.size > this.maxBytes(key))
          fail("UNSAFE_STORE_FILE");
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  async putIfAbsent(key, bytes) {
    const file = this.path(key);
    if (!(bytes instanceof Uint8Array) || bytes.length > this.maxBytes(key))
      fail("STORE_SIZE_LIMIT");
    const dir = await this.directory(key, true);
    const temporary = join(dir, ".pending-" + randomUUID());
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temporary, file); // atomic visibility after complete file write
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const existing = await this.get(key);
      if (!existing || hash(existing) !== hash(bytes)) fail("OBJECT_CONFLICT");
    } finally {
      await unlink(temporary);
    }
  }
}
