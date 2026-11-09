#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// One-off (2026-10-16): set the end-user credit bucket on every agent camel-bots made before buckets were set as agents
// are made (src/app/credits.ts). Until then an agent got its bucket only with its person's next message, so a run
// camelRun started itself (a queued run, a worker's result, an answered card) spent from `default` and was refused.
//
// Lists the tenant's agents (GET /v1/agents) and picks each one's bucket from its key (bucketOfAgent): camel-builder
// and its workers "builder", bots' agents "bot:<id>", guest agents (`cbg-…`) "guest:<id>", previews' "builder", the triage agent "triage"; anything else is
// left alone. With --apply, sets it (PATCH /v1/agents/:id/configuration { bucket }): the same bucket again changes
// nothing, so it is safe to run twice. A dry run (the default) only counts.
//
//   CAMELRUN_API_KEY=… scripts/credits-backfill-buckets.ts [--apply] [--concurrency 8]
//
// CAMELRUN_URL changes the server (default https://run.camelai.com). The key is read from the environment, never printed.
import { CamelRun, CamelRunError } from "../src/app/camelrun.ts";
import { bucketOfAgent, type ListedAgent } from "../src/app/credits.ts";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const concurrencyAt = args.indexOf("--concurrency");
const concurrency = concurrencyAt >= 0 ? Math.max(1, Math.min(32, Number(args[concurrencyAt + 1]) || 8)) : 8;
const url = process.env.CAMELRUN_URL ?? "https://run.camelai.com";
const apiKey = process.env.CAMELRUN_API_KEY;
if (!apiKey) { console.error("Set CAMELRUN_API_KEY"); process.exit(2); }

const camelRun = new CamelRun({ url, apiKey });
const tenant = await camelRun.tenant();
const response = await fetch(new URL("/v1/agents", url), { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(120_000) });
if (!response.ok) { console.error(`GET /v1/agents: camelRun answered ${response.status}`); process.exit(1); }
const agents = await response.json() as ListedAgent[];

const planned = agents.flatMap(agent => { const bucket = bucketOfAgent(agent); return bucket ? [{ id: agent.id, ...bucket }] : []; });
const byKind = new Map<string, number>();
for (const entry of planned) byKind.set(entry.kind, (byKind.get(entry.kind) ?? 0) + 1);
console.log(`tenant ${tenant}: ${agents.length} agents, ${planned.length} of camel-bots' to set (${[...byKind].map(([kind, n]) => `${kind} ${n}`).join(", ") || "none"}), ${agents.length - planned.length} left alone`);
if (!apply) {
  console.log("dry run: nothing changed. Run again with --apply to set them.");
  process.exit(0);
}

let set = 0, gone = 0;
const failed: Array<{ id: string; status: number | null; error: string }> = [];
const queue = [...planned];
const worker = async () => {
  for (let entry = queue.shift(); entry; entry = queue.shift()) {
    for (let attempt = 1; ; attempt++) {
      try {
        await camelRun.configure(entry.id, { bucket: entry.bucket }, AbortSignal.timeout(30_000));
        set++;
        break;
      } catch (error) {
        const status = (error as CamelRunError).status ?? null;
        if (status === 404) { gone++; break; }
        if ((status === 429 || status === 503 || status === null) && attempt < 5) {
          await new Promise(resolve => setTimeout(resolve, (error as CamelRunError).retryAfterMs ?? 1_000 * 2 ** attempt));
          continue;
        }
        failed.push({ id: entry.id, status, error: (error as Error).message.slice(0, 200) });
        break;
      }
    }
    if ((set + gone + failed.length) % 200 === 0) console.log(`… ${set + gone + failed.length} of ${planned.length}`);
  }
};
await Promise.all(Array.from({ length: concurrency }, worker));
console.log(`set ${set}, gone since listed ${gone}, failed ${failed.length}`);
for (const entry of failed.slice(0, 20)) console.log(`  failed ${entry.id}: ${entry.status ?? "no answer"} ${entry.error}`);
process.exit(failed.length ? 1 : 0);
