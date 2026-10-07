import type { Buffer } from "node:buffer";
export function digest(bytes: Uint8Array): string;
export function releaseSourcePaths(paths: string[]): string[];
export function securityBoundary(path: string): boolean;
export function compatibility(
  files: string[],
  read: (path: string) => Buffer,
): { schema: string; security: string };
export function packageRelease(output: string): {
  version: number;
  sha: string;
  platform: string;
  node: string;
  compatibility: { schema: string; security: string };
};
