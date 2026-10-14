import { useQuery } from "@tanstack/react-query";
import { CircleAlert, ExternalLink } from "lucide-react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { api, type OpsTriage, type OpsTriageError, type OpsTriageOccurrence, type OpsTriageProblem } from "@/api";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { CHECKS, count, issueState, isTheme, nextStep, shortAgo, triageLists, triageMode, when, type Sort, type TriageRow } from "@/lib/ops";
import { cn } from "@/lib/utils";
import { Stat } from "./charts";
import { FindingClass, Severity } from "./health-tab";
import { Card, Empty, Figure, Hint, OPS_OPTIONS, Pill, SectionHead, Table, numberCell, opsKey, toolMissing, type ColumnDef } from "./parts";
import { Chip, Reports } from "./support-tab";

/**
 * Triage: what camel-triage, the alert-triage agent (src/ops/triage.ts), keeps on GitHub, from the `triage` tool: its
 * state, each problem the watcher's findings point to with its issue and what the agent will do next (those without
 * one apart, closed), and the themes it made of people's reports. A row opens to `triage_problem`: the issue as the
 * agent last wrote it, its occurrences, the findings and errors behind them, and a theme's requesters' reports.
 * Read-only: nothing here closes, labels or changes an issue. The agent's titles and text are written from people's
 * reports and bots' errors: shown as text (Markdown's few marks as elements), never as HTML.
 */

/** What the tab shows, kept by the page while another tab is open: each table's sort and its open rows. */
export interface TriageView {
  filedSort: Sort<string>;
  unfiledSort: Sort<string>;
  themesSort: Sort<string>;
  open: Set<string>;
}
export const TRIAGE_VIEW: TriageView = { filedSort: { key: "open", dir: -1 }, unfiledSort: { key: "open", dir: -1 }, themesSort: { key: "requesters", dir: -1 }, open: new Set() };

const DIGESTS: Record<string, string> = { email: "Emailed", "recorded only": "Recorded only" };

/** An issue's number and title, linked to GitHub; in the dry run, its would-be title alone. */
function IssueTitle({ row }: { row: Pick<TriageRow, "issue" | "title"> }) {
  if (!row.title) return <span className="text-dc-faint">—</span>;
  const url = row.issue?.url;
  if (!url) return <span>{row.title}</span>;
  return (
    <a href={url} target="_blank" rel="noreferrer" className="rounded underline decoration-input underline-offset-[3px] hover:text-dc-strong hover:decoration-muted-foreground">
      <span className="text-muted-foreground">#{row.issue!.number}</span> {row.title}
    </a>
  );
}

/** Where its issue stands and its labels: a person's by-design (held) label and a theme's status first. */
function IssueState({ row }: { row: TriageRow }) {
  const state = issueState(row.issue, row.dry_run_title);
  const issue = row.issue;
  const labels = (issue?.labels ?? []).filter((label) => label !== "triage" && label !== issue?.held_label);
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Chip tone={state.tone === "bad" ? "bad" : undefined}>{state.label}</Chip>
      {issue?.status ? <Chip title={issue.status_note ?? undefined}>{issue.status}</Chip> : null}
      {labels.map((label) => <span key={label} className="text-[11px] text-muted-foreground">{label}</span>)}
    </span>
  );
}

/** What the agent will do next: its action as a word or two, then why, in its words. */
function Next({ next }: { next: string | null }) {
  const step = nextStep(next);
  return (
    <span className="grid gap-0.5" title={next ?? undefined}>
      <span className="font-medium text-foreground">{step.action}</span>
      {step.why ? <span className="text-muted-foreground">{step.why}</span> : null}
    </span>
  );
}

