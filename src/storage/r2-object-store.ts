import type { ObjectStore } from "./object-store.ts";

/** Structural subset of Cloudflare Workers `R2Object` (compiles without `@cloudflare/workers-types`). */
export interface R2ObjectLike {
  readonly key: string;
  readonly uploaded: Date;
}

/** Structural subset of Cloudflare Workers `R2ObjectBody`. */
export interface R2ObjectBodyLike extends R2ObjectLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Structural subset of Cloudflare Workers `R2Objects`. */
export interface R2ObjectsLike {
  readonly objects: ReadonlyArray<R2ObjectLike>;
  readonly truncated: boolean;
  readonly cursor?: string;
}

/** Structural subset of Cloudflare Workers `R2ListOptions`. */
export interface R2ListOptionsLike {
  prefix?: string;
  cursor?: string;
  limit?: number;
}

/** Structural subset of Cloudflare Workers `R2Bucket` binding. */
export interface R2BucketLike {
  put(key: string, value: Uint8Array): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(key: string): Promise<void>;
  list(options?: R2ListOptionsLike): Promise<R2ObjectsLike>;
}

export interface R2ObjectStoreOptions {
  /** Optional key prefix prepended to every object key (default: `""`). */
  prefix?: string;
  /** S3-compatible R2 endpoint for SigV4 presigned URLs (e.g. `https://<accountId>.r2.cloudflarestorage.com`). */
  endpoint?: string;
  /** R2 bucket name (required for SigV4 presigned GETs). */
  bucket?: string;
  /** R2 S3 API access key ID for SigV4 presigned GETs. */
  accessKeyId?: string;
  /** R2 S3 API secret access key for SigV4 presigned GETs. */
  secretAccessKey?: string;
  /** SigV4 signing region (default: `"auto"` for Cloudflare R2). */
  region?: string;
  /** Optional temporary session token (`X-Amz-Security-Token`). */
  sessionToken?: string;
  /** Use path-style URLs `/<bucket>/<key>` vs virtual-hosted `/<key>` (default: `true`). */
  forcePathStyle?: boolean;
  /**
   * Custom public or signed-URL base URL (e.g. `https://pictures.example.com`) used for `host()`
   * and `signedGet()` when serving pictures via a custom host rather than S3 SigV4.
   */
  publicUrl?: string;
  /** Optional custom URL signer when serving via `publicUrl` (receives the full prefixed key). */
  signUrl?: (key: string, contentType: string, expiresIn: number) => Promise<string> | string;
  /** Optional clock override (primarily for deterministic testing). */
  now?: () => Date;
}

export interface PresignS3GetInput {
  endpoint: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  sessionToken?: string;
  forcePathStyle?: boolean;
  contentType?: string;
  expiresIn?: number;
  now?: Date;
}

const TEXT_ENCODER = new TextEncoder();
const MAX_SIGV4_EXPIRES_SECONDS = 7 * 24 * 3600;

/** RFC 3986 URI-encode a single component (SigV4 requires encoding `!`, `'`, `(`, `)`, `*`). */
function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return { amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp };
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? TEXT_ENCODER.encode(data) : new Uint8Array(data);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(digest);
}

