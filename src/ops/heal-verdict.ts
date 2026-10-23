import { createHash } from "node:crypto";
import { clip, redactSecrets } from "./events.ts";

/**
 * Self-healing, phase 1's pure parts (docs/operations/self-heal.md): the mode, the limits, a failure's signature, a
 * fix's diff, and the replay's verdict. No I/O: src/ops/healer.ts runs the attempts.
 */

/** The heal workers' end user and credit bucket (src/app/credits.ts), whose allowance is self-healing's daily cap. */
export const HEAL_SUBJECT = "camel-heal";
export const HEAL_BUCKET = "heal";

/** HEAL_MODE: off attempts nothing; shadow verifies scratch fixes; on prompts the owner's normal builder. */
export type HealMode = "off" | "shadow" | "on";

/** HEAL_MODE's value, or an error naming the accepted modes. */
export function healMode(value: string | undefined): HealMode {
  const mode = (value ?? "").trim() || "off";
  if (mode === "off" || mode === "shadow" || mode === "on") return mode;
  throw new Error(`HEAL_MODE is "off", "shadow" or "on", not ${JSON.stringify(value)}`);
}

/** Every limit of an attempt, in one place; docs/operations/self-heal.md explains each. */
export const HEAL_LIMITS = Object.freeze({
  /** What one attempt may spend (the heal worker's run and the replays' ctx.ai), in USD. */
  attemptUsd: 0.5,
  /** What all attempts may spend in a UTC day: one starts only while a whole attempt's cap fits under it. */
  dailyUsd: 20,
  /** Attempts started per watcher round (each runs to its end before the next round's). */
  perRound: 1,
  /** Maximum source files and added plus removed lines in a fix. */
  filesChanged: 5,
  linesChanged: 200,
  /** How far back failures are looked at. */
  sinceHours: 24,
  /** Failed events replayed on the live version and on the fix (an AI timeout's take ~30 s each, so fewer). */
  failedReplays: 5,
  aiTimeoutReplays: 3,
  /** Most recent captured successes for this bot, on both versions, to bound the regression check. */
  successReplays: 10,
  /** How long the heal worker may take, and how often its run is looked at. */
  runSeconds: 900,
  pollMs: 5_000,
  /** Attempts are kept this long (their diffs are the bot's code). */
  keepDays: 30,
});
export type HealLimits = { [K in keyof typeof HEAL_LIMITS]: number };

/**
 * How an attempt ended:
 * - attempted: under way (or its node stopped mid-way);
 * - not_reproduced: the fix checks, but the failed events didn't fail that way on the live version in replay, so it
 *   can't be told whether it fixes them;
 * - fix_failed: the heal worker changed nothing, or its fix fails `check`, or the failed events still fail on it;
 * - verified: `check` passed, and the failed events that failed on the live version in replay pass on the fix (shadow
 *   mode: nothing is released);
 * - over_budget: the attempt reached its own cap;
 * - error: ours (camelRun, the database, the bot's code unreadable).
 */
export const HEAL_STATES = ["attempted", "not_reproduced", "fix_failed", "verified", "over_budget", "error", "prompted", "published", "fixed", "declined", "failed"] as const;
export type HealState = (typeof HEAL_STATES)[number];

/**
 * A failure's signature: the bot, its `class:kind` and its error's first line with numbers and ids folded, so the same
 * failure on a later version or with other values is the same one, and is attempted once.
 */
export const healExample = (error: string) => clip(redactSecrets(error.split("\n")[0]), 200);
export const healSignature = (bot: string, kind: string, error: string) => failureSignature(bot, kind, healExample(error));

export function failureSignature(bot: string, kind: string, error: string): string {
  const line = (error.split("\n")[0] ?? "").replace(/\d+/g, "N").replace(/\s+/g, " ").trim().slice(0, 300);
  return createHash("sha256").update(`${bot}\n${kind}\n${line}`).digest("hex").slice(0, 32);
}

export interface DiffStats { files: string[]; added: number; removed: number; text: string }

/** Lines `before` and `after` share at their ends, then the longest common subsequence of what is left between. */
function lineOps(before: string[], after: string[]): Array<{ op: " " | "-" | "+"; line: string }> {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const a = before.slice(start, before.length - end), b = after.slice(start, after.length - end);
  const ops: Array<{ op: " " | "-" | "+"; line: string }> = before.slice(0, start).map(line => ({ op: " ", line }));
  if (a.length * b.length > 4_000_000) {
    // Too far apart to align (a fix this broad fails its scope anyway): all of it out, all of it in.
    ops.push(...a.map(line => ({ op: "-" as const, line })), ...b.map(line => ({ op: "+" as const, line })));
  } else {
    const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { ops.push({ op: " ", line: a[i] }); i++; j++; }
      else if (i < a.length && (j === b.length || table[i + 1][j] >= table[i][j + 1])) ops.push({ op: "-", line: a[i++] });
      else ops.push({ op: "+", line: b[j++] });
    }
  }
  ops.push(...before.slice(before.length - end).map(line => ({ op: " " as const, line })));
  return ops;
}

