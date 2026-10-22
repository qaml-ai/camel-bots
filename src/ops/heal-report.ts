import type { HealAttemptRow, HealCandidate, HEAL_RULES } from "./heal.ts";

/** What /ops/heal answers (src/ops/heal.ts `healCandidates`), as JSON. */
export interface HealBody {
  since: string;
  rules: typeof HEAL_RULES;
  candidates: HealCandidate[];
  payloads: { failed: number; sampled: number };
}

const idle = (minutes: number | null) =>
  minutes === null ? "never" : minutes < 120 ? `${minutes}m` : minutes < 2880 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;

const cell = (value: unknown, width: number) => {
  const text = value === null || value === undefined || value === "" ? "-" : String(value).replace(/\s+/g, " ");
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
};

/**
 * `scripts/ops.ts heal --dry`'s text: a line a candidate (eligible first), why each is not, and the failures by class.
 * No imports beyond types: the ops CLI runs it without the server's modules.
 */
export function healReport(body: HealBody, width = 60): string {
  const eligible = body.candidates.filter(candidate => candidate.eligible).length;
  const lines = [
    `Self-healing candidates since ${body.since.slice(0, 16).replace("T", " ")} UTC (dry run: nothing is attempted). ${eligible} eligible of ${body.candidates.length}.`,
    `Payloads kept: ${body.payloads.failed} failed events, ${body.payloads.sampled} sampled successes. Rules: owner idle ${body.rules.idleMin} min, no moderation breaker in ${body.rules.breakerDays} d, ${body.rules.minFailures}+ failures; validation and ai_timeout only.`,
  ];
  const rows = body.candidates.map(candidate => ({
    bot: candidate.name ? `@${candidate.name}` : candidate.bot, v: candidate.version, kind: candidate.kind, n: candidate.count,
    captured: `${candidate.captured}/${candidate.count}`, "owner idle": idle(candidate.ownerIdleMin), eligible: candidate.eligible ? "YES" : "no",
    why: candidate.reasons.join("; "), example: candidate.example,
  }));
  if (!rows.length) lines.push("  (no failed events)");
  else {
    const columns = Object.keys(rows[0]) as Array<keyof (typeof rows)[number]>;
    const cells = rows.map(row => columns.map(column => cell(row[column], width)));
    const widths = columns.map((column, index) => Math.max(column.length, ...cells.map(row => row[index].length)));
    const line = (values: string[]) => `  ${values.map((value, index) => value.padEnd(widths[index])).join("  ")}`.trimEnd();
    lines.push(line(columns), ...cells.map(line));
  }
  const byClass = new Map<string, number>();
  for (const candidate of body.candidates) byClass.set(candidate.class, (byClass.get(candidate.class) ?? 0) + candidate.count);
  lines.push(`Failures by class: ${[...byClass].map(([name, n]) => `${name} ${n}`).join(", ") || "none"}`);
  return lines.join("\n");
}

/** What /ops/heal/attempts answers (src/ops/heal.ts `healAttempts`). */
export interface HealAttemptsBody { since: string; attempts: HealAttemptRow[]; states: Record<string, number>; spentTodayUsd: number }

/** A table's text: a header and a line a row, each column as wide as its widest cell. */
function tableText(rows: Array<Record<string, unknown>>, width: number): string[] {
  if (!rows.length) return [];
  const columns = Object.keys(rows[0]);
  const cells = rows.map(row => columns.map(column => cell(row[column], width)));
  const widths = columns.map((column, index) => Math.max(column.length, ...cells.map(row => row[index].length)));
  const line = (values: string[]) => `  ${values.map((value, index) => value.padEnd(widths[index])).join("  ")}`.trimEnd();
  return [line(columns), ...cells.map(line)];
}

