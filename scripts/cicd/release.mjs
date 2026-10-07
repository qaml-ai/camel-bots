// Package trusted, committed product code and already-built Linux dependencies.
// No AWS calls, installation, generated bot source, or deployment here.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
export function releaseSourcePaths(paths) {
  return paths.filter(
    (p) =>
      !/(^|\/)__pycache__(\/|$)|\.py[co]$/.test(p) &&
      (/^(server|runner|scripts|deploy|\.github)\//.test(p) ||
        /^(package(-lock)?\.json)$/.test(p)),
  );
}
export function securityBoundary(p) {
  return (
    p.startsWith("deploy/") ||
    p.startsWith(".github/") ||
    p.startsWith("scripts/cicd/") ||
    p.startsWith("runner/") ||
    /^(package(-lock)?\.json|scripts\/(launch|preview|host)-.*\.ts|scripts\/maintenance\.ts)$/.test(
      p,
    ) ||
    /^server\/(app|index|sandbox|engine|hosting|builder-(mcp|actions|webmcp|deploy|source-mounts)|source-(config|service|workspace|s3|objects)|product-quotas)\.ts$/.test(
      p,
    ) ||
    /^server\/.*(auth|authorization|ownership|private|credential|identity|vault|capabilit|approval|binding|enrollment|byob|rpc)/.test(
      p,
    ) ||
    p.startsWith("server/file-pipeline/")
  );
}
export function compatibility(files, read) {
  // Conservative: changes anywhere in a schema-writing file require a separate
  // migration review, even when the actual SQL did not change.
  const schema = files.filter(
    (p) =>
      /^(server|runner)\//.test(p) &&
      /CREATE\s+TABLE|ALTER\s+TABLE/i.test(read(p).toString()),
  );
  const security = files.filter(securityBoundary);
  const fingerprint = (paths) =>
    digest(
      Buffer.from(
        paths
          .sort()
          .map((p) => `${p}\0${digest(read(p))}`)
          .join("\n"),
      ),
    );
  return { schema: fingerprint(schema), security: fingerprint(security) };
}
export function packageRelease(output) {
  if (process.platform !== "linux" || process.arch !== "x64")
    throw Error("Release requires Linux amd64 builder");
  if (process.version !== "v22.21.1")
    throw Error("Release requires pinned Node v22.21.1");
  const sha = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=no"))
    throw Error("Committed clean source required");
  const files = releaseSourcePaths(git("ls-files").split("\n"));
  if (files.some((p) => /(^|\/)(\.env[^/]*|\.data|credentials?)(\/|$)/.test(p)))
    throw Error("Private path in release source");
  const stage = mkdtempSync(join(tmpdir(), "camel-bots-release-"));
  try {
    for (const p of files) {
      mkdirSync(join(stage, p, ".."), { recursive: true });
      // Read committed blobs; never accidentally package untracked host data.
      writeFileSync(join(stage, p), execFileSync("git", ["show", `HEAD:${p}`]));
    }
    for (const p of ["dist", "node_modules", ".runner-build"])
      cpSync(p, join(stage, p), {
        recursive: true,
        dereference: false,
        filter: (source) => !/(^|\/)__pycache__(\/|$)|\.py[co]$/.test(source),
      });
    const manifest = {
      version: 1,
      sha,
      platform: "linux-x64",
      node: "v22.21.1",
      compatibility: compatibility(files, (p) => readFileSync(join(stage, p))),
    };
    writeFileSync(
      join(stage, "release.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    );
    mkdirSync(output, { recursive: true });
    const archive = resolve(output, "release.tar.gz");
    execFileSync("tar", [
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-czf",
      archive,
      "-C",
      stage,
      ".",
    ]);
    writeFileSync(
      join(output, "release.sha256"),
      digest(readFileSync(archive)) + "  release.tar.gz\n",
    );
    writeFileSync(
      join(output, "release.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    );
    return manifest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  packageRelease(process.argv[2] || "release-artifact");