const ago = (at: string | null) => (at ? <span title={when(at)}>{shortAgo(at)}</span> : <span className="text-dc-faint">—</span>);
const problemCell = (row: TriageRow) => (
  <span className="grid">
    <span>
      {row.problem}
      {row.severity === "critical" ? <Pill tone="bad">critical</Pill> : null}
    </span>
    <span className="font-mono text-[10.5px] text-dc-faint">{row.key}</span>
    {isTheme(row.key) ? null : <span className="mt-0.5"><FindingClass finding={row} /></span>}
  </span>
);

const FILED: ColumnDef<TriageRow>[] = [
  { key: "problem", label: "Problem", hint: "What the watcher's findings point to, its key, and its class (who hears of it: platform faults are ours, user faults their owners'). Click to see its issue, occurrences and errors", cell: problemCell },
  { key: "title", label: "Issue", wrap: true, hint: "Its issue on GitHub, as the agent titled it", cell: (row) => <IssueTitle row={row} /> },
  { key: "state", label: "State", wrap: true, hint: "Open or closed (and by whom), a person's by-design label, and its labels", cell: (row) => <IssueState row={row} /> },
  { key: "open", label: "Open", numeric: true, hint: "Its occurrences open now", cell: (row) => numberCell(row.open ?? undefined) },
  { key: "affected", label: "Bots", numeric: true, hint: "Distinct bots (or findings, for what isn't one bot's) among the open ones", cell: (row) => numberCell(row.affected ?? undefined) },
  { key: "oldest_open", label: "Oldest open", wide: true, hint: "When the oldest open occurrence opened", cell: (row) => ago(row.oldest_open) },
  { key: "last_seen", label: "Last seen", wide: true, hint: "When one of its occurrences was last seen", cell: (row) => ago(row.last_seen) },
  { key: "next", label: "Next", wrap: true, hint: "What the agent will do next, and why", cell: (row) => <Next next={row.next} /> },
];
const UNFILED = FILED.filter((column) => column.key !== "title" && column.key !== "state");
const THEMES: ColumnDef<TriageRow>[] = [
  { key: "problem", label: "Theme", hint: "A feature request or a report the agent saw more than one person make. Click to see its issue and the requesters' reports", cell: problemCell },
  { key: "title", label: "Issue", wrap: true, hint: "Its issue on GitHub, as the agent titled it", cell: (row) => <IssueTitle row={row} /> },
  { key: "requesters", label: "Asked", numeric: true, hint: "How many people asked", cell: (row) => numberCell(row.requesters ?? undefined) },
  { key: "state", label: "State and status", wrap: true, hint: "Open or closed, and what the agent found in the code: by-design, shipped (in a pull request), bug or unknown. Hover a status for its note", cell: (row) => <IssueState row={row} /> },
  { key: "next", label: "Next", wrap: true, hint: "What the agent will do next, and why", cell: (row) => <Next next={row.next} /> },
];

function Tiles({ triage }: { triage: OpsTriage }) {
  const { summary } = triage;
  const breaker = summary.breaker;
  return (
    <section aria-label="The triage agent now" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      <Stat label="Mode" sub={summary.mode === "dry-run" ? "Nothing reaches GitHub" : summary.repo}>{triageMode(summary.mode)}</Stat>
      <Stat label="Daily digest" sub="One a day, to the team">{summary.digest ? (DIGESTS[summary.digest] ?? summary.digest) : "—"}</Stat>
      <Stat label="Last tick" sub={summary.ticked_at ? `${when(summary.ticked_at)} · every 15 minutes` : "Not yet"}>{summary.ticked_at ? shortAgo(summary.ticked_at) : "—"}</Stat>
      <Stat
        label="GitHub breaker" tone={breaker && breaker !== "closed" ? "bad" : undefined}
        sub={breaker && breaker !== "closed" ? `No write until ${when(breaker.open_until)} · ${count(breaker.github_failures)} failures` : "Writes go through"}
        title="After GitHub fails a few times in a row, the agent writes nothing there until the breaker closes."
      >
        {breaker && breaker !== "closed" ? "Open" : "Closed"}
      </Stat>
      <Stat
        label="Open issues" className="col-span-2 sm:col-span-1"
        sub={[summary.issues !== undefined ? `of ${count(summary.issues)} ${summary.mode === "dry-run" ? "would-be" : "filed"}` : null, summary.pending ? `${count(summary.pending)} waiting to be filed` : null].filter(Boolean).join(" · ") || undefined}
      >
        {summary.open_issues !== undefined ? count(summary.open_issues) : "—"}
      </Stat>
    </section>
  );
}

