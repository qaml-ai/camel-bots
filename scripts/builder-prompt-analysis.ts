#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// Whether the starting templates we offer are any good: reads what people actually asked camel-builder for
// (scripts/builder-prompts.ts's export) and asks the decision model three things about each prompt:
//
//   category     which node of the ops category graph it is (src/ops/prompt-categories.ts's taxonomy), or `other`
//   covered      is it what one of our starting ideas already offers ("Voice chat bot", "Dice roller", "Trivia night" …,
//                read from the web app's start screens)?
//   specificity  how much detail the person gave
//
//   CAMELRUN_API_KEY=… scripts/builder-prompt-analysis.ts --in prompts.jsonl [--out analysis.jsonl] [--limit 2000]
//     [--batch 100] [--delay-ms 100] [--ideas web/src/lib/start-screens.ts] [--show 20]
//
// Writes each prompt's answers to `--out` (JSON lines) and prints counts: by category, how many are already covered by a
// starting idea, and the prompts least covered (the candidates for a new template). Jev is zero data retention and
// nothing here keeps the prompts but your file.
//
// CAMELRUN_URL changes the server (default https://run.camelai.com); the key is read from the environment, never printed.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { questions as categoryQuestions, seedCategories } from "../src/ops/prompt-categories.ts";
import type { OpeningPrompt } from "./builder-prompts.ts";

/** One prompt's answers: the node, how covered by a starting idea, how detailed, and the prompt itself. */
export interface AnalysedPrompt {
  agent: string; at: string | null; chars: number; slug: string;
  confidence: number | null; covered: number | null; specificity: number | null; prompt: string;
}

