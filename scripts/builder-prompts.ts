#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// What people ask camel-builder for, in their own words: every person's first message to their builder, from camelRun's
// history. For reading them by hand and analyzing them (scripts/builder-prompt-analysis.ts), not for a server job.
//
//   CAMELRUN_API_KEY=… scripts/builder-prompts.ts --out prompts.jsonl [--since 30d] [--limit 100] [--delay-ms 400] \
//     [--concurrency 1]
//   CAMELRUN_API_KEY=… scripts/builder-prompts.ts --from-file prompts.jsonl --stats
//
// Lists the tenant's agents (GET /v1/agents), keeps camel-builder's (`camel-builder-…`), and reads each one's opening:
// `GET /v1/agents/:id/history?after=0&limit=<turns>` (camelRun #594), the first message the person sent, skipping the
// notices camelRun posts into the conversation (`<sdk-changed>`, `<preview-news>`). Writes one JSON line per person:
//
//   { "agent": "camel-builder-…", "at": "2026-11-01T…", "turns": 4, "prompt": "make me a bot that…" }
//
// No owner id, no name, no reply: what they asked for is all that is needed to judge the templates. The file is 0600
// and is the operator's to delete; camelRun keeps none of this for us (the agent's own history is the person's) and the
// prompts are not uploaded anywhere by this script.
//
// CAMELRUN_URL changes the server (default https://run.camelai.com); the key is read from the environment, never
// printed. A prompt is never printed either: the summary is counts, and the analysis script is what shows them.
//
// It is deliberately slow: one read at a time, 400 ms apart, because each is a history page camelRun serves from its
// database (1,740 of them took production's agent-history reads into the red at four at once). --concurrency raises it
// to at most 8; do that only with the database's load in view.
//
// The opening prompt may have come from a Discord DM to camelBot (`builder_daily.source = 'dm'`): those are a person's
// words in Discord, so the export and anything made from it stay operator-only (docs/operations/builder-prompts.md).
import { appendFileSync, existsSync, openSync, closeSync, chmodSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CamelRun } from "../src/app/camelrun.ts";
import type { ListedAgent } from "../src/app/credits.ts";
import { messageText, openingMessage } from "../src/ops/prompt-categories.ts";

/** A person's camel-builder agent: its key is `camel-builder-` and hex (not `camel-builder-pw_…`, a password's). */
const BUILDER = /^camel-builder-[0-9a-f]{8,}$/;
/** Messages asked for when opening an agent: a first page of whole turns is a handful, and 20 is plenty. */
const TURN_MESSAGES = 20;

const args = process.argv.slice(2);
const flag = (name: string) => { const at = args.indexOf(`--${name}`); return at < 0 ? undefined : args[at + 1] && !args[at + 1]!.startsWith("--") ? args[at + 1] : ""; };

const url = process.env.CAMELRUN_URL ?? "https://run.camelai.com";
const apiKey = process.env.CAMELRUN_API_KEY;

/** One person's opening message to camel-builder: what they asked for, and when they first said it. */
export interface OpeningPrompt { agent: string; at: string | null; turns: number; prompt: string }

/** The opening message as the job reads it, so the export and the graph never disagree on what a person's opening is. */
export function openingPrompt(entries: Array<{ index: number; message: any }>) {
  const opening = openingMessage(entries);
  return opening ? { prompt: opening.prompt, at: opening.at, agentTurnsBefore: opening.assistantBefore } : null;
}

export { messageText };

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** `--stats`: what an exported file holds, by day and length, without printing a prompt. */
function stats(path: string) {
  const rows = readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as OpeningPrompt);
  const byDay = new Map<string, number>();
  let chars = 0, atStart = 0;
  for (const row of rows) {
    const day = row.at?.slice(0, 10) ?? "(no time)";
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
    chars += row.prompt.length;
    if (row.turns === 0) atStart++;
  }
  console.log(`${rows.length} prompts: ${chars} characters, ${Math.round(chars / Math.max(rows.length, 1))} each on average`);
  console.log(`${atStart} of them are a conversation's very start; the rest began later (a resumed chat, or history the page did not reach)`);
  for (const [day, n] of [...byDay].sort()) console.log(`  ${day}: ${n}`);
}

