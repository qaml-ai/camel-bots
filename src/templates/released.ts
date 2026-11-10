import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { isTemplatePath, TEMPLATES } from "./assemble.ts";
import { templatesVersion, type Changelog, type ChangelogEntry } from "./changelog.ts";
import { fileHash } from "./record.ts";

export type ReleasedFiles = Record<string, string>;

export interface Released {
  versions: Record<number, ReleasedFiles>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Exact hashes of every file released at each templates version, including modules not yet offered. */
export function readReleased(dir = TEMPLATES): Released {
  const released: unknown = JSON.parse(readFileSync(posix.join(dir, "released.json"), "utf8"));
  if (!isObject(released) || !isObject(released.versions)) throw new Error("Template releases must have a versions object");
  const latest = templatesVersion(dir);
  const versions = Object.keys(released.versions).sort((a, b) => Number(a) - Number(b));
  if (versions.length !== latest || versions.some((version, i) => version !== String(i + 1))) {
    throw new Error(`Template releases must have versions 1..${latest} with none missing; got ${versions.join(", ")}`);
  }
  for (const version of versions) {
    const files = released.versions[version];
    if (!isObject(files)) throw new Error(`Template release ${version} must be a file map`);
    for (const [path, hash] of Object.entries(files)) {
      if (!isTemplatePath(path) || posix.normalize(path) !== path || path.includes("\\")) {
        throw new Error(`Template release ${version}: file must be a bot-relative lib/ path, or a module's page (ui/<id>.tsx): ${path}`);
      }
      if (typeof hash !== "string" || !/^[a-f0-9]{64}$/i.test(hash)) {
        throw new Error(`Template release ${version}: ${path} hash must be 64 hex characters`);
      }
    }
  }
  return released as unknown as Released;
}

/** Versions that contain this path, oldest first. A later release may have removed it. */
export function fileVersions(released: Released, path: string): number[] {
  return Object.keys(released.versions).map(Number).sort((a, b) => a - b)
    .filter(version => Object.hasOwn(released.versions[version], path));
}

/** All releases whose copy of this file is exactly this content. */
export function releasedMatch(released: Released, path: string, content: string): { versions: number[] } {
  const hash = fileHash(content);
  return { versions: fileVersions(released, path).filter(version => released.versions[version][path].toLowerCase() === hash) };
}

/** The newest release's file map. */
export function latestOf(released: Released): ReleasedFiles {
  return released.versions[Math.max(...Object.keys(released.versions).map(Number))];
}

/** Fixes released after a bot's templates version, in changelog order. */
export function fixesBetween(changelog: Changelog, fromVersion: number): ChangelogEntry[] {
  return changelog.entries.filter(entry => entry.version > fromVersion);
}
