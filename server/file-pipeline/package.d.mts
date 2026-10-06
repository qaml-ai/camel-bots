export interface Limits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxPackageBytes: number;
  maxPathBytes: number;
  maxDepth: number;
  maxMs: number;
  pageSize: number;
}
export interface Entry {
  path: string;
  type: "file";
  contentType: string;
  data: Uint8Array;
}
export interface FileMeta {
  path: string;
  type: "file";
  contentType: string;
  size: number;
  sha256: string;
}
export interface Package {
  bytes: Buffer;
  manifest: { schema: 1; files: FileMeta[]; totalBytes: number };
  manifestHash: string;
  packageHash: string;
  release: string;
}
export interface Volume {
  list(options: { prefix?: string; after?: string; limit?: number }): Promise<{
    files: {
      path: string;
      type?: string;
      size: number;
      version: number;
      contentType: string;
    }[];
    next?: string;
  }>;
  read(
    path: string,
    options?: { range?: [number, number?] },
  ): Promise<{ data: Uint8Array; version: number; contentType: string }>;
}
export const LIMITS: Readonly<Limits>;
export function hash(data: Uint8Array | string): string;
export function json(value: unknown): Buffer;
export function fail(code: string): never;
export function guard(limits?: Limits, signal?: AbortSignal): () => void;
export function bounded<T>(
  action: () => Promise<T>,
  check: () => void,
  remainingMs?: number,
): Promise<T>;
export function pathKey(value: string, limits?: Limits): string;
export function makePackage(
  entries: Entry[],
  limits?: Limits,
  check?: () => void,
): Package;
export function validatePackage(
  bytes: Uint8Array,
  limits?: Limits,
  check?: () => void,
): Package & { entries: Entry[] };
export function exportVolume(
  volume: Volume,
  prefix: string,
  limits?: Limits,
  signal?: AbortSignal,
): Promise<Package>;
