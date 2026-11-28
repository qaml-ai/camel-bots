/**
 * Compile-time shim for Node-only / AWS SDK / native voice packages and virtual in-memory
 * read-only assets (`prelude.js`, `bot-sdk.d.ts`, `docs/*.md`, `templates/catalog/*.json`)
 * for the pure Cloudflare Workers bundle.
 *
 * Mapped via `alias` in `cloudflare-worker/wrangler.jsonc`.
 */
import { BOT_SDK_DTS } from "../../src/runtime/generated-ts-libs.ts";
import {
  EMBEDDED_PRELUDE,
  EMBEDDED_DOCS,
  EMBEDDED_CATALOG,
  EMBEDDED_CHANGELOG,
  EMBEDDED_RELEASED,
  EMBEDDED_RELEASED_UI,
  EMBEDDED_TEMPLATE_PATHS,
  EMBEDDED_CORE_VERSION,
} from "./generated-embedded-assets.ts";

const EMBEDDED_TEMPLATE_PATH_SET = new Set(EMBEDDED_TEMPLATE_PATHS);

function unavailable(name: string): never {
  throw new Error(`${name} is unavailable in the pure Cloudflare Workers runtime`);
}

class UnsupportedStub {
  constructor() {
    unavailable("Node/AWS/native client");
  }
}

// @aws-sdk/client-s3
export class S3Client extends UnsupportedStub {}
export class DeleteObjectCommand extends UnsupportedStub {}
export class GetObjectCommand extends UnsupportedStub {}
export class ListObjectsV2Command extends UnsupportedStub {}
export class PutObjectCommand extends UnsupportedStub {}
export class NoSuchKey extends Error {
  constructor(message = "NoSuchKey") {
    super(message);
    this.name = "NoSuchKey";
  }
}

// @aws-sdk/client-kms
export class KMSClient extends UnsupportedStub {}
export class EncryptCommand extends UnsupportedStub {}
export class DecryptCommand extends UnsupportedStub {}

// @aws-sdk/client-sesv2
export class SESv2Client extends UnsupportedStub {}
export class SendEmailCommand extends UnsupportedStub {}

// @aws-sdk/client-cloudwatch
export class CloudWatchClient extends UnsupportedStub {}
export class DescribeAlarmsCommand extends UnsupportedStub {}
export class DescribeAlarmHistoryCommand extends UnsupportedStub {}

// esbuild
export function context(): never {
  unavailable("esbuild.context (use WorkerBuilds)");
}

// ws
export class WebSocket extends UnsupportedStub {}

// node:child_process
export function fork(): never {
  unavailable("child_process.fork");
}
export function spawn(): never {
  unavailable("child_process.spawn");
}

// node:sqlite
export class DatabaseSync extends UnsupportedStub {}

function pathString(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.pathname;
  if (input && typeof input === "object" && "pathname" in input && typeof (input as { pathname?: unknown }).pathname === "string") {
    return (input as { pathname: string }).pathname;
  }
  return String(input ?? "");
}

function lookupEmbeddedFile(input: unknown): string | undefined {
  const p = pathString(input).replace(/\\/g, "/");
  if (p.endsWith("/bot-sdk.d.ts") || p === "bot-sdk.d.ts") return BOT_SDK_DTS;
  if (p.endsWith("/prelude.js") || p === "prelude.js") return EMBEDDED_PRELUDE;
  const docMatch = /(?:^|\/)docs\/([a-z0-9._-]+\.md)$/i.exec(p);
  if (docMatch && Object.hasOwn(EMBEDDED_DOCS, docMatch[1]!)) {
    return EMBEDDED_DOCS[docMatch[1]!];
  }
  const catMatch = /(?:^|\/)templates\/catalog\/([a-z0-9._-]+\.json)$/i.exec(p);
  if (catMatch && Object.hasOwn(EMBEDDED_CATALOG, catMatch[1]!)) {
    return EMBEDDED_CATALOG[catMatch[1]!];
  }
  if (p.endsWith("/templates/changelog.json") || p === "templates/changelog.json") {
    return EMBEDDED_CHANGELOG;
  }
  if (p.endsWith("/templates/released.json") || p === "templates/released.json") {
    return EMBEDDED_RELEASED;
  }
  if (p.endsWith("/templates/released-ui.json") || p === "templates/released-ui.json") {
    return EMBEDDED_RELEASED_UI;
  }
  if (p.endsWith("/templates/lib/core/version.ts") || p === "templates/lib/core/version.ts") {
    return EMBEDDED_CORE_VERSION;
  }
  return undefined;
}

function isEmbeddedTemplatePath(input: unknown): boolean {
  const p = pathString(input).replace(/\\/g, "/");
  const idx = p.lastIndexOf("/templates/");
  const rel = idx >= 0 ? p.slice(idx + "/templates/".length) : p.startsWith("templates/") ? p.slice("templates/".length) : "";
  return rel.length > 0 && EMBEDDED_TEMPLATE_PATH_SET.has(rel);
}

// node:fs (virtual read-only shim for embedded static assets)
export function readFileSync(filePath: unknown, encoding?: unknown): string | Buffer {
  const found = lookupEmbeddedFile(filePath);
  if (found !== undefined) {
    return encoding ? found : Buffer.from(found, "utf8");
  }
  const err = new Error(`ENOENT: no such file or directory, open ${JSON.stringify(pathString(filePath))}`) as Error & { code?: string };
  err.code = "ENOENT";
  throw err;
}
export function existsSync(filePath: unknown): boolean {
  return lookupEmbeddedFile(filePath) !== undefined || isEmbeddedTemplatePath(filePath);
}
export function readdirSync(dirPath: unknown): string[] {
  const p = pathString(dirPath).replace(/\\/g, "/").replace(/\/+$/, "");
  if (p.endsWith("/templates/catalog") || p === "templates/catalog") {
    return Object.keys(EMBEDDED_CATALOG).sort();
  }
  return [];
}
export function realpathSync(filePath: unknown): string {
  return pathString(filePath);
}
export function statSync(filePath: unknown): { isFile(): boolean; isDirectory(): boolean; size: number } {
  const found = lookupEmbeddedFile(filePath);
  if (found !== undefined) {
    return { isFile: () => true, isDirectory: () => false, size: found.length };
  }
  if (isEmbeddedTemplatePath(filePath)) {
    return { isFile: () => true, isDirectory: () => false, size: 1 };
  }
  const err = new Error(`ENOENT: no such file or directory, stat ${JSON.stringify(pathString(filePath))}`) as Error & { code?: string };
  err.code = "ENOENT";
  throw err;
}
export function mkdirSync(): void {}
export function mkdtempSync(): string {
  unavailable("fs.mkdtempSync");
}
export function rmSync(): void {}
export function symlinkSync(): void {}
export function writeFileSync(): void {
  unavailable("fs.writeFileSync");
}

// sharp / default export for shimmed packages
export default function unsupportedDefault(): never {
  unavailable("sharp/native module");
}
