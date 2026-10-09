// Move every bot's source out of Postgres into camelRun (docs/source-in-camelrun.md): each version recorded in
// bot_version_files becomes a pinned snapshot of the bot's draft project, and the saved code (bot_files) the matching
// version's snapshot or one of its own. Each snapshot is read back and checked (paths, sha256) before its id is
// recorded; the legacy tables are only read. A dry run by default; --apply moves; --verify checks every bot after.
// Safe to run again: what is recorded is skipped. (The node also moves a bot the first time its source is needed.)
//
//   DATABASE_URL=... CAMELRUN_API_KEY=... PUBLIC_URL=https://bots.camelai.com [CAMELRUN_URL=...] \
//     node --experimental-strip-types scripts/migrate-source.ts [--apply | --verify] [--bot <id>]
import { parseArgs } from "node:util";
import { Agents } from "@camelai/run";
import pg from "pg";
import { draftKey } from "../src/api/builder.ts";
import { Drafts } from "../src/api/drafts.ts";
import { migrate } from "../src/app/index.ts";

const { values } = parseArgs({ options: { apply: { type: "boolean", default: false }, verify: { type: "boolean", default: false }, bot: { type: "string" } } });
const env = process.env;
if (!env.DATABASE_URL || !env.CAMELRUN_API_KEY || !env.PUBLIC_URL) throw new Error("Set DATABASE_URL, CAMELRUN_API_KEY and PUBLIC_URL, as the node has them");
if (values.apply && values.verify) throw new Error("--apply or --verify, not both");

const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 4 });
await migrate(db);
const runtime = new Agents({ apiKey: env.CAMELRUN_API_KEY, url: env.CAMELRUN_URL ?? "https://run.camelai.com" }).runtime;
const publicUrl = env.PUBLIC_URL;
const drafts = new Drafts(db, runtime, bot => draftKey(publicUrl, bot));
const mode = values.verify ? "verify" : values.apply ? "apply" : "dry-run";
console.log(JSON.stringify({ type: "migrate_source", mode, tenant: (await runtime.me()).tenant, publicUrl }));

// Bots with legacy source (verify: every one that had any; otherwise: those with some not moved yet).
const { rows } = await db.query<{ bot: string }>(values.verify ? `
  select bot from app_bots b where ($1::text is null or bot = $1)
    and (exists (select 1 from bot_files f where f.bot = b.bot) or exists (select 1 from bot_version_files f where f.bot = b.bot))
  order by created_at` : `
  select bot from app_bots b where ($1::text is null or bot = $1)
    and ((b.saved_snapshot is null and exists (select 1 from bot_files f where f.bot = b.bot))
      or exists (select 1 from bot_version_files f join bot_versions v using (bot, version) where f.bot = b.bot and v.snapshot is null))
  order by created_at`, [values.bot ?? null]);
console.log(JSON.stringify({ bots: rows.length }));

let failed = 0, versions = 0;
for (const { bot } of rows) {
  try {
    if (values.verify) {
      const problems = await drafts.verify(bot);
      if (problems.length) { failed++; console.error(JSON.stringify({ bot, problems })); }
      continue;
    }
    const plan = await drafts.migrate(bot, { apply: values.apply });
    versions += plan.versions.length;
    console.log(JSON.stringify(plan));
  } catch (error) {
    failed++;
    console.error(JSON.stringify({ bot, error: (error as Error).message }));
  }
}
await db.end();
console.log(JSON.stringify({ type: "migrate_source_done", mode, bots: rows.length, versions, failed }));
if (failed) process.exitCode = 1;
