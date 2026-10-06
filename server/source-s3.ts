// Private immutable object operations only: never creates buckets or IAM resources.
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { hash, LIMITS } from "./file-pipeline/package.mjs";
import type { ObjectStore } from "./file-pipeline/store.mjs";
export class S3ObjectStore implements ObjectStore {
  private client: S3Client;
  constructor(
    private bucket: string,
    private prefix: string,
    config: S3ClientConfig,
    private kmsKey?: string,
  ) {
    if (
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
      !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(prefix)
    )
      throw Error("Invalid private source object configuration");
    this.client = new S3Client(config);
  }
  private key(key: string) {
    if (
      !/^(blobs|packages|releases|operations|preparations)\/[a-f0-9]{64}$/.test(
        key,
      )
    )
      throw Error("Unsafe object key");
    return this.prefix + "/" + key;
  }
  private max(key: string) {
    return key.startsWith("packages/")
      ? LIMITS.maxPackageBytes
      : key.startsWith("blobs/")
        ? LIMITS.maxFileBytes
        : 4096;
  }
  async get(key: string): Promise<Buffer | null> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.key(key) }),
        { abortSignal: AbortSignal.timeout(20000) },
      );
      if (
        result.ContentLength !== undefined &&
        result.ContentLength > this.max(key)
      ) {
        (result.Body as { destroy?: () => void })?.destroy?.();
        throw Error("Object size limit");
      }
      const parts: Buffer[] = [];
      let size = 0;
      if (!result.Body) throw Error("Object body unavailable");
      for await (const part of result.Body as AsyncIterable<Uint8Array>) {
        size += part.length;
        if (size > this.max(key)) {
          (result.Body as { destroy?: () => void })?.destroy?.();
          throw Error("Object size limit");
        }
        parts.push(Buffer.from(part));
      }
      return Buffer.concat(parts);
    } catch (error) {
      if (
        (error as { $metadata?: { httpStatusCode: number } }).$metadata
          ?.httpStatusCode === 404
      )
        return null;
      // SDK/network messages can include URLs or credentials. Fixed boundary error.
      throw Error("Private source object read failed");
    }
  }
  async putIfAbsent(key: string, bytes: Uint8Array) {
    if (bytes.length > this.max(key)) throw Error("Object size limit");
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.key(key),
          Body: bytes,
          IfNoneMatch: "*",
          ServerSideEncryption: this.kmsKey ? "aws:kms" : "AES256",
          ...(this.kmsKey ? { SSEKMSKeyId: this.kmsKey } : {}),
          ContentType: "application/octet-stream",
        }),
        { abortSignal: AbortSignal.timeout(20000) },
      );
    } catch (error) {
      if (
        (error as { $metadata?: { httpStatusCode: number } }).$metadata
          ?.httpStatusCode !== 412
      )
        throw Error("Private source object publication failed");
      const existing = await this.get(key);
      if (!existing || hash(existing) !== hash(bytes))
        throw Error("Immutable source object conflict");
    }
  }
  close() {
    this.client.destroy();
  }
}