/** The starting ideas we offer, as the web app's start screens list them: the prompts each chip fills in. */
export function startingIdeas(path: string): string[] {
  if (!existsSync(path)) return [];
  const found = [...readFileSync(path, "utf8").matchAll(/\{ emoji: "[^"]*", label: "([^"]+)", prompt: "([^"]*)"/g)];
  return found.map(match => match[2]!);
}

/** The questions one prompt asks; the start screens' own prompts are what the coverage question judges against. */
export function asked(taxonomy: Array<{ slug: string; label: string; description: string }>, ideas: string[]) {
  const base = categoryQuestions(taxonomy);
  const listed = ideas.length ? ` Our starting ideas, each with the prompt it fills in: ${ideas.map(idea => `"${idea}"`).join(" | ")}.` : "";
  return {
    category: base.category,
    covered: {
      type: "noul" as const,
      instructions: `A person asked for a Discord bot. One of our starting ideas already offers what they asked for.${listed}`,
      criteria: {
        true: "A starting idea's prompt would give them this bot, or the same kind of bot with the same main feature.",
        false: "No starting idea covers it: a different kind of bot, or a mix of features none of them has.",
      },
    },
    specificity: {
      type: "score" as const,
      instructions: "How much the person said about what they want.",
      criteria: ["A few words", "One sentence", "A sentence with details", "Several sentences or a list"],
    },
  };
}

/** A decision's answers as one row: a node the graph has (never one the model invented), and nulls for no answer. */
export function row(prompt: OpeningPrompt, answers: any, slugs: Set<string>): AnalysedPrompt {
  const choice = answers?.category;
  const slug = typeof choice?.choice === "string" && slugs.has(choice.choice) ? choice.choice : "other";
  const covered = Number(answers?.covered?.noul);
  const specificity = Number(answers?.specificity?.score);
  const confidence = Number(choice?.confidence ?? choice?.probabilities?.[slug]);
  return {
    agent: prompt.agent, at: prompt.at, chars: prompt.prompt.length, slug,
    confidence: Number.isFinite(confidence) ? confidence : null,
    covered: Number.isFinite(covered) ? covered : null,
    specificity: Number.isFinite(specificity) ? specificity : null,
    prompt: prompt.prompt,
  };
}

const args = process.argv.slice(2);
const flag = (name: string) => { const at = args.indexOf(`--${name}`); return at < 0 ? undefined : args[at + 1] && !args[at + 1]!.startsWith("--") ? args[at + 1] : ""; };

async function main() {
  const input = flag("in");
  if (!input) { console.error("usage: scripts/builder-prompt-analysis.ts --in prompts.jsonl [--out analysis.jsonl] [--limit N] [--show 20]"); process.exit(2); }
  if (!existsSync(input)) { console.error(`no such file: ${input}`); process.exit(2); }
  const apiKey = process.env.CAMELRUN_API_KEY;
  if (!apiKey) { console.error("Set CAMELRUN_API_KEY"); process.exit(2); }
  const url = process.env.CAMELRUN_URL ?? "https://run.camelai.com";
  const out = flag("out") ?? "analysis.jsonl";
  const ideas = startingIdeas(flag("ideas") ?? "web/src/lib/start-screens.ts");
  const batchSize = Math.max(1, Math.min(100, Number(flag("batch") ?? 100)));
  const limit = Number(flag("limit") ?? 0) || Infinity;
  const delay = Math.max(0, Number(flag("delay-ms") ?? 100) || 0);
  const show = Math.max(0, Number(flag("show") ?? 20) || 0);
  if (!ideas.length) console.error("no starting ideas read: the coverage question only sees the taxonomy");

  // The graph's options, from the migration that seeds them: the same list the job chooses from, without a database.
  const nodes = seedCategories(readFileSync("migrations/202611011928_prompt_categories.sql", "utf8"));
  const slugs = new Set(nodes.map(node => node.slug));
  const prompts = readFileSync(input, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as OpeningPrompt).slice(0, limit);
  console.log(`${prompts.length} prompts from ${input}; ${ideas.length} starting ideas`);

  /** One batch's answers: an item that failed is left out (this is a one-off read, not a job that retries). */
  async function ask(items: Array<{ state: string; questions: ReturnType<typeof asked> }>) {
    const response = await fetch(new URL("/v1/decisions", url), {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ items, model: "typesafe/jev-1.14", dataCollection: "deny", actor: "ops:builder-prompts" }),
      signal: AbortSignal.timeout(120_000),
    });
    const answer = await response.json().catch(() => null) as any;
    if (!response.ok) { console.error(`camelRun answered ${response.status}: ${answer?.code ?? ""} ${answer?.message ?? ""}`); process.exit(1); }
    return { results: (Array.isArray(answer?.results) ? answer.results : []) as any[], costUsd: Number(answer?.costUsd ?? 0) };
  }

  const rows: AnalysedPrompt[] = [];
  let costUsd = 0;
  for (let start = 0; start < prompts.length; start += batchSize) {
    const batch = prompts.slice(start, start + batchSize);
    const questions = asked(nodes, ideas);
    const { results, costUsd: cost } = await ask(batch.map(prompt => ({ state: prompt.prompt, questions })));
    costUsd += cost;
    batch.forEach((prompt, index) => { if (results[index] && !results[index].error) rows.push(row(prompt, results[index].answers, slugs)); });
    process.stdout.write(`\r${rows.length}/${prompts.length} prompts answered, $${costUsd.toFixed(4)}`);
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  }
  process.stdout.write("\n");

  writeFileSync(out, `${rows.map(item => JSON.stringify(item)).join("\n")}\n`, { mode: 0o600 });

  const bySlug = new Map<string, { n: number; covered: number; detail: number }>();
  let covered = 0, detail = 0;
  for (const item of rows) {
    const entry = bySlug.get(item.slug) ?? { n: 0, covered: 0, detail: 0 };
    const isCovered = item.covered !== null && item.covered >= 0.5 ? 1 : 0;
    entry.n++;
    entry.covered += isCovered;
    entry.detail += item.specificity ?? 0;
    bySlug.set(item.slug, entry);
    covered += isCovered;
    detail += item.specificity ?? 0;
  }
  console.log(`\n${rows.length} prompts, $${costUsd.toFixed(4)}`);
  console.log(`${covered} (${Math.round((covered / Math.max(rows.length, 1)) * 100)}%) are what a starting idea already offers; ${(detail / Math.max(rows.length, 1)).toFixed(2)} of 3 on detail, on average`);
  console.log("\nby node (prompts, covered by a starting idea, mean detail):");
  for (const [slug, entry] of [...bySlug].sort((a, b) => b[1].n - a[1].n)) {
    console.log(`  ${slug.padEnd(24)} ${String(entry.n).padStart(5)}  ${String(entry.covered).padStart(5)}  ${(entry.detail / entry.n).toFixed(2)}`);
  }
  if (show) {
    // What no starting idea covers, the longest first: the candidates for a new template.
    const open = rows.filter(item => item.covered !== null && item.covered < 0.3).sort((a, b) => b.chars - a.chars).slice(0, show);
    console.log(`\n${open.length} prompts no starting idea covers (the longest first):`);
    for (const item of open) console.log(`\n--- ${item.slug} (covered ${item.covered?.toFixed(2)}, detail ${item.specificity?.toFixed(1)})\n${item.prompt}`);
  }
  console.log(`\nEvery prompt's answers: ${out}`);
}

// Imported (its tests do), nothing runs: only the command line reads camelRun and the file.
const runsDirectly = (() => { try { return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (runsDirectly) await main();
