import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { RequestPresigner } from "@smithy/types";

/** Where snapshots live: S3 in production, a directory in local development, memory in tests. */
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

export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly endpointHost?: string;
  private readonly forcePathStyle: boolean;
  constructor(client: S3Client, options: { bucket: string; prefix?: string; endpoint?: string; forcePathStyle?: boolean }) {
    this.client = client;
    this.bucket = options.bucket;
    this.prefix = options.prefix ?? "";
    this.endpointHost = options.endpoint ? new URL(options.endpoint).host : undefined;
    this.forcePathStyle = Boolean(options.forcePathStyle);
  }

  async put(key: string, body: Uint8Array) {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.prefix + key, Body: body }));
  }

  async get(key: string) {
    try {
      const { Body } = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.prefix + key }));
      return Body ? await Body.transformToByteArray() : new Uint8Array();
    } catch (error) {
      if (error instanceof NoSuchKey) return undefined;
      throw error;
    }
  }

  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.prefix + key }));
  }

  /** The private bucket's HTTPS host. Picture links never use the application's origin. */
  async host(): Promise<string> {
    if (this.endpointHost) return this.endpointHost;
    const region = await this.client.config.region();
    return `${this.bucket}.s3.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
  }

  /**
   * Use the S3 client's SigV4 presigner and credential provider; no request or object bytes leave this process.
   * PreviewFiles' HMAC links are verified by our app; S3/R2 needs SigV4 to serve pictures on the bucket's own host.
   */
  async signedGet(key: string, contentType: string, expiresIn = 600): Promise<string> {
    const hostname = await this.host();
    const encodedKey = (this.prefix + key).split("/").map(encodeURIComponent).join("/");
    const path = this.forcePathStyle ? `/${encodeURIComponent(this.bucket)}/${encodedKey}` : `/${encodedKey}`;
    // S3Client's default signer is SignatureV4MultiRegion, which also implements RequestPresigner.
    const signer = await this.client.config.signer() as unknown as RequestPresigner;
    const signed = await signer.presign({ protocol: "https:", hostname, method: "GET", path,
      headers: { host: hostname, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
      query: { "response-content-type": contentType, "response-content-disposition": "inline", "response-cache-control": "private, max-age=600" },
    }, { expiresIn });
    const url = new URL(`https://${hostname}${signed.path}`);
    for (const [name, values] of Object.entries(signed.query ?? {})) {
      for (const value of Array.isArray(values) ? values : [values]) url.searchParams.append(name, value ?? "");
    }
    return url.toString();
  }

  async *list(prefix: string) {
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.prefix + prefix, ContinuationToken: token }));
      for (const object of page.Contents ?? []) {
        if (object.Key) yield { key: object.Key.slice(this.prefix.length), modified: object.LastModified ?? new Date(0) };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
}
