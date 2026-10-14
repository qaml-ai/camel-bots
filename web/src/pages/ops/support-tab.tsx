import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { api, type OpsBot, type OpsReport, type OpsUser } from "@/api";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  FAILING, STUCK_KINDS, blockerTiles, count, failingBots, failureReason, filterStuck, flaggedBots, insightRollup, outsideReports, percent, reportKind, riskLabel, riskShort, shortAgo,
  stuckPeople, when, windowStart, type BlockerTile, type FailingRow, type FlaggedRow, type Sort, type StuckRow,
} from "@/lib/ops";
import { cn } from "@/lib/utils";
import { BlockersChart, Stat } from "./charts";
import { Card, Empty, FOCUS, Figure, Hint, OPS_OPTIONS, SectionHead, Table, failedCell, numberCell, opsKey, toolMissing, type ColumnDef, type TableState } from "./parts";

/**
 * Support: who's stuck, and which bots need a look. What blocked outside builders in the last 7 days (the `blockers`
 * tool: budget hits, camel-builder's errors and refusals, issue reports, own apps to fix, bots failing a lot), who it
 * was, each day of the last 14, and the latest reports (`reports`, its one line only); then the bots the profiler
 * flagged (`bot_insights`), the most serious first, those it only couldn't read kept apart. A person opens their row
 * in Usage's Top builders; a bot, Usage's bots table.
 */

/** The window of the figures and tables, and of the chart: UTC days, today's included. ops_events are kept 14 days. */
const BLOCKER_DAYS = 7;
/** Reports are read over rolling days: one more covers the figures' first UTC day, whatever the hour. */
const REPORT_DAYS = BLOCKER_DAYS + 1;
const CHART_DAYS = 14;
/** Rows shown before "Show all". */
const FIRST = 10;
const FIRST_REPORTS = 5;

/** What the tab shows, kept by the page while another tab is open: the stuck people's search and sort, the flagged bots' sort. */
export interface SupportView {
  people: TableState;
  peopleSort: Sort<string>;
  flaggedSort: Sort<string>;
}
export const SUPPORT_VIEW: SupportView = { people: { query: "", team: false }, peopleSort: { key: "last", dir: -1 }, flaggedSort: { key: "serious", dir: -1 } };

/** A name that opens its row in Usage. */
function Link({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={cn("rounded text-left underline decoration-input underline-offset-[3px] hover:text-dc-strong hover:decoration-muted-foreground", FOCUS)}>
      {children}
    </button>
  );
}

/** A short label in a rounded outline; `title` says it in full. */
export function Chip({ children, title, tone }: { children: ReactNode; title?: string; tone?: "bad" }) {
  return (
    <span title={title} className={cn("inline-flex items-center gap-1 rounded-full border px-1.5 text-[11px] leading-[18px] whitespace-nowrap text-foreground", tone === "bad" && "text-dc-red-text")}>
      {children}
    </span>
  );
}

/** A line cut to one, opened in full by a click (again: one line). */
function Clamp({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} title={open ? undefined : text} className={cn("rounded text-left hover:text-dc-strong", !open && "line-clamp-1", FOCUS)}>
      {text}
    </button>
  );
}

function Tile({ tile, label, loading, missing }: { tile: BlockerTile | null; label: string; loading: boolean; missing: boolean }) {
  return (
    <Stat label={label} title={tile?.definition} tone={tile && tile.value && tile.key === "failing" ? "warn" : undefined} sub={tile ? tile.sub : missing ? "Shows once the server is updated" : undefined}>
      {tile ? count(tile.value) : loading ? <Skeleton className="h-8 w-14" /> : "—"}
    </Stat>
  );
}

const TILE_LABELS = ["Hit their daily budget", "camel-builder errors", "Refused by the AI", "Issue reports", "Own apps to fix", "Bots failing a lot"];

