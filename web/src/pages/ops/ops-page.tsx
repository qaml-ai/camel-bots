import { useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, CircleAlert, CircleCheck, RefreshCw, TriangleAlert } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { api, ApiError, type OpsBot, type OpsFinding, type OpsHealth } from "@/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  ACTIVITY_RANGES, activity, count, filterBots, filterUsers, funnel, kpis, nextSort, shortAgo, signupsByDay, sortRows, spend, takeaway, untracked7d, userRows, when,
  type ActivityRangeKey, type Sort, type UserRow,
} from "@/lib/ops";
import { useTabIdentity, type TabIdentity } from "@/lib/use-tab-identity";
import { cn } from "@/lib/utils";
import { ActivityChart, FunnelChart, Meter, SignupsChart, Stat } from "./charts";
import { NotAllowed } from "./not-allowed";

/**
 * The team's dashboard (`/ops`): how camelBots is used, and how it is doing, from the same rows as /ops/mcp's tools
 * (GET /api/ops/:tool), for the team only (OPS_MCP_USERS). Not in the app's navigation: its address, or the account
 * menu for the team. Outside users are everyone but the team's accounts.
 */

const SIGNUP_RANGES = [30, 90] as const;
const FINDINGS_DAYS = 7;

const opsKey = (tool: string, arg?: number | string) => ["ops", tool, arg ?? null] as const;
/** Kept a minute; not retried on 403 (the main client retries only 5xx). */
const OPTIONS = { staleTime: 60_000 } as const;

const forbidden = (query: UseQueryResult) => query.error instanceof ApiError && query.error.status === 403;
/** Kept open in a tab: an amber icon, and "Ops" first so a narrow tab still shows it. */
const OPS_TAB: TabIdentity = { title: "Ops · Camel", svg: "/favicon-ops.svg", png: "/favicon-32-ops.png" };