async function main() {
  const out = flag("out");
  const from = flag("from-file");
  if (from) {
    if (!existsSync(from)) { console.error(`no such file: ${from}`); process.exit(2); }
    return stats(from);
  }
  if (!out) { console.error("usage: scripts/builder-prompts.ts --out prompts.jsonl [--since 30d] [--limit N] [--delay-ms 400] [--concurrency 1]"); process.exit(2); }
  if (!apiKey) { console.error("Set CAMELRUN_API_KEY (the tenant's key: it reads every builder's history)"); process.exit(2); }

  const delay = Math.max(0, Number(flag("delay-ms") ?? 400) || 0);
  const concurrency = Math.max(1, Math.min(8, Number(flag("concurrency") ?? 1) || 1));
  const limit = Number(flag("limit") ?? 0) || Infinity;
  const sinceAt = flag("since");
  const sinceMs = sinceAt ? Date.now() - parseWindow(sinceAt) : undefined;

  const camelRun = new CamelRun({ url, apiKey });
  const listed = await fetch(new URL("/v1/agents", url), { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(120_000) });
  if (!listed.ok) { console.error(`GET /v1/agents: camelRun answered ${listed.status}`); process.exit(1); }
  const agents = (await listed.json() as ListedAgent[]).filter(agent => !agent.parentAgentId && agent.key && BUILDER.test(agent.key));

  // Resuming: an agent already in the file is not read again.
  const seen = new Set<string>();
  if (existsSync(out)) for (const line of readFileSync(out, "utf8").split("\n")) if (line.trim()) { try { seen.add((JSON.parse(line) as OpeningPrompt).agent); } catch { /* a torn last line */ } }
  else { closeSync(openSync(out, "a", 0o600)); chmodSync(out, 0o600); }

  let read = 0, skipped = 0, failed = 0;
  // One read at a time by default, `delay` apart: each is a history page camelRun serves from its database.
  const queue = [...agents];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (read >= limit) return;
      if (seen.has(next.id)) { skipped++; continue; }
      let page;
      try {
        // Forward from the start: `after: 0` is the first pages of the conversation, oldest first (camelRun #594).
        page = await camelRun.history(next.id, TURN_MESSAGES, AbortSignal.timeout(30_000), undefined, 0);
      } catch (error) {
        const status = (error as { status?: number }).status;
        // A rate limit or an overloaded node: wait as it asks, then try this one again once.
        if (status === 429 || status === 503) {
          await sleep((error as { retryAfterMs?: number }).retryAfterMs ?? 5_000);
          page = await camelRun.history(next.id, TURN_MESSAGES, AbortSignal.timeout(30_000), undefined, 0).catch(() => null);
          if (!page) { failed++; continue; }
        } else { failed++; continue; }
      }
      if (!page) { skipped++; continue; }
      const opening = openingPrompt(page.entries ?? []);
      if (!opening) { skipped++; continue; }
      if (sinceMs !== undefined && opening.at && Date.parse(opening.at) < sinceMs) { skipped++; continue; }
      appendFileSync(out, `${JSON.stringify({ agent: next.id, at: opening.at, turns: opening.agentTurnsBefore, prompt: opening.prompt })}\n`);
      read++;
      if (delay) await sleep(delay);
    }
  }));
  console.log(`${read} written to ${out}; ${skipped} skipped (already in the file, no page, or no opening message), ${failed} failed to read; ${agents.length} builders listed`);
  console.log(`Next: CAMELRUN_API_KEY=… scripts/builder-prompt-analysis.ts --in ${out} --out analysis.json`);
}

/** `30d`, `12h`, `90m`: a window in ms (exported for its test). */
export function parseWindow(text: string): number {
  const match = /^(\d+)\s*(m|h|d)$/.exec(text.trim());
  if (!match) { console.error(`--since takes 30d, 12h or 90m: not ${JSON.stringify(text)}`); process.exit(2); }
  return Number(match[1]) * (match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 86_400_000);
}

// Imported (its tests do), nothing runs: only the command line reads camelRun.
const runsDirectly = (() => { try { return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (runsDirectly) await main();