/** `scripts/ops.ts heal --attempts`: each attempt (newest first), how it ended, what it cost and the fix's size. */
export function healAttemptsReport(body: HealAttemptsBody, width = 70): string {
  const states = Object.entries(body.states).map(([state, n]) => `${state} ${n}`).join(", ") || "none";
  const lines = [
    `Self-healing attempts since ${body.since.slice(0, 16).replace("T", " ")} UTC: ${body.attempts.length} (${states}). Spent today (UTC): $${body.spentTodayUsd.toFixed(2)}.`,
  ];
  const rows = body.attempts.map(attempt => ({
    id: attempt.id, at: attempt.startedAt.slice(5, 16).replace("T", " "), bot: attempt.name ? `@${attempt.name}` : attempt.bot, v: attempt.version, kind: attempt.kind,
    mode: attempt.mode, state: attempt.state, usd: attempt.costUsd.toFixed(3), check: attempt.checkOk === null ? "-" : attempt.checkOk ? "ok" : "failed",
    diff: attempt.filesChanged === null ? "-" : `${attempt.filesChanged}f +${attempt.linesAdded}/-${attempt.linesRemoved}`, why: attempt.reason,
  }));
  lines.push(...(rows.length ? tableText(rows, width) : ["  (no attempts)"]));
  lines.push("One attempt, with its diff and replays: scripts/ops.ts heal --show <id>");
  return lines.join("\n");
}

type ReplayRunView = { event: string; ok: boolean; kind?: string; error?: string; wallMs?: number };

/** `scripts/ops.ts heal --show <id>`: one attempt, what its heal worker was told and answered, check, replay and diff. */
export function healAttemptReport(attempt: HealAttemptRow & { eventIds: string[]; prompt: string | null; diff: string | null; replay: any }): string {
  const lines = [
    `Attempt ${attempt.id}: ${attempt.name ? `@${attempt.name}` : attempt.bot} v${attempt.version}, ${attempt.kind}, ${attempt.mode} mode.`,
    `State: ${attempt.state}${attempt.reason ? `: ${attempt.reason}` : ""}`,
    `Cost $${attempt.costUsd.toFixed(4)}; started ${attempt.startedAt}${attempt.finishedAt ? `, ended ${attempt.finishedAt}` : " (not ended)"}.`,
    `Failed events: ${attempt.eventIds.join(", ")}`,
  ];
  if (attempt.prompt) lines.push(`\nPrompt:\n${attempt.prompt}\n`);
  if (attempt.summary) lines.push(`Heal worker: ${attempt.summary}`);
  const replay = attempt.replay;
  if (attempt.checkOk !== null) lines.push(`Check: ${attempt.checkOk ? "passed" : `failed: ${(replay?.check ?? []).join("; ")}`}`);
  if (replay?.failedOld) {
    lines.push(`Replay data: ${replay.data === "copy" ? "a copy of the bot's database" : "an empty database"}${replay.notes?.length ? ` (${replay.notes.join("; ")})` : ""}.`);
    const runs = (label: string, list: ReplayRunView[] | undefined) => {
      if (!list) return;
      const failed = list.filter(run => !run.ok);
      lines.push(`${label}: ${list.length - failed.length} of ${list.length} passed${failed.length ? `; failed: ${failed.slice(0, 5).map(run => `${run.event} ${run.kind}${run.error ? ` (${run.error.slice(0, 120)})` : ""}`).join("; ")}` : ""}`);
    };
    runs("Failed events on the live version", replay.failedOld);
    runs("Failed events on the fix", replay.failedNew);
    runs("Sampled successes on the live version", replay.successOld);
    runs("Sampled successes on the fix", replay.successNew);
  } else if (attempt.checkOk) lines.push("Replay: not run.");
  lines.push(attempt.diff ? `\nDiff (${attempt.filesChanged} file${attempt.filesChanged === 1 ? "" : "s"}, +${attempt.linesAdded}/-${attempt.linesRemoved}):\n${attempt.diff}` : "\nNo diff.");
  return lines.join("\n");
}
