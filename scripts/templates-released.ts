import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { BOT_FILE, readCatalog, templateFiles, TEMPLATES, type CatalogEntry } from "../src/templates/assemble.ts";
import { templatesVersion } from "../src/templates/changelog.ts";
import { fileHash } from "../src/templates/record.ts";
import type { Released, ReleasedFiles } from "../src/templates/released.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const sorted = (files: ReleasedFiles): ReleasedFiles =>
  Object.fromEntries(Object.keys(files).sort().map(path => [path, files[path]]));

/** Hash core and every catalog module, whether offered or not, using the bot's paths and exact content. */
export function currentRelease(dir = TEMPLATES): ReleasedFiles {
  const files: ReleasedFiles = {};
  const ids = ["core", ...readCatalog(dir).filter(entry => entry.kind === "module").map(entry => entry.id)];
  for (const id of ids) {
    for (const [path, content] of Object.entries(templateFiles(id, dir))) files[path] = fileHash(content);
  }
  return sorted(files);
}

/** The same roots, recursive walk and file filter as templateFiles, read from git instead of the working tree. */
function gitRelease(commit: string): ReleasedFiles {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
  const revision = git("rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`).trim();
  const paths = git("ls-tree", "-r", "--name-only", "-z", revision, "--", "templates/catalog", "templates/lib")
    .split("\0").filter(Boolean).sort();
  const show = (path: string) => git("show", `${revision}:${path}`);
  const catalog = paths.filter(path => /^templates\/catalog\/[^/]+\.json$/.test(path))
    .map(path => JSON.parse(show(path)) as CatalogEntry);
  const ids = new Set(["core", ...catalog.filter(entry => entry.kind === "module").map(entry => entry.id)]);
  const files: ReleasedFiles = {};
  for (const path of paths) {
    const botPath = path.slice("templates/".length);
    if (path.startsWith("templates/lib/") && ids.has(botPath.split("/")[1]) && BOT_FILE.test(posix.basename(path))) {
      files[botPath] = fileHash(show(path));
    }
  }
  return sorted(files);
}

/** Add releases in one write. Existing maps may be repeated, but changing history requires --force. */
export function writeReleases(updates: Released["versions"], options: { dir?: string; force?: boolean } = {}): string {
  const path = posix.join(options.dir ?? TEMPLATES, "released.json");
  // Bootstrapping from git can add one version at a time, before the table is complete.
  const released: Released = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { versions: {} };
  for (const [version, files] of Object.entries(updates)) {
    const previous = released.versions[Number(version)];
    if (previous && !isDeepStrictEqual(previous, files) && !options.force) {
      throw new Error(`Template version ${version} is already released; add a new changelog version, or use --force to replace history`);
    }
    released.versions[Number(version)] = sorted(files);
  }
  const versions = Object.fromEntries(Object.keys(released.versions).map(Number).sort((a, b) => a - b)
    .map(version => [version, sorted(released.versions[version])]));
  writeFileSync(path, `${JSON.stringify({ versions }, null, 2)}\n`);
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const updates: Released["versions"] = {};
    let force = false;
    const args = process.argv.slice(2);
    const usage = "Usage: npm run templates:released -- [--from-git <version>=<commit>] [--current] [--force]";
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--force") force = true;
      else if (args[i] === "--current") updates[templatesVersion()] = currentRelease();
      else if (args[i] === "--from-git") {
        const match = /^([1-9]\d*)=(.+)$/.exec(args[++i] ?? "");
        if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error(usage);
        updates[Number(match[1])] = gitRelease(match[2]);
      } else throw new Error(usage);
    }
    if (!Object.keys(updates).length) throw new Error(usage);
    console.log(writeReleases(updates, { force }));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
