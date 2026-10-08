// Move every bot's draft onto camelRun (src/api/drafts.ts) at once, rather than when camel-builder first opens it: make
// each bot's draft volume, seeded from its saved code (bot_files), and mount it in its per-bot builder agent (from before
// one agent per user) when it has one; camel-builder mounts a bot's draft when it opens the bot.
// Safe to run again: a bot with a volume keeps it, and a mounted agent is left as it is.
//
//   DATABASE_URL=... CAMELRUN_API_KEY=... [CAMELRUN_URL=...] node --experimental-strip-types scripts/migrate-drafts.ts [--dry-run]
import { parseArgs } from "node:util";
import { Agents } from "@camelai/run";
import pg from "pg";
import { legacyAgentKey } from "../src/api/builder.ts";
import { Drafts, mountDraft } from "../src/api/drafts.ts";
import { migrate } from "../src/app/index.ts";

const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });
const env = process.env;
if (!env.DATABASE_URL || !env.CAMELRUN_API_KEY) throw new Error("Set DATABASE_URL and CAMELRUN_API_KEY, as the node has them");

const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 4 });
await migrate(db);
const runtime = new Agents({ apiKey: env.CAMELRUN_API_KEY, url: env.CAMELRUN_URL ?? "https://run.camelai.com" }).runtime;
const drafts = new Drafts(db, runtime);
const { rows } = await db.query<{ bot: string; draft_volume: string | null; files: number }>(
  "select b.bot, b.draft_volume, (select count(*)::int from bot_files f where f.bot = b.bot) as files from app_bots b order by b.created_at");
console.log(JSON.stringify({ type: "migrate_drafts", bots: rows.length, withVolume: rows.filter(row => row.draft_volume).length, dryRun: values["dry-run"] }));

let failed = 0;
for (const row of rows) {
  if (values["dry-run"]) {
    console.log(JSON.stringify({ bot: row.bot, files: row.files, volume: row.draft_volume ?? "to make" }));
    continue;
  }
  try {
    const volume = await drafts.volume(row.bot);
    const agent = await runtime.agentCredentials(legacyAgentKey(row.bot)).catch((error: { status?: number }) => { if (error.status === 404) return null; throw error; });
    const mounted = agent ? await mountDraft(runtime, agent.id, volume) : false;
    console.log(JSON.stringify({ bot: row.bot, files: row.files, volume: volume.id, made: !row.draft_volume, agent: agent?.id ?? null, mounted }));
  } catch (error) {
    failed++;
    console.error(JSON.stringify({ bot: row.bot, error: (error as Error).message }));
  }
}
await db.end();
if (failed) {
  console.error(`${failed} bot(s) failed; run again to retry them`);
  process.exitCode = 1;
}