export function TriageTab({ view, setView, onPerson }: {
  view: TriageView; setView: Dispatch<SetStateAction<TriageView>>;
  /** Open a person's row in Usage's Top builders. */
  onPerson: (id: string, team: boolean) => void;
}) {
  const triage = useQuery({ queryKey: opsKey("triage"), queryFn: () => api.ops.triage(), ...OPS_OPTIONS });
  const update = (patch: Partial<TriageView>) => setView((prev) => ({ ...prev, ...patch }));
  const summary = triage.data?.summary;
  const off = summary && triageMode(summary.mode) === null;
  const lists = triage.data && !off ? triageLists(triage.data) : null;
  const open: [Set<string>, (open: Set<string>) => void] = [view.open, (next) => update({ open: next })];
  const detail = (row: TriageRow) => <ProblemDetail problem={row.key} onPerson={onPerson} />;
  const openIssues = lists ? lists.filed.filter((row) => row.issue?.state === "open").length : 0;

  return (
    <div className="grid gap-4">
      <SectionHead title="Alert triage">
        What camel-triage, the alert-triage agent, keeps on GitHub: one issue per problem the watcher finds, and per theme in people's reports. Read-only here.
      </SectionHead>
      {triage.data && !off ? (
        <>
          <Tiles triage={triage.data} />
          {summary?.mode === "dry-run" ? <Hint>Dry run: these are the issues it would have filed. Nothing is on GitHub, so they have no numbers or links.</Hint> : null}
          {summary?.labels_missing?.length ? <Hint>Labels missing on GitHub: {summary.labels_missing.join(", ")}.</Hint> : null}
        </>
      ) : triage.isPending ? (
        <section aria-label="The triage agent now" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {["Mode", "Daily digest", "Last tick", "GitHub breaker", "Open issues"].map((label) => <Stat key={label} label={label}><Skeleton className="h-8 w-16" /></Stat>)}
        </section>
      ) : null}

      <Card
        id="triage-problems"
        title="Problems with an issue"
        note="Each problem the watcher's findings point to that has an issue, open, or closed within the agent's recurrence window. Click a row for the issue as the agent last wrote it, its occurrences, and the findings and errors behind them."
        query={triage}
        figure={lists ? <Figure value={count(openIssues)}>open · {count(lists.filed.length - openIssues)} closed</Figure> : null}
      >
        {off ? (
          <Empty>{summary?.note ?? "The alert-triage agent is off on this node."}</Empty>
        ) : lists ? (
          <>
            <Table
              label="Problems with an issue" rows={lists.filed} columns={FILED} initial={view.filedSort} sort={[view.filedSort, (filedSort) => update({ filedSort })]}
              expand={detail} open={open} maxHeight="none" empty="No problem has an issue now."
            />
            {lists.unfiled.length ? (
              <details className="mt-3 rounded-lg border border-dashed border-input px-3 py-2 text-xs text-muted-foreground">
                <summary className="w-fit cursor-pointer rounded text-foreground hover:text-dc-strong">
                  {count(lists.unfiled.length)} {lists.unfiled.length === 1 ? "problem" : "problems"} without an issue
                </summary>
                <p className="mt-1.5 mb-2">Below the line for an issue, over by itself, or waiting to be filed: each with what the agent will do, and why.</p>
                <Table
                  label="Problems without an issue" rows={lists.unfiled} columns={UNFILED} initial={view.unfiledSort} sort={[view.unfiledSort, (unfiledSort) => update({ unfiledSort })]}
                  expand={detail} open={open} maxHeight="none"
                />
              </details>
            ) : null}
          </>
        ) : null}
      </Card>

      <Card
        id="triage-themes"
        title="Feature requests and report themes"
        note="What people asked for or reported, grouped by the agent into one issue each: how many asked, and what it found in the code. Click a row for the issue and the requesters' reports."
        query={triage}
        figure={lists ? <Figure value={count(lists.themes.length)}>{lists.themes.length === 1 ? "theme" : "themes"}</Figure> : null}
      >
        {off ? (
          <Empty>{summary?.note ?? "The alert-triage agent is off on this node."}</Empty>
        ) : lists ? (
          lists.themes.length ? (
            <Table
              label="Feature requests and report themes" rows={lists.themes} columns={THEMES} initial={view.themesSort} sort={[view.themesSort, (themesSort) => update({ themesSort })]}
              expand={detail} open={open} maxHeight="none"
            />
          ) : (
            <Empty>No themes yet: the agent files one once people's reports ask for the same thing.</Empty>
          )
        ) : null}
      </Card>
    </div>
  );
}