export function OpsPage() {
  const client = useQueryClient();
  const [signupDays, setSignupDays] = useState<number>(30);
  const [activityRange, setActivityRange] = useState<ActivityRangeKey>("7d");
  // What bots saw but didn't act on (messages they didn't answer, schedules that posted nothing): hidden unless asked for.
  const [showHeard, setShowHeard] = useState(false);
  const { range } = ACTIVITY_RANGES.find((entry) => entry.key === activityRange)!;
  const [users, bots, health, findings] = useQueries({
    queries: [
      { queryKey: opsKey("users"), queryFn: () => api.ops.users(), ...OPTIONS },
      { queryKey: opsKey("bots"), queryFn: () => api.ops.bots(), ...OPTIONS },
      { queryKey: opsKey("health"), queryFn: () => api.ops.health(), ...OPTIONS },
      { queryKey: opsKey("findings", FINDINGS_DAYS), queryFn: () => api.ops.findings(FINDINGS_DAYS), ...OPTIONS },
    ],
  });
  const signups = useQuery({ queryKey: opsKey("signups_daily", signupDays), queryFn: () => api.ops.signupsDaily(signupDays), ...OPTIONS });
  const events = useQuery({ queryKey: opsKey("events_hourly", activityRange), queryFn: () => api.ops.eventsHourly(range), ...OPTIONS });
  const all = [users, bots, health, findings, signups, events];
  const allowed = !all.some(forbidden);
  // Only the dashboard itself: the "not allowed" page keeps the app's icon and title.
  useTabIdentity(allowed ? OPS_TAB : null);
  // Taken off the list since the page opened: nothing more shows.
  if (!allowed) return <NotAllowed />;
  const updated = Math.max(...all.map((query) => query.dataUpdatedAt));
  const fetching = all.some((query) => query.isFetching);

  const figures = users.data && bots.data ? kpis(users.data, bots.data) : null;
  const used = events.data ? activity(events.data, range) : null;
  const untracked = bots.data ? untracked7d(bots.data) : 0;
  return (
    <main className="mx-auto grid w-full max-w-6xl gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link to="/" className="text-xs text-muted-foreground hover:text-foreground hover:underline">Camel</Link>
          <h1 className="text-2xl font-semibold text-dc-strong">camelBots usage</h1>
          <p className="mt-1 max-w-[70ch] text-sm text-muted-foreground" aria-live="polite">
            {figures ? takeaway(figures) : users.isError || bots.isError ? "Failed to load" : <Skeleton className="h-4 w-80 max-w-full" />}
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {updated ? <span>Updated {new Date(updated).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span> : null}
          <Button variant="grey" size="sm" disabled={fetching} onClick={() => void client.invalidateQueries({ queryKey: ["ops"] })}>
            <RefreshCw className={cn(fetching && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </header>

      <section aria-label="Headline figures, outside users" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {(
          [
            ["Outside sign-ups", figures?.signups],
            ["Built a bot", figures?.built],
            ["Published a bot", figures?.published],
            ["Bots used, last 7 days", figures?.activeBots],
            ["Times used, last 7 days", figures?.events],
            ["Own apps needing a token", figures?.needsToken],
          ] as const
        ).map(([label, value], index) => (
          <Stat key={label} label={label} tone={index === 5 && value ? "warn" : undefined}>
            {value !== undefined ? count(value) : users.isError || bots.isError ? "—" : <Skeleton className="h-8 w-14" />}
          </Stat>
        ))}
      </section>
      {untracked ? (
        <p className="-mt-2 text-xs text-muted-foreground">
          This week's usage leaves out {count(untracked)} older events: they came before we kept track of whether bots acted on them. They drop out of
          the count within a week.
        </p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="Where outside users drop off"
          note={`Each step counts users who reached it. "Bot in use" means one of their bots did something in the last 7 days: answered a command or button, responded to a message, posted on schedule, or worked quietly.`}
          query={users}
        >
          {users.data ? <FunnelChart steps={funnel(users.data)} /> : null}
        </Card>
        <Card
          title="Sign-ups by day"
          note={`Outside users only, by where they came from (UTC days). "discord-page" is camelai.com/discord.`}
          query={signups}
          tools={<Choice label="Sign-ups range" options={SIGNUP_RANGES.map((days) => ({ value: days, label: `${days} days` }))} value={signupDays} onChange={setSignupDays} />}
        >
          {signups.data ? <SignupsChart data={signupsByDay(signups.data, signupDays)} /> : null}
        </Card>
      </div>

      <Card
        title="Bot activity"
        note={`Events where outside users' bots did something, per ${range.by === "day" ? "day (UTC days)" : "hour (your time)"}: answered a command or button, responded to a message, posted on schedule, or worked quietly (saved data, called an outside service or used AI without posting). Failed events on top, in red. Events bots saw but didn't act on are hidden unless you turn them on.`}
        query={events}
        tools={
          <div className="flex flex-wrap items-center gap-3">
            <label htmlFor="activity-heard" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Switch id="activity-heard" checked={showHeard} onCheckedChange={setShowHeard} />
              Show events bots saw but didn't act on
            </label>
            <Choice label="Activity range" options={ACTIVITY_RANGES.map((entry) => ({ value: entry.key, label: entry.label }))} value={activityRange} onChange={setActivityRange} />
          </div>
        }
      >
        {used ? (
          <>
            <ActivityChart data={used} by={range.by} heard={showHeard} />
            {used.untracked ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {count(used.untracked)} older events aren't shown: they came before we tracked whether bots acted on them.
              </p>
            ) : null}
          </>
        ) : null}
      </Card>

      <section aria-labelledby="health-heading" className="grid gap-3">
        <h2 id="health-heading" className="text-base font-semibold text-dc-strong">Health</h2>
        <HealthTiles health={health} />
        <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
          <Card title="Watcher findings" note={`What the ops watcher found wrong: open ones, and ones resolved in the last ${FINDINGS_DAYS} days. Platform faults are emailed as they open; the rest are in the daily digest.`} query={findings}>
            {findings.data ? <Findings findings={findings.data} /> : null}
          </Card>
          <Card title="Nodes" note="Each node seen in the last hour, the release it runs and the bots it holds." query={health}>
            {health.data ? <Nodes health={health.data} /> : null}
          </Card>
        </div>
      </section>

      <Card
        title="Who is doing what"
        note={`One row per account. "Used" counts the times their bots did something in the last 7 days, and "People reached" the distinct Discord users who saw them do something.`}
        query={users}
      >
        {users.data ? <UsersTable rows={userRows(users.data)} /> : null}
      </Card>
      <Card title="Bots" note={`Every bot, newest first. "Runs on" is the shared camel app or the owner's own Discord app.`} query={bots}>
        {bots.data ? <BotsTable rows={bots.data} /> : null}
      </Card>
    </main>
  );
}

function Card({ title, note, query, tools, children }: { title: string; note: string; query: UseQueryResult; tools?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="text-[15px] font-semibold text-dc-strong">{title}</h2>
        {tools}
      </div>
      <p className="mt-0.5 mb-3 text-xs text-muted-foreground">{note}</p>
      {query.isError ? (
        <div role="alert" className="flex min-h-28 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <CircleAlert className="size-4 text-dc-red-text" />
            Failed to load
          </span>
          <Button variant="grey" size="sm" onClick={() => void query.refetch()}>Try again</Button>
        </div>
      ) : query.isPending ? (
        <Skeleton aria-busy="true" aria-label="Loading" className="h-40 w-full" />
      ) : (
        children
      )}
    </section>
  );
}

/** A few buttons of which one is on (a range). */
function Choice<T extends number | string>({ label, options, value, onChange }: { label: string; options: Array<{ value: T; label: string }>; value: T; onChange: (value: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex rounded-md border border-input p-0.5 text-xs">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className="rounded px-2 py-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-secondary aria-pressed:text-dc-strong"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function HealthTiles({ health }: { health: UseQueryResult<OpsHealth> }) {
  if (health.isError) return null;
  const summary = health.data?.summary;
  const loading = <Skeleton className="h-8 w-16" />;
  const money = summary ? spend(summary.camelrun_spent_usd, summary.camelrun_cap_usd) : null;
  const live = health.data?.rows.filter((node) => node.live).length;
  const gateway = summary ? summary.gateway_closed_24h + summary.gateway_stalled_24h + summary.gateway_fatal_24h : 0;
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
      <Stat label="Open findings" tone={summary?.open_findings ? "warn" : undefined}>{summary ? count(summary.open_findings) : loading}</Stat>
      <Stat label="camelRun this month" sub={money?.cap ? `of ${money.cap} cap` : summary ? "No cap known" : undefined}>
        {money ? money.spent : loading}
        {money?.share !== null && money?.share !== undefined ? <Meter share={money.share} label="camelRun spend of this month's cap" /> : null}
      </Stat>
      <Stat label="Nodes live" sub={health.data ? `${health.data.rows.length} seen in the last hour` : undefined}>{live !== undefined ? count(live) : loading}</Stat>
      <Stat label="Last deploy" sub={summary?.last_deploy ? shortAgo(summary.last_deploy.at) : undefined}>
        {summary ? <span className="font-mono text-lg">{summary.last_deploy?.sha?.slice(0, 7) ?? "—"}</span> : loading}
      </Stat>
      <Stat
        label="Shared gateway, 24 h"
        tone={summary?.gateway_fatal_24h ? "bad" : gateway ? "warn" : undefined}
        sub={summary ? `${summary.gateway_closed_24h} closed · ${summary.gateway_stalled_24h} stalled · ${summary.gateway_fatal_24h} fatal${summary.guilds !== null ? ` · ${count(summary.guilds)} servers` : ""}` : undefined}
      >
        {summary ? `${count(gateway)} ${gateway === 1 ? "issue" : "issues"}` : loading}
      </Stat>
      <ReachTile summary={summary} loading={loading} />
    </div>
  );
}

/**
 * The shared app's reach: its servers' members summed (an upper bound of its users), against the line from which
 * Discord reviews its Message Content and Server Members access.
 */
function ReachTile({ summary, loading }: { summary: OpsHealth["summary"] | undefined; loading: ReactNode }) {
  const users = summary?.reachable_users ?? null;
  const review = summary?.privileged_review_at ?? null;
  const share = users !== null && review ? users / review : null;
  const parts = summary
    ? [summary.guilds !== null ? `${count(summary.guilds)} servers` : null, review ? `review at ${count(review)}` : null, summary.user_installs != null ? `${count(summary.user_installs)} user installs` : null].filter(Boolean)
    : [];
  return (
    <Stat label="Shared app reach" tone={share !== null && share >= 0.75 ? "warn" : undefined} sub={parts.length ? parts.join(" · ") : undefined}>
      {summary ? (users !== null ? `${count(users)} users` : "—") : loading}
      {share !== null ? <Meter share={Math.min(share, 1)} label="Users the camel app reaches, of Discord's privileged-intent review line" /> : null}
    </Stat>
  );
}

function Severity({ finding }: { finding: OpsFinding }) {
  if (finding.state === "resolved")
    return (
      <span className="inline-flex items-center gap-1 text-xs text-success">
        <CircleCheck className="size-3.5" />
        resolved
      </span>
    );
  const critical = finding.severity === "critical";
  const Icon = critical ? CircleAlert : TriangleAlert;
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs", critical ? "text-dc-red-text" : "text-warning")}>
      <Icon className="size-3.5" />
      {finding.severity}
    </span>
  );
}

/** The watcher's classes (src/ops/watcher.ts CHECK_CLASS): who hears of a finding. */
const CLASS_LABELS: Record<string, string> = { platform_fault: "platform fault", user_fault: "user fault", product_signal: "product signal", quiet: "quiet" };

function FindingClass({ finding }: { finding: OpsFinding }) {
  return (
    <span className={cn("rounded-full border px-1.5 text-[11px] leading-4", finding.class === "platform_fault" ? "border-dc-red-text/40 text-dc-red-text" : "text-muted-foreground")}>
      {CLASS_LABELS[finding.class] ?? finding.class}
    </span>
  );
}

function Findings({ findings }: { findings: OpsFinding[] }) {
  if (!findings.length)
    return (
      <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <CircleCheck className="size-4 text-success" />
        Nothing found in the last {FINDINGS_DAYS} days.
      </p>
    );
  return (
    <ul className="grid gap-2">
      {findings.map((finding) => (
        <li key={finding.id} className={cn("rounded-lg border px-3 py-2", finding.state === "resolved" && "opacity-70")}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <Severity finding={finding} />
            <span className="font-mono text-xs text-muted-foreground">{finding.check}</span>
            <FindingClass finding={finding} />
          </div>
          <p className="mt-0.5 text-sm break-words text-foreground">{finding.summary}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Opened {shortAgo(finding.opened_at)}
            {finding.state === "resolved" ? `, resolved ${shortAgo(finding.resolved_at)}` : `, last seen ${shortAgo(finding.last_seen_at)}`}
            {finding.emailed ? " · emailed" : ""}
          </p>
        </li>
      ))}
    </ul>
  );
}

function Nodes({ health }: { health: OpsHealth }) {
  if (!health.rows.length) return <p className="text-sm text-muted-foreground">No node seen in the last hour.</p>;
  return (
    <ul className="grid gap-2">
      {health.rows.map((node) => (
        <li key={node.node} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-lg border px-3 py-2 text-sm">
          <span className="flex min-w-0 items-center gap-1.5">
            {node.live ? <CircleCheck className="size-3.5 shrink-0 text-success" /> : <CircleAlert className="size-3.5 shrink-0 text-dc-red-text" />}
            <span className="truncate font-medium text-foreground">{node.node}</span>
            <span className="text-xs text-muted-foreground">{node.live ? "live" : "gone"}</span>
          </span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {count(node.bots)} bots · <span className="font-mono">{node.sha?.slice(0, 7) ?? "?"}</span>
            {node.started_at ? ` since ${shortAgo(node.started_at)}` : ""}
            {node.gateway ? ` · gateway ${node.gateway}` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

interface ColumnDef<T> {
  key: string;
  label: string;
  numeric?: boolean;
  /** Hidden on phones. */
  wide?: boolean;
  cell: (row: T) => ReactNode;
}

function Pill({ children, tone }: { children: ReactNode; tone?: "ok" | "bad" | "team" }) {
  return (
    <span className={cn("mr-1 mb-0.5 inline-block rounded-full border px-1.5 text-[11px] whitespace-nowrap", tone === "ok" && "text-success", tone === "bad" && "text-dc-red-text", tone === "team" && "text-muted-foreground")}>
      {children}
    </span>
  );
}
const appTone = (status: string) => (status === "needs_token" || status === "disabled" ? "bad" : status === "ready" ? "ok" : undefined);
const failedCell = (value: number) => <span className={cn(value && "text-dc-red-text")}>{count(value)}</span>;

/** A table with search, a "team's too" switch, and sorting by any column; it scrolls inside its card. */
function Table<T extends { id: string }>(props: {
  label: string; rows: T[]; columns: ColumnDef<T>[]; initial: Sort<string>; search: string; teamLabel: string; filter: (rows: T[], query: string, team: boolean) => T[];
}) {
  const [query, setQuery] = useState("");
  const [team, setTeam] = useState(false);
  const [sort, setSort] = useState<Sort<string>>(props.initial);
  const shown = useMemo(() => sortRows(props.filter(props.rows, query, team), sort), [props, query, team, sort]);
  const switchId = `${props.label}-team`;
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={props.search} aria-label={props.search} className="h-8 max-w-xs min-w-0 flex-1 basis-48 text-sm" />
        <label htmlFor={switchId} className="flex items-center gap-2 text-xs text-muted-foreground">
          <Switch id={switchId} checked={team} onCheckedChange={setTeam} />
          {props.teamLabel}
        </label>
        <span className="text-xs text-muted-foreground tabular-nums">{count(shown.length)} shown</span>
      </div>
      <div className="max-h-[30rem] overflow-auto rounded-lg border">
        <table aria-label={props.label} className="w-full border-collapse text-xs tabular-nums">
          <thead>
            <tr>
              {props.columns.map((column) => {
                const active = sort.key === column.key;
                return (
                  <th
                    key={column.key}
                    aria-sort={active ? (sort.dir > 0 ? "ascending" : "descending") : "none"}
                    className={cn("sticky top-0 z-[1] border-b bg-card px-2 py-1.5 font-medium whitespace-nowrap text-muted-foreground", column.numeric ? "text-right" : "text-left", column.wide && "max-sm:hidden")}
                  >
                    <button type="button" onClick={() => setSort(nextSort(sort, column.key))} className="inline-flex items-center gap-0.5 rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                      {column.label}
                      {active ? sort.dir > 0 ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" /> : null}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => (
              <tr key={row.id} className="border-b last:border-b-0 hover:bg-dc-hover">
                {props.columns.map((column) => (
                  <td key={column.key} className={cn("px-2 py-1.5 align-top text-foreground", column.numeric && "text-right", column.wide && "max-sm:hidden")}>{column.cell(row)}</td>
                ))}
              </tr>
            ))}
            {!shown.length ? (
              <tr>
                <td colSpan={props.columns.length} className="px-2 py-6 text-center text-muted-foreground">Nothing matches.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </>
  );
}

const USER_COLUMNS: ColumnDef<UserRow>[] = [
  { key: "name", label: "User", cell: (row) => <>{row.name}{row.team ? <> <Pill tone="team">team</Pill></> : null}</> },
  { key: "joined", label: "Joined", cell: (row) => <span className="whitespace-nowrap">{when(row.joined)}</span> },
  { key: "ref", label: "Came from", wide: true, cell: (row) => row.ref || "direct" },
  { key: "bots", label: "Bots", numeric: true, cell: (row) => count(row.bots) },
  { key: "live_bots", label: "Live", numeric: true, cell: (row) => count(row.live_bots) },
  { key: "events_7d", label: "Used 7d", numeric: true, cell: (row) => count(row.events_7d) },
  { key: "failed_7d", label: "Failed 7d", numeric: true, cell: (row) => failedCell(row.failed_7d) },
  { key: "people_reached_7d", label: "People reached", numeric: true, cell: (row) => count(row.people_reached_7d) },
  { key: "last_bot_event", label: "Last bot activity", wide: true, cell: (row) => shortAgo(row.last_bot_event) },
  { key: "own_apps", label: "Own Discord apps", wide: true, cell: (row) => row.apps.map((app) => <Pill key={app.name} tone={appTone(app.status)}>{`${app.name} (${app.status})`}</Pill>) },
];

function UsersTable({ rows }: { rows: UserRow[] }) {
  return <Table label="Accounts" rows={rows} columns={USER_COLUMNS} initial={{ key: "joined", dir: -1 }} search="Search users or apps" teamLabel="Show team accounts" filter={filterUsers} />;
}

const BOT_COLUMNS: ColumnDef<OpsBot>[] = [
  {
    key: "name", label: "Bot",
    cell: (row) => <>{row.name ? row.name : <span className="text-muted-foreground">(unnamed draft)</span>}{row.paused ? <> <Pill tone="bad">paused</Pill></> : null}</>,
  },
  { key: "owner", label: "Owner", cell: (row) => <>{row.owner}{row.team ? <> <Pill tone="team">team</Pill></> : null}</> },
  { key: "published", label: "Published", wide: true, cell: (row) => (row.published ? `v${row.live_version}, ${shortAgo(row.published)}` : "draft") },
  { key: "runs_on", label: "Runs on", wide: true, cell: (row) => <Pill>{row.runs_on}</Pill> },
  { key: "servers", label: "Servers", numeric: true, cell: (row) => count(row.servers) },
  { key: "events_7d", label: "Used 7d", numeric: true, cell: (row) => count(row.events_7d) },
  { key: "failed_7d", label: "Failed 7d", numeric: true, cell: (row) => failedCell(row.failed_7d) },
  { key: "people_reached_7d", label: "People reached", numeric: true, cell: (row) => count(row.people_reached_7d) },
  { key: "last_event", label: "Last event", wide: true, cell: (row) => shortAgo(row.last_event) },
];

function BotsTable({ rows }: { rows: OpsBot[] }) {
  return <Table label="Bots" rows={rows} columns={BOT_COLUMNS} initial={{ key: "created", dir: -1 }} search="Search bots or owners" teamLabel="Show team bots" filter={filterBots} />;
}
