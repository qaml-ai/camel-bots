// Delete the builder agents from before one camel-builder per user (src/api/legacy-builders.ts): each bot's per-bot
// agent (`builder-<bot>`), with its old conversation and its own /workspace, then their definition once no agent is made
// from it. Bots' draft volumes, saved code, versions, data and apps stay, and so do the per-user camel-builder agents.
// Prints what goes (with --dry-run, what would), as JSON lines. Safe to run again: what is gone stays gone.
//
//   --orphans           also per-bot agents whose bot is not in this database (deleted bots', other environments')
//   --other-host <host> also that other environment's camel-builder agents and definitions (a dev tunnel's host, as a
//                       dry run lists them under "hosts"); repeatable; never this environment's or production's
//
//   DATABASE_URL=... CAMELRUN_API_KEY=... PUBLIC_URL=... [PUBLIC_ALIASES=...] [CAMELRUN_URL=...] \
//     node --experimental-strip-types scripts/drop-bot-builders.ts [--dry-run] [--orphans] [--other-host <host>]...
import { parseArgs } from "node:util";
import { Agents } from "@camelai/run";
import pg from "pg";
import { dropLegacyAgents } from "../src/api/legacy-builders.ts";

const { values } = parseArgs({
  options: { "dry-run": { type: "boolean", default: false }, orphans: { type: "boolean", default: false }, "other-host": { type: "string", multiple: true, default: [] } },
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
    { dryRun: values["dry-run"], orphans: values.orphans, otherHosts: values["other-host"] },
  );
  console.log(JSON.stringify({
    type: "drop_bot_builders", dryRun: report.dryRun, agents: report.agents.length, orphans: report.orphans.length, others: report.others.length,
    definitions: report.definitions.length, kept: report.kept.length, failed: report.failed.length, hosts: report.hosts,
  }));
  for (const agent of report.agents) console.log(JSON.stringify({ agent: agent.id, key: agent.key, bot: agent.bot }));
  for (const agent of report.orphans) console.log(JSON.stringify({ orphan: agent.id, key: agent.key, host: agent.host }));
  for (const agent of report.others) console.log(JSON.stringify({ other: agent.id, key: agent.key, host: agent.host }));
  for (const definition of report.definitions) console.log(JSON.stringify({ definition: definition.id, name: definition.name, host: definition.host }));
  for (const definition of report.kept) console.log(JSON.stringify({ kept: definition.id, name: definition.name, host: definition.host, agents: definition.agents }));
  for (const failure of report.failed) console.error(JSON.stringify({ failed: failure.id, error: failure.error }));
  if (report.failed.length) {
    console.error(`${report.failed.length} deletion(s) failed; run again to retry them`);
    process.exitCode = 1;
  }
} finally {
  await db.end();
}
