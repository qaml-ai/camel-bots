import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { botPath, readCatalog, templateFiles, TEMPLATES, type CatalogEntry } from "../src/templates/assemble.ts";
import { templatesVersion } from "../src/templates/changelog.ts";
import { fileHash } from "../src/templates/record.ts";
import type { Released, ReleasedFiles } from "../src/templates/released.ts";
import { currentUi, uiProblems, type ReleasedUi } from "../src/templates/released-ui.ts";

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
    const found = /^templates\/lib\/([^/]+)\/(.+)$/.exec(path);
    // templateFiles' own rule for where a bot has the file (a module's page.tsx is the bot's ui/<id>.tsx).
    const to = found && ids.has(found[1]) ? botPath(found[1], found[2]) : null;
    if (to) files[to] = fileHash(show(path));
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

const ADD_ONLY = (problems: string[]) =>
  `Released page handlers are add-only (templates/README.md):\n${problems.join("\n")}\nKeep them: --force replaces released.json's history, never this check`;

/** What recording these page handlers as the released ones would break (src/templates/released-ui.ts). */
export function releasedUiProblems(current: ReleasedUi, dir = TEMPLATES): string[] {
  const path = posix.join(dir, "released-ui.json");
  return uiProblems(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}, current);
}

/**
 * Record the modules' page handlers as the released ones. A release may add a permission to a handler's `needs`.
 * Losing a released handler, changing its shape or taking a permission away from its `needs` is always refused:
 * edited pages of old bots still call them. --force (released.json's history) never skips this; a separate, named
 * flag would be needed, and there is none.
 */
export function writeReleasedUi(current: ReleasedUi, options: { dir?: string } = {}): string {
  const problems = releasedUiProblems(current, options.dir);
  if (problems.length) throw new Error(ADD_ONLY(problems));
  const path = posix.join(options.dir ?? TEMPLATES, "released-ui.json");
  writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`);
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const updates: Released["versions"] = {};
    let force = false, current = false;
    const args = process.argv.slice(2);
    const usage = "Usage: npm run templates:released -- [--from-git <version>=<commit>] [--current] [--force]";
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--force") force = true;
      else if (args[i] === "--current") { updates[templatesVersion()] = currentRelease(); current = true; }
      else if (args[i] === "--from-git") {
        const match = /^([1-9]\d*)=(.+)$/.exec(args[++i] ?? "");
        if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error(usage);
        updates[Number(match[1])] = gitRelease(match[2]);
      } else throw new Error(usage);
    }
    if (!Object.keys(updates).length) throw new Error(usage);
    // --current records the modules' page handlers too. They are checked before anything is written, --force or not,
    // so a refusal leaves both files as they were.
    const ui = current ? await currentUi() : null;
    if (ui) {
      const problems = releasedUiProblems(ui);
      if (problems.length) throw new Error(ADD_ONLY(problems));
    }
    console.log(writeReleases(updates, { force }));
    if (ui) console.log(writeReleasedUi(ui));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
