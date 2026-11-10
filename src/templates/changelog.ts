import { existsSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import { isTemplatePath, templateSource, TEMPLATES } from "./assemble.ts";

export interface ChangelogEntry {
  version: number;
  kind: "safety" | "normal";
  files: string[];
  data: boolean;
  summary: string;
}

export interface Changelog {
  baseline: number;
  entries: ChangelogEntry[];
}

/** Read and check templates/changelog.json. Version 1 is the templates released in #570 (3cbee36b). */
export function readChangelog(dir = TEMPLATES): Changelog {
  const changelog = JSON.parse(readFileSync(posix.join(dir, "changelog.json"), "utf8")) as Changelog;
  if (changelog?.baseline !== 1) throw new Error("Template changelog baseline must be 1");
  if (!Array.isArray(changelog.entries)) throw new Error("Template changelog entries must be an array");
  let version = changelog.baseline;
  for (const entry of changelog.entries) {
    if (entry?.version !== version + 1) throw new Error(`Template changelog expected version ${version + 1}, got ${entry?.version}`);
    version = entry.version;
    const problem = (message: string) => new Error(`Template changelog version ${version}: ${message}`);
    if (entry.kind !== "safety" && entry.kind !== "normal") throw problem('kind must be "safety" or "normal"');
    if (typeof entry.data !== "boolean") throw problem("data must be a boolean");
    if (typeof entry.summary !== "string" || !entry.summary.trim() || !/^[^.!?\r\n]+[.!?]?$/.test(entry.summary.trim())) {
      throw problem("summary must be one non-empty sentence");
    }
    if (!Array.isArray(entry.files) || !entry.files.length) throw problem("files must be a non-empty array");
    // An older entry may name a template file removed since (a release deletes it from bots by leaving it out of
    // released.json); the newest entry must name files that exist, so a typo is still caught.
    const newest = entry === changelog.entries.at(-1);
    for (const path of entry.files) {
      // Paths are a bot's, as in released.json: a module's page is ui/<id>.tsx there and lib/<id>/page.tsx here.
      if (typeof path !== "string" || !isTemplatePath(path) || posix.normalize(path) !== path || path.includes("\\")) {
        throw problem(`file must be a bot-relative lib/ path, or a module's page (ui/<id>.tsx): ${JSON.stringify(path)}`);
      }
      if (!newest) continue;
      const file = posix.join(dir, templateSource(path));
      if (!existsSync(file) || !statSync(file).isFile()) throw problem(`file does not exist: ${path}`);
    }
  }
  return changelog;
}

/** The latest fix version. CORE_VERSION instead tracks compatibility between core and modules. */
export function templatesVersion(dir = TEMPLATES): number {
  const changelog = readChangelog(dir);
  return changelog.entries.at(-1)?.version ?? changelog.baseline;
}