/** A part of the opened row: a small heading, and what it is under it. */
function Part({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0">
      <h4 className="text-[13px] font-semibold text-dc-strong">{title}</h4>
      {note ? <p className="mb-1.5 text-xs text-muted-foreground">{note}</p> : <div className="mb-1.5" />}
      {children}
    </section>
  );
}

/** The issue's text as the agent wrote it: its headings as headings, the rest as the app's Markdown (elements, never HTML). */
function IssueBody({ text }: { text: string }) {
  const parts: Array<{ heading: string } | { text: string }> = [];
  let lines: string[] = [];
  const flush = () => {
    const block = lines.join("\n").trim();
    if (block) parts.push({ text: block });
    lines = [];
  };
  for (const line of text.split("\n")) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      flush();
      parts.push({ heading: heading[1] });
    } else lines.push(line);
  }
  flush();
  return (
    <div className="max-h-96 overflow-auto rounded-lg border bg-card px-3 py-2 text-[13px] break-words text-foreground">
      {parts.map((part, index) =>
        "heading" in part ? (
          <h5 key={index} className="mt-3 mb-1 font-semibold text-dc-strong first:mt-0">{part.heading}</h5>
        ) : (
          <div key={index} className="my-1.5 first:mt-0 last:mb-0"><Markdown text={part.text} blocks /></div>
        ),
      )}
    </div>
  );
}