export function SupportTab({ users, bots, view, setView, onPerson, onBot }: {
  users: UseQueryResult<OpsUser[]>; bots: UseQueryResult<OpsBot[]>; view: SupportView; setView: Dispatch<SetStateAction<SupportView>>;
  /** Open a person's row in Usage's Top builders; a bot's in its bots table. */
  onPerson: (id: string, team: boolean) => void; onBot: (bot: { id: string; name: string | null; team: boolean }) => void;
}) {
  const insights = useQuery({ queryKey: opsKey("bot_insights"), queryFn: () => api.ops.botInsights(), ...OPS_OPTIONS });
  const blockers = useQuery({ queryKey: opsKey("blockers", BLOCKER_DAYS), queryFn: () => api.ops.blockers(BLOCKER_DAYS), ...OPS_OPTIONS });
  // The chart's days alone: no people, no bots (bot_events) read for it.
  const fortnight = useQuery({ queryKey: opsKey("blocker_days", CHART_DAYS), queryFn: () => api.ops.blockerDays(CHART_DAYS), ...OPS_OPTIONS });
  const reports = useQuery({ queryKey: opsKey("reports", REPORT_DAYS), queryFn: () => api.ops.reports(REPORT_DAYS), ...OPS_OPTIONS });
  const update = (patch: Partial<SupportView>) => setView((prev) => ({ ...prev, ...patch }));

  const failing = blockers.data ? failingBots(blockers.data.bots) : null;
  const tiles = blockers.data ? blockerTiles(blockers.data) : null;
  const stuck = blockers.data ? stuckPeople(blockers.data.rows) : [];
  // The same reports the figure counts: the same UTC days, outside people still here.
  const recent = reports.data && users.data ? outsideReports(reports.data, users.data, windowStart(BLOCKER_DAYS)) : [];
  const flagged = insights.data && bots.data ? flaggedBots(insights.data.rows, bots.data) : null;
  const profiled = insights.data ? insightRollup(insights.data.rows).profiled : 0;
  const chartTotal = fortnight.data?.reduce((sum, day) => sum + day.budget + day.tool_errors + day.turn_errors + day.refusals + day.reports, 0) ?? 0;

  const PEOPLE: ColumnDef<StuckRow>[] = [
    { key: "name", label: "Person", hint: "Click to see their row in Usage", cell: (row) => <Link onClick={() => onPerson(row.id, false)}>{row.name}</Link> },
    {
      key: "happened", label: "What happened", wrap: true, hint: "Each thing that got in their way, with how many times",
      cell: (row) => (
        <span className="inline-flex flex-wrap gap-1">
          {row.what.map((entry) => {
            const kind = STUCK_KINDS.find((candidate) => candidate.key === entry.key)!;
            const app = entry.key === "token" || entry.key === "off";
            return (
              <Chip key={entry.key} title={kind.definition} tone={app ? "bad" : undefined}>
                {kind.label}
                {!app || entry.times > 1 ? <span className="text-dc-faint tabular-nums">{count(entry.times)}</span> : null}
              </Chip>
            );
          })}
        </span>
      ),
    },
    { key: "times", label: "Times", numeric: true, hint: "Budget hits, errors, refusals and reports added up. An app to fix isn't counted: it is how things are now", cell: (row) => numberCell(row.times) },
    {
      key: "last", label: "Last time", hint: "The latest of them; for an app alone, when Discord last refused its token",
      cell: (row) => (row.last ? <span title={when(row.last)}>{shortAgo(row.last)}</span> : <span className="text-dc-faint">not known</span>),
    },
  ];

  const FAILING_COLUMNS: ColumnDef<FailingRow>[] = [
    { key: "name", label: "Bot", hint: "Click to see it in Usage", cell: (row) => <Link onClick={() => onBot({ id: row.id, name: row.name, team: false })}>{row.name ?? "(unnamed)"}</Link> },
    { key: "owner", label: "Owner", hint: "Click to see their row in Usage", cell: (row) => <Link onClick={() => onPerson(row.owner_id, false)}>{row.owner ?? "?"}</Link> },
    { key: "share", label: "Share failed", numeric: true, hint: "Of everything its code ran on in these UTC days", cell: (row) => <span title={`${count(row.failed)} of ${count(row.events)} events`}>{percent(row.share)}</span> },
    { key: "failed", label: "Failed", numeric: true, hint: "Times its code failed in these UTC days", cell: (row) => failedCell(row.failed) },
    {
      key: "problem", label: "Most common problem", wrap: true, hint: "Why most of its failures failed, how many of them that was, and the latest one's first line (secrets and quoted words removed)",
      cell: (row) => (
        <span className="grid gap-0.5">
          <span>
            {failureReason(row.reason)}
            {row.reason_share !== null ? <span className="text-dc-faint"> · {percent(row.reason_share)} of its failures</span> : null}
          </span>
          {row.error ? <span className="font-mono text-[11px] break-words text-muted-foreground">{row.error}</span> : null}
        </span>
      ),
    },
    { key: "last_failed_at", label: "Last failed", cell: (row) => <span title={when(row.last_failed_at)}>{shortAgo(row.last_failed_at)}</span> },
  ];

  const FLAGGED: ColumnDef<FlaggedRow>[] = [
    { key: "name", label: "Bot", hint: "Click to see it in Usage", cell: (row) => <Link onClick={() => onBot({ id: row.id, name: row.name, team: false })}>{row.name ?? "(unnamed)"}</Link> },
    {
      key: "owner", label: "Owner", hint: "Click to see their row in Usage",
      cell: (row) => (row.owner_id ? <Link onClick={() => onPerson(row.owner_id!, false)}>{row.owner ?? "?"}</Link> : (row.owner ?? "?")),
    },
    {
      key: "serious", label: "Why", hint: "Why the profiler flagged it, the most serious first: stealing logins, raid tools and scams",
      cell: (row) => <span className="inline-flex flex-wrap gap-1">{row.risk_reasons.map((reason) => <Chip key={reason} title={riskLabel(reason)}>{riskShort(reason)}</Chip>)}</span>,
    },
    { key: "summary", label: "What it does", fixed: true, wrap: true, hint: "One line the profiler wrote from its live version. Click to read it all", cell: (row) => (row.summary ? <Clamp text={row.summary} /> : <span className="text-dc-faint">—</span>) },
    {
      key: "live_version", label: "Live version", numeric: true, hint: "Its live version, and the one the profiler read when that's older",
      cell: (row) => (
        <>
          v{row.live_version}
          {row.profiled_version !== null && row.profiled_version !== row.live_version ? <span className="block text-[10.5px] text-dc-faint">read v{row.profiled_version}</span> : null}
        </>
      ),
    },
    { key: "profiled_at", label: "Looked at", hint: "When the profiler last read it", cell: (row) => <span title={when(row.profiled_at)}>{shortAgo(row.profiled_at)}</span> },
  ];

  return (
    <div className="grid gap-4">
      <SectionHead title="What blocks builders">Who's stuck, and which bots need a look. Outside users only, the last {BLOCKER_DAYS} UTC days with today's so far.</SectionHead>
      <section aria-label="What blocked builders, last 7 days" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {TILE_LABELS.map((label, index) => (
          <Tile key={label} label={label} tile={tiles?.[index] ?? null} loading={blockers.isPending} missing={toolMissing(blockers.error)} />
        ))}
      </section>
      {tiles ? (
        <details className="-mt-2 text-xs text-muted-foreground">
          <summary className={cn("w-fit cursor-pointer rounded hover:text-foreground", FOCUS)}>What these figures mean</summary>
          <dl className="mt-2 grid max-w-[90ch] grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
            {tiles.map((tile) => (
              <div key={tile.key} className="contents">
                <dt className="text-foreground">{tile.label}</dt>
                <dd>{tile.definition}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}

      <div className="grid items-start gap-4 lg:grid-cols-[3fr_2fr]">
        <Card
          id="people-stuck"
          title="People who got stuck"
          note="Everyone something got in the way of in the last 7 days, the latest first. Click a name to see their row in Usage."
          query={blockers}
          figure={blockers.data ? <Figure value={count(stuck.length)}>{stuck.length === 1 ? "person" : "people"}</Figure> : null}
        >
          <Table
            label="People who got stuck" rows={stuck} columns={PEOPLE} initial={view.peopleSort} sort={[view.peopleSort, (peopleSort) => update({ peopleSort })]}
            state={[view.people, (people) => update({ people })]} filter={(rows, state) => filterStuck(rows, state.query)} search="Search people or what happened" more={FIRST}
            empty={stuck.length ? "Nobody matches." : `Nothing got in anyone's way in the last ${BLOCKER_DAYS} days.`}
          />
        </Card>
        <Card
          title="Blockers per day"
          note={`The last ${CHART_DAYS} UTC days, today's so far the last: budget hits, camel-builder's errors and refusals, and issue reports.`}
          query={fortnight}
          figure={fortnight.data ? <Figure value={count(chartTotal)}>in {CHART_DAYS} days</Figure> : null}
        >
          {fortnight.data ? chartTotal ? <BlockersChart days={fortnight.data} /> : <Empty>Nothing blocked anyone in the last {CHART_DAYS} days.</Empty> : null}
        </Card>
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card
          title="Bots failing a lot"
          note={`Outside bots whose code failed at least ${FAILING.failed} times, and on at least ${percent(FAILING.share)} of everything it ran on, in the same UTC days as the figures. Usage's "Failed, last 7 days" counts the last 7 × 24 hours, so a count can differ a little. Click a bot or its owner to see them in Usage.`}
          query={blockers}
          figure={failing ? <Figure value={count(failing.length)}>failing a lot</Figure> : null}
        >
          {failing && blockers.data ? (
            failing.length ? (
              <>
                <Table label="Bots failing a lot" rows={failing} columns={FAILING_COLUMNS} initial={{ key: "failed", dir: -1 }} more={FIRST} />
                {blockers.data.bots_below ? <Hint>{count(blockers.data.bots_below)} more {blockers.data.bots_below === 1 ? "bot" : "bots"} failed now and then, too little to count here.</Hint> : null}
              </>
            ) : (
              <Empty>
                No outside bot failed a lot in these days.
                {blockers.data.bots_below ? ` ${count(blockers.data.bots_below)} ${blockers.data.bots_below === 1 ? "bot" : "bots"} failed now and then.` : ""}
              </Empty>
            )
          ) : null}
        </Card>
        <Card
          title="Recent issue reports"
          note="What camel-builder reported for people in the same UTC days as the figures, in its own one line. The report's details and the chat stay private."
          query={[reports, users]}
          figure={reports.data ? <Figure value={count(recent.length)}>{recent.length === 1 ? "report" : "reports"}</Figure> : null}
        >
          {recent.length ? <Reports reports={recent} onPerson={onPerson} /> : <Empty>No issue reports from outside users in these days.</Empty>}
        </Card>
      </div>

      <SectionHead title="Bots that need a look">Published bots the profiler thinks may be built to harm. Only the team sees this.</SectionHead>
      <Card
        id="needs-a-look"
        title="Needs a look"
        note="A raid tool, an account stealer, spam or a scam: the most serious first, then the latest looked at. A flag is a reason to look, not proof."
        query={[insights, bots]}
        figure={flagged ? <Figure value={count(flagged.flagged.length)}>flagged · {count(profiled)} looked at</Figure> : null}
      >
        {flagged ? (
          <>
            {flagged.flagged.length ? (
              <Table label="Needs a look" rows={flagged.flagged} columns={FLAGGED} initial={view.flaggedSort} sort={[view.flaggedSort, (flaggedSort) => update({ flaggedSort })]} more={FIRST} />
            ) : profiled ? (
              <Empty>Nothing flagged. The profiler has looked at {count(profiled)} published {profiled === 1 ? "bot" : "bots"} and none needs a look.</Empty>
            ) : (
              <Empty>Nothing flagged yet: the profiler hasn't looked at any published bots so far.</Empty>
            )}
            {flagged.refused.length ? <Refused rows={flagged.refused} /> : null}
          </>
        ) : null}
      </Card>
    </div>
  );
}

/** The latest reports, a few at first: what kind, whose (their row in Usage), its one line, and whether we answered. */
export function Reports({ reports, onPerson }: { reports: OpsReport[]; onPerson: (id: string, team: boolean) => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? reports : reports.slice(0, FIRST_REPORTS);
  return (
    <>
      <ul aria-label="Issue reports" className="grid gap-2">
        {shown.map((report) => (
          <li key={report.id} className="rounded-lg border px-3 py-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <Chip>{reportKind(report.kind)}</Chip>
              {report.user_id ? <Link onClick={() => onPerson(report.user_id!, false)}>{report.user_name ?? "?"}</Link> : <span>Someone who has left</span>}
              <span title={when(report.at)}>{shortAgo(report.at)}</span>
            </div>
            <p className="mt-0.5 text-sm break-words text-foreground">{report.summary}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {report.emailed ? "Emailed to the team" : "Not emailed yet"} · {report.replies ? `${count(report.replies)} ${report.replies === 1 ? "reply" : "replies"} from us` : "No reply yet"}
            </p>
          </li>
        ))}
      </ul>
      {reports.length > FIRST_REPORTS ? (
        <Button variant="grey" size="sm" className="mt-2.5" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${count(reports.length)}`}</Button>
      ) : null}
    </>
  );
}

/** Bots flagged only because the AI reviewer wouldn't read them: one line, opened to the list. No sign of harm by itself. */
function Refused({ rows }: { rows: FlaggedRow[] }) {
  return (
    <details className="mt-3 rounded-lg border border-dashed border-input px-3 py-2 text-xs text-muted-foreground">
      <summary className={cn("w-fit cursor-pointer rounded text-foreground hover:text-dc-strong", FOCUS)}>
        {count(rows.length)} {rows.length === 1 ? "bot" : "bots"} the AI wouldn't read
      </summary>
      <p className="mt-1.5">The AI reviewer declined to read these twice. That alone isn't a sign of harm, so they aren't counted above.</p>
      <ul aria-label="Bots the AI wouldn't read" className="mt-1.5 grid gap-1">
        {rows.map((row) => (
          <li key={row.id} className="text-foreground">
            {row.name ?? "(unnamed)"} <span className="text-muted-foreground">by {row.owner ?? "?"} · v{row.live_version}{row.profiled_at ? ` · looked at ${shortAgo(row.profiled_at)}` : ""}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