/** A unified diff of each changed file (2 lines of context), with how many files and lines changed. */
export function diffFiles(before: Record<string, string>, after: Record<string, string>, context = 2): DiffStats {
  const stats: DiffStats = { files: [], added: 0, removed: 0, text: "" };
  const parts: string[] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (before[path] === after[path]) continue;
    stats.files.push(path);
    const ops = lineOps(before[path]?.split("\n") ?? [], after[path]?.split("\n") ?? []);
    const changed = ops.map((entry, index) => entry.op === " " ? -1 : index).filter(index => index >= 0);
    stats.added += ops.filter(entry => entry.op === "+").length;
    stats.removed += ops.filter(entry => entry.op === "-").length;
    parts.push(`--- a/${path}`, `+++ b/${path}`);
    // Hunks: changed lines with their context, merged where they touch.
    let hunk: [number, number] | null = null;
    const flush = () => {
      if (!hunk) return;
      const [from, to] = hunk;
      const oldStart = ops.slice(0, from).filter(entry => entry.op !== "+").length + 1;
      const newStart = ops.slice(0, from).filter(entry => entry.op !== "-").length + 1;
      const lines = ops.slice(from, to + 1);
      parts.push(`@@ -${oldStart},${lines.filter(entry => entry.op !== "+").length} +${newStart},${lines.filter(entry => entry.op !== "-").length} @@`, ...lines.map(entry => `${entry.op}${entry.line}`));
    };
    for (const index of changed) {
      const from = Math.max(0, index - context), to = Math.min(ops.length - 1, index + context);
      if (hunk && from <= hunk[1] + 1) hunk[1] = to;
      else { flush(); hunk = [from, to]; }
    }
    flush();
  }
  stats.text = parts.join("\n");
  return stats;
}

/** One event replayed: its id, whether it passed, and when not, its `class:kind` (classifyFailure) and error's first line. */
export interface ReplayRun { event: string; ok: boolean; kind?: string; error?: string; wallMs?: number }

export interface ReplayResults {
  /** The failed events on the live version, then on the fix. */
  failedOld: ReplayRun[];
  failedNew: ReplayRun[];
  /** Sampled successes can fail in replay; only those passing on live establish a regression baseline. */
  successOld: ReplayRun[];
  successNew: ReplayRun[];
}

/** The failed events whose replay on the live version failed the way they failed live. */
export function reproduced(kind: string, failedOld: ReplayRun[]): ReplayRun[] {
  return failedOld.filter(run => !run.ok && run.kind === kind);
}

/**
 * A checked fix's verdict from its replay: `verified` when the failure reproduced on the live version and every
 * reproduced event passes on the fix, with no sampled success regressing. A missing fixed replay also fails closed.
 * `not_reproduced` when none did (it can't be told); else `fix_failed`, with why, including every regression's id.
 */
export function healVerdict(kind: string, replay: ReplayResults): { state: "verified" | "not_reproduced" | "fix_failed"; reason: string } {
  const baseline = replay.successOld.filter(run => run.ok);
  const regressions = baseline.filter(run => !replay.successNew.find(after => after.event === run.event)?.ok);
  if (regressions.length) {
    return { state: "fix_failed", reason: `sampled successes regressed on the fix: ${regressions.map(run => {
      const after = replay.successNew.find(after => after.event === run.event);
      return `${run.event} (${after ? `${after.kind ?? "failed"}: ${after.error ?? ""}` : "not replayed"})`;
    }).join("; ")}` };
  }
  const again = reproduced(kind, replay.failedOld);
  if (!again.length) {
    return { state: "not_reproduced", reason: `check passed; none of ${replay.failedOld.length} failed events failed with ${kind} on the live version in replay (${replay.failedOld.map(run => run.ok ? "passed" : run.kind).join(", ") || "none ran"})` };
  }
  const still = again.filter(run => !replay.failedNew.find(after => after.event === run.event)?.ok);
  if (still.length) {
    const first = replay.failedNew.find(after => after.event === still[0].event);
    return { state: "fix_failed", reason: `${still.length} of ${again.length} reproduced failed events still fail on the fix${first?.kind ? ` (${first.kind}: ${first.error ?? ""})` : ""}` };
  }
  const coverage = replay.successOld.length ? `${baseline.length} of ${replay.successOld.length} sampled successes passed on live; none regressed` : "no sampled successes available";
  return { state: "verified", reason: `check passed; ${again.length} of ${replay.failedOld.length} failed events reproduced on the live version, and all pass on the fix; ${coverage}` };
}

/** The same small-fix boundary for shadow and live healing. */
export function healDiffReason(diff: DiffStats): string | null {
  if (!diff.files.length) return "the heal worker changed nothing";
  if (diff.files.length > HEAL_LIMITS.filesChanged || diff.added + diff.removed > HEAL_LIMITS.linesChanged) return "The heal exceeds the diff-size limit";
  return null;
}