function IssuePart({ problem }: { problem: OpsTriageProblem }) {
  const issue = problem.issue;
  if (!issue) {
    return (
      <Part title="Issue">
        <p className="text-sm text-muted-foreground">No issue{problem.mode === "dry-run" ? " in the dry run" : ""}.</p>
      </Part>
    );
  }
  const closed = issue.state === "closed";
  const meta = [
    `Opened ${shortAgo(issue.opened_at)}`, issue.commented_at ? `last commented ${shortAgo(issue.commented_at)}` : null,
    closed ? `closed ${shortAgo(issue.closed_at)}${issue.closed_by === "person" ? " by a person" : issue.closed_by === "agent" ? " by the agent" : ""}${issue.close_reason && issue.close_reason !== "completed" ? ` (${issue.close_reason.replaceAll("_", " ")})` : ""}` : null,
    issue.recurrences ? `came back ${issue.recurrences === 1 ? "once" : `${count(issue.recurrences)} times`}` : null,
    issue.requesters ? `${count(issue.requesters)} ${issue.requesters === 1 ? "person" : "people"} asked` : null,
  ].filter(Boolean).join(" · ");
  return (
    <Part title="Issue" note="As the agent last wrote it, without the list of occurrences it keeps under it.">
      <div className="grid gap-1.5">
        <p className="text-sm font-medium text-dc-strong">
          {issue.url ? (
            <a href={issue.url} target="_blank" rel="noreferrer" className="inline-flex items-baseline gap-1 underline decoration-input underline-offset-[3px] hover:decoration-muted-foreground">
              #{issue.number} {issue.title}
              <ExternalLink aria-hidden className="size-3 shrink-0 self-center text-muted-foreground" />
            </a>
          ) : (
            issue.title
          )}
        </p>
        <p className="text-xs text-muted-foreground">{meta}</p>
        <span className="inline-flex flex-wrap gap-1">
          <Chip tone={closed ? undefined : "bad"}>{closed ? "Closed" : "Open"}</Chip>
          {issue.held_label ? <Chip title="A person put this label on it: the agent files and reopens nothing for it while it is there">Held: {issue.held_label}</Chip> : null}
          {issue.labels.filter((label) => label !== issue.held_label).map((label) => <Chip key={label}>{label}</Chip>)}
        </span>
        {issue.status ? (
          <p className="text-xs text-muted-foreground">
            <span className="text-foreground">Status: {issue.status === "shipped" && issue.status_pr ? `shipped in #${issue.status_pr}` : issue.status}</span>
            {issue.status_note ? ` · ${issue.status_note}` : ""}
            {issue.status_paths.length ? <span className="block font-mono text-[11px] break-words">{issue.status_paths.join(", ")}</span> : null}
          </p>
        ) : null}
        {issue.body ? <IssueBody text={issue.body} /> : <p className="text-sm text-muted-foreground">No text kept.</p>}
      </div>
    </Part>
  );
}

function Occurrences({ occurrences }: { occurrences: OpsTriageOccurrence[] }) {
  return (
    <ul aria-label="Occurrences" className="grid max-h-[24rem] gap-2 overflow-auto">
      {occurrences.map((entry) => (
        <li key={entry.finding} className={cn("rounded-lg border px-3 py-2", entry.resolved_at && "opacity-75")}>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <Severity finding={{ state: entry.resolved_at ? "resolved" : "open", severity: entry.severity }} />
            <span className="text-xs text-foreground">{entry.bot_name ?? entry.bot ?? (entry.source === "alarm" ? "Alarm" : "—")}</span>
            <span className="font-mono text-[10.5px] text-dc-faint">{entry.finding}</span>
          </div>
          <p className="mt-0.5 text-sm break-words text-foreground">{entry.summary}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Opened {shortAgo(entry.opened_at)}
            {entry.resolved_at ? `, fixed ${shortAgo(entry.resolved_at)}` : `, last seen ${shortAgo(entry.last_seen)}`}
            {entry.count > 1 ? ` · opened ${count(entry.count)} times` : ""}
            {entry.drafted ? " · a draft reply for its owner is kept" : ""}
          </p>
        </li>
      ))}
    </ul>
  );
}

function Findings({ problem }: { problem: OpsTriageProblem }) {
  return (
    <ul aria-label="Findings" className="grid max-h-[24rem] gap-2 overflow-auto">
      {problem.findings.map((finding) => (
        <li key={finding.id} className={cn("rounded-lg border px-3 py-2", finding.state === "resolved" && "opacity-75")}>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <Severity finding={finding} />
            <span className="text-xs text-muted-foreground" title={finding.check}>{CHECKS[finding.check] ?? finding.check}</span>
            <FindingClass finding={finding} />
          </div>
          <p className="mt-0.5 text-sm break-words text-foreground">{finding.summary}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Opened {shortAgo(finding.opened_at)}
            {finding.state === "resolved" ? `, fixed ${shortAgo(finding.resolved_at)}` : `, last seen ${shortAgo(finding.last_seen_at)}`}
            {finding.emailed ? " · emailed" : ""}
          </p>
        </li>
      ))}
    </ul>
  );
}

