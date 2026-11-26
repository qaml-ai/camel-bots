#!/usr/bin/env node
/**
 * Builds the compressed templates bundle (`catalog`, `files`, `coreVersion`, `facts`) from `templates/`
 * and uploads it to the `camel-bots-blobs` R2 bucket at `platform/templates-bundle.json.gz` so the pure
 * Cloudflare Workers runtime can execute `use_template`, `create_bot` with templates, and `update_templates`
 * with zero local disk access and zero Worker bundle bloat.
 *
 * Usage:
 *   node scripts/upload-templates-bundle.ts [--out <path>] [--no-upload]
 */
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import {
  moduleFacts,
  readCatalog,
  templateFiles,
  templatesCoreVersion,
  type BundledTemplates,
  type ModuleFacts,
} from "../src/templates/assemble.ts";

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? args[outIdx + 1]! : "/tmp/templates-bundle.json.gz";
const noUpload = args.includes("--no-upload");
const bucket = process.env.TEMPLATES_R2_BUCKET?.trim() || "camel-bots-blobs";
const r2Key = process.env.TEMPLATES_R2_KEY?.trim() || "platform/templates-bundle.json.gz";

const catalog = readCatalog();
const coreVersion = templatesCoreVersion();
const files: Record<string, Record<string, string>> = {
  core: templateFiles("core"),
};
const facts: Record<string, ModuleFacts> = {};

for (const entry of catalog) {
  if (entry.kind !== "module") continue;
  files[entry.id] = templateFiles(entry.id);
  const f = await moduleFacts(entry.id);
  if (f) facts[entry.id] = f;
}

const bundle: BundledTemplates = { catalog, files, coreVersion, facts };
const raw = JSON.stringify(bundle);
const gz = gzipSync(raw, { level: 9 });
writeFileSync(outPath, gz);

console.log(
  JSON.stringify({
    type: "templates_bundle_built",
    catalogCount: catalog.length,
    moduleCount: Object.keys(files).length,
    factsCount: Object.keys(facts).length,
    coreVersion,
    rawKB: Math.round(raw.length / 1024),
    gzKB: Math.round(gz.length / 1024),
    outPath,
  }),
);

if (!noUpload) {
  execFileSync(
    "npx",
    ["wrangler", "r2", "object", "put", `${bucket}/${r2Key}`, "--file", outPath, "--content-type", "application/gzip", "--remote"],
    { cwd: new URL("../cloudflare-worker", import.meta.url), stdio: "inherit" },
  );
  console.log(JSON.stringify({ type: "templates_bundle_uploaded", bucket, r2Key, bytes: gz.byteLength }));
}