async function hmacSha256(key: Uint8Array<ArrayBuffer> | ArrayBuffer, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", cryptoKey, TEXT_ENCODER.encode(data));
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Generate a Signature Version 4 presigned GET URL using pure Web Crypto (`crypto.subtle` HMAC-SHA256).
 * Works with Cloudflare R2 and any S3-compatible object store.
 */
export async function presignS3Get(input: PresignS3GetInput): Promise<string> {
  const expiresIn = input.expiresIn ?? 600;
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_SIGV4_EXPIRES_SECONDS) {
    throw new Error(`Invalid SigV4 expiresIn: ${expiresIn} (must be an integer between 1 and ${MAX_SIGV4_EXPIRES_SECONDS})`);
  }

  const endpointUrl = new URL(input.endpoint);
  const region = input.region?.trim() || "auto";
  const forcePathStyle = input.forcePathStyle ?? true;
  const host = endpointUrl.host;
  const basePath = endpointUrl.pathname.replace(/\/+$/, "");
  const encodedKey = input.key.split("/").map(rfc3986Encode).join("/");
  const canonicalUri = forcePathStyle
    ? `${basePath}/${rfc3986Encode(input.bucket)}/${encodedKey}`
    : `${basePath}/${encodedKey}`;

  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const signedHeaders = "host";

  const queryEntries: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${input.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresIn)],
    ["X-Amz-SignedHeaders", signedHeaders],
    ["response-cache-control", "private, max-age=600"],
    ["response-content-disposition", "inline"],
  ];
  if (input.contentType !== undefined) {
    queryEntries.push(["response-content-type", input.contentType]);
  }
  if (input.sessionToken) {
    queryEntries.push(["X-Amz-Security-Token", input.sessionToken]);
  }

  const encodedQuery = queryEntries
    .map(([k, v]): [string, string] => [rfc3986Encode(k), rfc3986Encode(v)])
    .sort((a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]));
  const canonicalQueryString = encodedQuery.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalHeaders = `host:${host.toLowerCase()}\n`;
  const canonicalRequest = [
    "GET",
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(TEXT_ENCODER.encode(`AWS4${input.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  return `${endpointUrl.protocol}//${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

export interface SignS3RequestInput {
  method: string;
  endpoint: string;
  bucket: string;
  key?: string;
  query?: Record<string, string | undefined>;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  sessionToken?: string;
  forcePathStyle?: boolean;
  body?: Uint8Array;
  contentType?: string;
  now?: Date;
}

/**
 * Sign an HTTP request for Cloudflare R2 or any S3-compatible object store using SigV4 and Web Crypto.
 */
export async function signS3Request(input: SignS3RequestInput): Promise<{ url: string; headers: Record<string, string> }> {
  const endpointUrl = new URL(input.endpoint);
  const region = input.region?.trim() || "auto";
  const forcePathStyle = input.forcePathStyle ?? true;
  const host = endpointUrl.host;
  const basePath = endpointUrl.pathname.replace(/\/+$/, "");
  const canonicalUri = input.key !== undefined
    ? (() => {
      const encodedKey = input.key.split("/").map(rfc3986Encode).join("/");
      return forcePathStyle
        ? `${basePath}/${rfc3986Encode(input.bucket)}/${encodedKey}`
        : `${basePath}/${encodedKey}`;
    })()
    : (forcePathStyle ? `${basePath}/${rfc3986Encode(input.bucket)}` : (basePath || "/"));

  const queryEntries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(input.query ?? {})) {
    if (v !== undefined) queryEntries.push([k, v]);
  }
  const encodedQuery = queryEntries
    .map(([k, v]): [string, string] => [rfc3986Encode(k), rfc3986Encode(v)])
    .sort((a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]));
  const canonicalQueryString = encodedQuery.map(([k, v]) => `${k}=${v}`).join("&");

  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const payloadHash = await sha256Hex(input.body ?? new Uint8Array());

  const headerEntries: Array<[string, string]> = [
    ["host", host.toLowerCase()],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ];
  if (input.contentType) headerEntries.push(["content-type", input.contentType]);
  if (input.sessionToken) headerEntries.push(["x-amz-security-token", input.sessionToken]);
  headerEntries.sort((a, b) => compareCodePoints(a[0], b[0]));

  const canonicalHeaders = headerEntries.map(([k, v]) => `${k}:${v.trim()}\n`).join("");
  const signedHeaders = headerEntries.map(([k]) => k).join(";");
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(TEXT_ENCODER.encode(`AWS4${input.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const headers: Record<string, string> = {
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (input.contentType) headers["content-type"] = input.contentType;
  if (input.sessionToken) headers["x-amz-security-token"] = input.sessionToken;

  const url = `${endpointUrl.protocol}//${host}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ""}`;
  return { url, headers };
}

/**
 * Pure-Workers `ObjectStore` backed by a native Cloudflare R2 binding (`R2Bucket`).
 *
 * - `put` / `get` / `delete` / `list` talk directly to the R2 binding.
 * - `host()` and `signedGet()` support either pure Web Crypto SigV4 presigning
 *   (when `endpoint`, `bucket`, `accessKeyId`, `secretAccessKey` are provided) or a custom
 *   public/signed URL host (`publicUrl` / `signUrl`) for `PagePictures`.
 */
export class R2ObjectStore implements ObjectStore {
  private readonly r2: R2BucketLike;
  private readonly prefix: string;
  private readonly endpoint?: string;
  private readonly bucket?: string;
  private readonly accessKeyId?: string;
  private readonly secretAccessKey?: string;
  private readonly region: string;
  private readonly sessionToken?: string;
  private readonly forcePathStyle: boolean;
  private readonly publicUrl?: string;
  private readonly signUrl?: (key: string, contentType: string, expiresIn: number) => Promise<string> | string;
  private readonly now: () => Date;

  constructor(r2: R2BucketLike, options: R2ObjectStoreOptions = {}) {
    this.r2 = r2;
    this.prefix = options.prefix ?? "";
    this.endpoint = options.endpoint?.trim() || undefined;
    this.bucket = options.bucket?.trim() || undefined;
    this.accessKeyId = options.accessKeyId?.trim() || undefined;
    this.secretAccessKey = options.secretAccessKey?.trim() || undefined;
    this.region = options.region?.trim() || "auto";
    this.sessionToken = options.sessionToken?.trim() || undefined;
    this.forcePathStyle = options.forcePathStyle ?? true;
    this.publicUrl = options.publicUrl?.trim() || undefined;
    this.signUrl = options.signUrl;
    this.now = options.now ?? (() => new Date());

    // Fail fast on malformed URLs.
    if (this.endpoint) new URL(this.endpoint);
    if (this.publicUrl) new URL(this.publicUrl);
  }

  async put(key: string, body: Uint8Array): Promise<void> {
    await this.r2.put(this.prefix + key, body);
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const object = await this.r2.get(this.prefix + key);
    if (!object) return undefined;
    return new Uint8Array(await object.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    await this.r2.delete(this.prefix + key);
  }

  async *list(prefix: string): AsyncIterable<{ key: string; modified: Date }> {
    let cursor: string | undefined;
    do {
      const page = await this.r2.list({
        prefix: this.prefix + prefix,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const object of page.objects) {
        const key = this.prefix && object.key.startsWith(this.prefix)
          ? object.key.slice(this.prefix.length)
          : object.key;
        yield { key, modified: object.uploaded ?? new Date(0) };
      }
      cursor = page.truncated && page.cursor ? page.cursor : undefined;
    } while (cursor);
  }

  private hasSigV4Credentials(): boolean {
    return Boolean(this.endpoint && this.bucket && this.accessKeyId && this.secretAccessKey);
  }

  /** The HTTPS host serving picture URLs (matches the host returned by `signedGet`). */
  async host(): Promise<string> {
    if (this.signUrl && this.publicUrl) return new URL(this.publicUrl).host;
    if (this.hasSigV4Credentials() && this.endpoint) return new URL(this.endpoint).host;
    if (this.publicUrl) return new URL(this.publicUrl).host;
    if (this.endpoint) return new URL(this.endpoint).host;
    throw new Error("R2ObjectStore.host() requires endpoint or publicUrl to be configured");
  }

  /**
   * Produce a time-limited GET URL for `key` using pure Web Crypto SigV4 (when S3 credentials
   * are configured), or delegate to a custom `signUrl` / `publicUrl` host for `PagePictures`.
   */
  async signedGet(key: string, contentType: string, expiresIn = 600): Promise<string> {
    const fullKey = this.prefix + key;
    if (this.signUrl) {
      return await this.signUrl(fullKey, contentType, expiresIn);
    }
    if (this.hasSigV4Credentials()) {
      return presignS3Get({
        endpoint: this.endpoint!,
        bucket: this.bucket!,
        key: fullKey,
        accessKeyId: this.accessKeyId!,
        secretAccessKey: this.secretAccessKey!,
        region: this.region,
        sessionToken: this.sessionToken,
        forcePathStyle: this.forcePathStyle,
        contentType,
        expiresIn,
        now: this.now(),
      });
    }
    if (this.publicUrl) {
      const base = new URL(this.publicUrl);
      const basePath = base.pathname.replace(/\/+$/, "");
      const encodedKey = fullKey.split("/").map(rfc3986Encode).join("/");
      base.pathname = `${basePath}/${encodedKey}`;
      base.search = "";
      base.hash = "";
      return base.toString();
    }
    throw new Error(
      "R2ObjectStore.signedGet() requires SigV4 credentials (endpoint, bucket, accessKeyId, secretAccessKey) or publicUrl/signUrl",
    );
  }
}
