// Delete the builder agents from before one camel-builder per user (src/api/legacy-builders.ts): each bot's per-bot
// agent (`builder-<bot>`), with its old conversation and its own /workspace, then their definition once no agent is made
// from it. Bots' draft volumes, saved code, versions, data and apps stay, and so do the per-user camel-builder agents.
// Prints every builder definition it finds, then each item as it goes (deleted, would delete, kept or failed), as JSON
// lines, and a summary counting only what went. Exits 1 when anything failed. Safe to run again.
//
//   --orphans           also per-bot agents whose bot is not in this database (deleted bots', other environments');
//                       only from production
//   --other-host <host> also that other environment's builder agents and definitions (a dev tunnel's host, as a dry
//                       run lists them under "hosts"), only once its developer confirms it is gone; repeatable; never
//                       this environment's or production's; refused while any of its agents is running or connected
//   --force             clear --other-host hosts even then
//
//   DATABASE_URL=... CAMELRUN_API_KEY=... PUBLIC_URL=... [PUBLIC_ALIASES=...] [CAMELRUN_URL=...] \
//     node --experimental-strip-types scripts/drop-bot-builders.ts [--dry-run] [--orphans] [--other-host <host>]... [--force]
import { parseArgs } from "node:util";
import { Agents } from "@camelai/run";
import pg from "pg";
import { dropLegacyAgents } from "../src/api/legacy-builders.ts";

const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false }, orphans: { type: "boolean", default: false }, force: { type: "boolean", default: false },
    "other-host": { type: "string", multiple: true, default: [] },
  },
});
const env = process.env;
if (!env.DATABASE_URL || !env.CAMELRUN_API_KEY || !env.PUBLIC_URL) throw new Error("Set DATABASE_URL, CAMELRUN_API_KEY and PUBLIC_URL, as the node has them");

const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 2 });
const camelRun = { url: env.CAMELRUN_URL ?? "https://run.camelai.com", apiKey: env.CAMELRUN_API_KEY };
const runtime = new Agents(camelRun).runtime;
const publicAliases = (env.PUBLIC_ALIASES ?? "").split(",").map(alias => alias.trim()).filter(Boolean);
try {
  const report = await dropLegacyAgents(
    { db, runtime, camelRun, publicUrl: env.PUBLIC_URL, publicAliases },
    {
      dryRun: values["dry-run"], orphans: values.orphans, otherHosts: values["other-host"], force: values.force,
      onItem: item => ("status" in item && item.status === "failed" ? console.error : console.log)(JSON.stringify(item)),
    },
  );
  const went = (items: Array<{ status: string }>) => items.filter(item => item.status === (report.dryRun ? "would delete" : "deleted")).length;
  console.log(JSON.stringify({
    type: "drop_bot_builders", dryRun: report.dryRun, agents: went(report.agents), orphans: went(report.orphans), others: went(report.others),
    definitions: went(report.definitions), kept: report.definitions.filter(definition => definition.status === "kept").length,
    failed: report.failed.length, hosts: report.hosts,
  }));
  if (report.failed.length) {
    console.error(`${report.failed.length} deletion(s) failed; run again to retry them`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(JSON.stringify({ type: "drop_bot_builders_failed", error: (error as Error).message }));
  process.exitCode = 1;
} finally {
  await db.end();
}
