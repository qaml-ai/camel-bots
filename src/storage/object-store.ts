import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { presignS3Get, signS3Request } from "./r2-object-store.ts";

/** Where snapshots and blobs live: R2 in production, S3-compatible or a directory in self-hosted Node, memory in tests. */
export interface ObjectStore {
  put(key: string, body: Uint8Array): Promise<void>;
  /** The object's bytes, or undefined when there is none. */
  get(key: string): Promise<Uint8Array | undefined>;
  delete(key: string): Promise<void>;
  /** Every object whose key starts with `prefix`, with when it was last written, in no particular order. */
  list(prefix: string): AsyncIterable<{ key: string; modified: Date }>;
}

export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly modified = new Map<string, Date>();
  async put(key: string, body: Uint8Array) { this.objects.set(key, new Uint8Array(body)); this.modified.set(key, new Date()); }
  async get(key: string) { const body = this.objects.get(key); return body && new Uint8Array(body); }
  async delete(key: string) { this.objects.delete(key); this.modified.delete(key); }
  async *list(prefix: string) {
    for (const key of [...this.objects.keys()]) if (key.startsWith(prefix)) yield { key, modified: this.modified.get(key) ?? new Date(0) };
  }
}

export class FsObjectStore implements ObjectStore {
  private readonly root: string;
  constructor(root: string) { this.root = resolve(root); }

  private path(key: string) {
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error(`Object key outside the store: ${key}`);
    return path;
  }

  async put(key: string, body: Uint8Array) {
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    // Written aside, then renamed, so a reader never sees half an object.
    const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
    await writeFile(temporary, body);
    await rename(temporary, path);
  }

  async get(key: string) {
    try { return new Uint8Array(await readFile(this.path(key))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }

  async delete(key: string) { await rm(this.path(key), { force: true }); }

  async *list(prefix: string) {
    let names: string[];
    try { names = await readdir(this.root, { recursive: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const name of names) {
      const key = name.split(sep).join("/");
      if (!key.startsWith(prefix) || key.split("/").at(-1)!.startsWith(".")) continue;
      const info = await stat(join(this.root, name)).catch(() => undefined);
      if (info?.isFile()) yield { key, modified: info.mtime };
    }
  }
}

export interface S3ObjectStoreOptions {
  bucket: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  sessionToken?: string;
  prefix?: string;
  forcePathStyle?: boolean;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
}

function unescapeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g, (_match, entity: string) => {
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return "\"";
    if (entity === "apos") return "'";
    if (entity === "amp") return "&";
    const code = entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : `&${entity};`;
  });
}

function xmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match ? unescapeXml(match[1]!) : undefined;
}

function parseListObjectsV2Xml(xml: string): {
  contents: Array<{ key: string; modified: Date }>;
  isTruncated: boolean;
  nextContinuationToken?: string;
} {
  const contents: Array<{ key: string; modified: Date }> = [];
  const blockRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  for (let match = blockRe.exec(xml); match; match = blockRe.exec(xml)) {
    const key = xmlTag(match[1]!, "Key");
    if (!key) continue;
    const rawDate = xmlTag(match[1]!, "LastModified");
    const parsed = rawDate ? new Date(rawDate) : new Date(0);
    contents.push({ key, modified: Number.isNaN(parsed.getTime()) ? new Date(0) : parsed });
  }
  const isTruncated = xmlTag(xml, "IsTruncated")?.trim().toLowerCase() === "true";
  const nextContinuationToken = xmlTag(xml, "NextContinuationToken");
  return { contents, isTruncated, nextContinuationToken };
}

/**
 * Fetch-based SigV4 `ObjectStore` for any S3-compatible store (Cloudflare R2, MinIO, etc.).
 */
export class S3ObjectStore implements ObjectStore {
  private readonly bucket: string;
  private readonly endpoint: string;
  private readonly endpointHost: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;
  private readonly sessionToken?: string;
  private readonly prefix: string;
  private readonly forcePathStyle: boolean;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly now: () => Date;

