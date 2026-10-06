import { lstatSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
export const storageBytes = 8 * 1024 * 1024;
// Trusted host admission check. Do not follow tenant-created symlinks or accept
// special files. These are admission checks, not pre-write aggregate quotas.
export function checkStorage(directory: string) {
  let bytes = 0,
    entries = 0;
  const visit = (path: string) => {
    if (++entries > 1024) throw Error("Tenant storage file quota reached");
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
    } else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > storageBytes)
        throw Error(
          "Tenant storage quota reached; preserve data and reconcile",
        );
    } else throw Error("Invalid tenant storage file");
  };
  visit(directory);
  return bytes;
}

export const storageInodes = 1024;
export function assertBoundedFilesystem(stats: {
  bsize: bigint;
  blocks: bigint;
  files: bigint;
}) {
  if (
    stats.bsize <= 0n ||
    stats.blocks <= 0n ||
    stats.files <= 0n ||
    stats.bsize * stats.blocks > BigInt(storageBytes) ||
    stats.files > BigInt(storageInodes)
  ) {
    throw Error(
      "Pre-write storage isolation required: a bounded filesystem <=8 MiB and <=1024 inodes; post-write checks and per-file limits are insufficient",
    );
  }
}
// Read the actual kernel capacity of the filesystem backing this directory.
// A kernel-bounded volume enforces aggregate allocated bytes/inodes before write,
// even if workerd is compromised. No env approval flag can bypass this gate.
// Project quotas on a larger filesystem are intentionally unsupported until a
// trustworthy kernel quota verifier exists. Provisioning remains an operator task.
export function requireBoundedFilesystem(directory: string) {
  assertBoundedFilesystem(statfsSync(directory, { bigint: true }));
}