/** The errors tool's sources, in plain words. */
const ERROR_SOURCES: Record<string, string> = {
  handler: "Bot handler", builder_tool: "camel-builder tool", builder_turn: "camel-builder reply", http_5xx: "Server error", gateway: "Shared gateway", app_gateway: "Own app's gateway", inbox_dropped: "Event given up on",
};

function Errors({ errors }: { errors: OpsTriageError[] }) {
  return (
    <ul aria-label="Errors" className="grid max-h-[24rem] gap-2 overflow-auto">
      {errors.map((entry, index) => (
        <li key={index} className="rounded-lg border px-3 py-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <Chip>{ERROR_SOURCES[entry.source] ?? entry.source}</Chip>
            <span className="text-foreground">{[entry.name ?? entry.subject, entry.kind, entry.reason].filter(Boolean).join(" · ")}</span>
            <span className="tabular-nums">{count(entry.count)} {entry.count === 1 ? "time" : "times"}{entry.users ? ` · ${count(entry.users)} people` : ""}</span>
            {entry.last_at ? <span title={when(entry.last_at)}>last {shortAgo(entry.last_at)}</span> : null}
          </div>
          {entry.error ? <p className="mt-0.5 font-mono text-[11px] break-words text-muted-foreground">{entry.error}</p> : null}
        </li>
      ))}
    </ul>
  );
}

/** A row opened: `triage_problem` for it, read when it opens. */
function ProblemDetail({ problem: key, onPerson }: { problem: string; onPerson: (id: string, team: boolean) => void }) {
  const query = useQuery({ queryKey: opsKey("triage_problem", key), queryFn: () => api.ops.triageProblem(key), ...OPS_OPTIONS });
  if (query.isPending) return <Skeleton aria-busy="true" aria-label="Loading" className="h-40 w-full" />;
  if (query.isError) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <CircleAlert className="size-4 text-dc-red-text" />
        {toolMissing(query.error) ? "Not found: it has left the agent's record, or the server is older than this page." : "Failed to load"}
        <Button variant="grey" size="sm" onClick={() => void query.refetch()}>Try again</Button>
      </div>
    );
  }
  const problem = query.data;
  const theme = isTheme(problem.key);
  return (
    <div className="grid gap-4 py-1 lg:grid-cols-2">
      <div className="grid content-start gap-4">
        <IssuePart problem={problem} />
        <Part title="Next">
          <p className="text-sm"><Next next={problem.next} /></p>
        </Part>
      </div>
      <div className="grid content-start gap-4">
        {theme ? (
          <Part
            title="What the requesters reported"
            note="Their issue reports and help requests from a week before the issue opened. The agent keeps who asked, not which report: this may include a requester's other reports from that week."
          >
            {problem.reports.length ? <Reports reports={problem.reports} onPerson={onPerson} /> : <p className="text-sm text-muted-foreground">None of their reports from those days is left.</p>}
          </Part>
        ) : null}
        {problem.occurrences.length || !theme ? (
          <Part title="Occurrences" note={`${count(problem.occurrences.length)} in all${problem.open !== null ? `, ${count(problem.open)} open now` : ""}: open first, the newest first.`}>
            {problem.occurrences.length ? <Occurrences occurrences={problem.occurrences} /> : <p className="text-sm text-muted-foreground">None kept.</p>}
          </Part>
        ) : null}
        {problem.findings.length ? (
          <Part title="Watcher findings" note="The findings behind those occurrences, as Health shows them.">
            <Findings problem={problem} />
          </Part>
        ) : null}
        {problem.error_hours !== null ? (
          <Part title="Matching errors" note={`What failed in the last ${count(problem.error_hours)} hours, of the kinds its check is about${problem.occurrences.some((entry) => entry.bot) ? ", for its bots" : ""}. Secrets removed.`}>
            {problem.errors.length ? <Errors errors={problem.errors} /> : <p className="text-sm text-muted-foreground">No matching errors in those hours.</p>}
          </Part>
        ) : null}
      </div>
    </div>
  );
}