  constructor(options: S3ObjectStoreOptions) {
    this.bucket = options.bucket.trim();
    this.endpoint = options.endpoint.trim();
    this.endpointHost = new URL(this.endpoint).host;
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;
    this.region = options.region?.trim() || "auto";
    this.sessionToken = options.sessionToken?.trim() || undefined;
    this.prefix = options.prefix ?? "";
    this.forcePathStyle = options.forcePathStyle ?? true;
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  async put(key: string, body: Uint8Array, contentType?: string) {
    const payload = new Uint8Array(body);
    const { url, headers } = await signS3Request({
      method: "PUT",
      endpoint: this.endpoint,
      bucket: this.bucket,
      key: this.prefix + key,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      sessionToken: this.sessionToken,
      forcePathStyle: this.forcePathStyle,
      body: payload,
      contentType,
      now: this.now(),
    });
    const response = await this.fetchFn(url, { method: "PUT", headers, body: payload });
    if (!response.ok) {
      throw new Error(`Object store PUT ${key} failed: HTTP ${response.status}`);
    }
  }

  async get(key: string) {
    const { url, headers } = await signS3Request({
      method: "GET",
      endpoint: this.endpoint,
      bucket: this.bucket,
      key: this.prefix + key,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      sessionToken: this.sessionToken,
      forcePathStyle: this.forcePathStyle,
      now: this.now(),
    });
    const response = await this.fetchFn(url, { method: "GET", headers });
    if (response.status === 404) return undefined;
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (text.includes("<Code>NoSuchKey</Code>")) return undefined;
      throw new Error(`Object store GET ${key} failed: HTTP ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async delete(key: string) {
    const { url, headers } = await signS3Request({
      method: "DELETE",
      endpoint: this.endpoint,
      bucket: this.bucket,
      key: this.prefix + key,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      sessionToken: this.sessionToken,
      forcePathStyle: this.forcePathStyle,
      now: this.now(),
    });
    const response = await this.fetchFn(url, { method: "DELETE", headers });
    if (!response.ok && response.status !== 404) {
      throw new Error(`Object store DELETE ${key} failed: HTTP ${response.status}`);
    }
  }

  /** The private bucket's HTTPS host. Picture links never use the application's origin. */
  async host(): Promise<string> {
    return this.endpointHost;
  }

  /**
   * Generate a time-limited SigV4 presigned GET URL; no request or object bytes leave this process.
   * PreviewFiles' HMAC links are verified by our app; R2/S3-compatible storage needs SigV4 to serve pictures on its own host.
   */
  async signedGet(key: string, contentType: string, expiresIn = 600): Promise<string> {
    return presignS3Get({
      endpoint: this.endpoint,
      bucket: this.bucket,
      key: this.prefix + key,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      sessionToken: this.sessionToken,
      forcePathStyle: this.forcePathStyle,
      contentType,
      expiresIn,
      now: this.now(),
    });
  }

  async *list(prefix: string) {
    let token: string | undefined;
    do {
      const { url, headers } = await signS3Request({
        method: "GET",
        endpoint: this.endpoint,
        bucket: this.bucket,
        query: {
          "list-type": "2",
          prefix: this.prefix + prefix,
          ...(token ? { "continuation-token": token } : {}),
        },
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        region: this.region,
        sessionToken: this.sessionToken,
        forcePathStyle: this.forcePathStyle,
        now: this.now(),
      });
      const response = await this.fetchFn(url, { method: "GET", headers });
      if (!response.ok) {
        throw new Error(`Object store LIST ${prefix} failed: HTTP ${response.status}`);
      }
      const page = parseListObjectsV2Xml(await response.text());
      for (const object of page.contents) {
        const key = this.prefix && object.key.startsWith(this.prefix)
          ? object.key.slice(this.prefix.length)
          : object.key;
        yield { key, modified: object.modified };
      }
      token = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (token);
  }
}
