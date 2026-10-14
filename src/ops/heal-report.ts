import type { HealCandidate, HEAL_RULES } from "./heal.ts";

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
