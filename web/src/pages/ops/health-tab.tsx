import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, TriangleAlert } from "lucide-react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { api, type OpsFinding, type OpsHealth, type OpsSpendBot } from "@/api";
import { Skeleton } from "@/components/ui/skeleton";
import { count, shortAgo, spend } from "@/lib/ops";
import { cn } from "@/lib/utils";
import { Meter, Stat } from "./charts";
import { Card, Figure, OPS_OPTIONS, SectionHead, opsKey } from "./parts";
import { SpendSection, type SpendView } from "./spend-section";

/**
 * Health: is the system healthy right now (the watcher's findings, the nodes), and what it costs: AI spend per day by what
 * it went to, who and which bots drive it, the month at its pace against camelRun's cap, and the profiler's own cap.
 */

const FINDINGS_DAYS = 7;

/** The watcher's checks (src/ops/watcher.ts), in plain words. */
const CHECKS: Record<string, string> = {
  bot_failures: "Bot events failing", mass_moderation: "A bot moderating many people at once", missing_permissions: "A bot missing Discord permissions",
  silent_bot: "Bot went quiet", app_status: "Own app needs a fix", app_gateway: "Own app can't connect", app_loop: "Own app keeps reconnecting",
  gateway: "Shared gateway trouble", gateway_missing: "Shared gateway not running",
  inbox_backlog: "Events waiting too long", inbox_retries: "Events retried many times", inbox_dropped: "Events given up on", builder_tool: "camel-builder tool errors",
  builder_turns: "camel-builder replies failed", builder_refusals: "camel-builder blocked by the AI provider", http_5xx: "Server errors",
  funnel_drop: "New user stuck", builder_budget: "Hit the daily builder budget", slow_drain: "Slow handover on a deploy", camelrun_spend: "camelRun spend",
  guild_count: "Shared app nearing Discord's server limit", signin_failures: "Sign-in with Discord failing", signups_quiet: "No sign-ups for a while",
  hidden_channels: "A bot can't see some of its channels", privileged_intents: "Shared app nearing Discord's review line",
};

function HealthTiles({ health }: { health: UseQueryResult<OpsHealth> }) {
  if (health.isError) return null;
  const summary = health.data?.summary;
  const loading = <Skeleton className="h-8 w-16" />;
  const money = summary ? spend(summary.camelrun_spent_usd, summary.camelrun_cap_usd) : null;
  const live = health.data?.rows.filter((node) => node.live).length;
  const gateway = summary ? summary.gateway_closed_24h + summary.gateway_stalled_24h + summary.gateway_fatal_24h : 0;
  return (
    <section aria-label="Health right now" className="grid grid-flow-row-dense grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
      <Stat label="Open findings" tone={summary?.open_findings ? "warn" : undefined} sub={summary ? (summary.open_findings ? "Below, open ones first" : "Nothing wrong right now") : undefined}>
        {summary ? count(summary.open_findings) : loading}
      </Stat>
      <Stat label="camelRun this month" className="col-span-2 lg:col-span-1" sub={money?.cap ? `of ${money.cap} cap${money.share !== null ? ` · ${money.share < 0.01 ? "under 1" : Math.round(money.share * 100)}%` : ""}` : summary ? "No cap known" : undefined}>
        {money ? money.spent : loading}
        {money?.share !== null && money?.share !== undefined ? <Meter share={money.share} label="camelRun spend of this month's cap" /> : null}
      </Stat>
      <Stat label="Nodes live" sub={health.data ? `of ${health.data.rows.length} seen in the last hour` : undefined}>{live !== undefined ? count(live) : loading}</Stat>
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
    </section>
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
    <Stat
      label="Shared app reach" className="col-span-2 sm:col-span-3 lg:col-span-1" tone={share !== null && share >= 0.75 ? "warn" : undefined} sub={parts.length ? parts.join(" · ") : undefined}
      title="People in the servers the shared camel app is in, added up (some are in more than one), against the number at which Discord reviews its access to message text and members."
    >
      {summary ? (users !== null ? `${count(users)} users` : "—") : loading}
      {share !== null ? <Meter share={Math.min(share, 1)} label="Users the camel app reaches, of Discord's privileged-intent review line" /> : null}
    </Stat>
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

function Severity({ finding }: { finding: OpsFinding }) {
  if (finding.state === "resolved")
    return (
      <span className="inline-flex items-center gap-1 text-xs text-dc-green-text">
        <CircleCheck className="size-3.5" />
        Fixed
      </span>
    );
  const critical = finding.severity === "critical";
  const Icon = critical ? CircleAlert : TriangleAlert;
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs", critical ? "text-dc-red-text" : "text-warning")}>
      <Icon className="size-3.5" />
      {critical ? "Critical" : "Warning"}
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
    <ul className="grid max-h-[30rem] gap-2 overflow-auto">
      {findings.map((finding) => (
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

export function HealthTab({ health, spendView, setSpendView, onPerson, onBot }: {
  health: UseQueryResult<OpsHealth>; spendView: SpendView; setSpendView: Dispatch<SetStateAction<SpendView>>;
  onPerson: (id: string, team: boolean) => void; onBot: (bot: OpsSpendBot) => void;
}) {
  const findings = useQuery({ queryKey: opsKey("findings", FINDINGS_DAYS), queryFn: () => api.ops.findings(FINDINGS_DAYS), ...OPS_OPTIONS });
  const insights = useQuery({ queryKey: opsKey("bot_insights"), queryFn: () => api.ops.botInsights(), ...OPS_OPTIONS });
  const profiler = insights.data?.summary;
  const usd = (value: number) => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const open = findings.data?.filter((finding) => finding.state === "open").length ?? 0;
  return (
    <div className="grid gap-4">
      <SectionHead title="Is the system healthy?">Right now, from the ops watcher and the nodes.</SectionHead>
      <HealthTiles health={health} />
      <div className="grid items-start gap-4 lg:grid-cols-[3fr_2fr]">
        <Card
          title="Watcher findings"
          note={`What the ops watcher found wrong: open ones first, then ones fixed in the last ${FINDINGS_DAYS} days. Platform faults are emailed as they open; the rest are in the daily digest.`}
          query={findings}
          figure={findings.data ? <Figure value={count(open)}>open · {count(findings.data.length - open)} fixed</Figure> : null}
        >
          {findings.data ? <Findings findings={findings.data} /> : null}
        </Card>
        <Card
          title="Nodes"
          note="Each node seen in the last hour, the release it runs and the bots it holds."
          query={health}
          figure={health.data ? <Figure value={count(health.data.rows.filter((node) => node.live).length)}>live</Figure> : null}
        >
          {health.data ? <Nodes health={health.data} /> : null}
        </Card>
      </div>

      <SpendSection view={spendView} setView={setSpendView} onPerson={onPerson} onBot={onBot} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="Bot profiler"
          note="What the profiler that reads published bots (for Usage's kinds, crowds and features) spent this month on its AI. It stops for the month at its cap."
          query={insights}
        >
          {profiler ? (
            <div>
              <div className="text-2xl font-semibold text-dc-strong tabular-nums">{usd(profiler.spent_usd)}</div>
              {profiler.cap_usd ? <Meter share={profiler.spent_usd / profiler.cap_usd} label="Bot profiler spend of this month's cap" /> : null}
              <div className="mt-1 text-xs text-muted-foreground tabular-nums">
                of {usd(profiler.cap_usd)} cap{profiler.cap_usd ? ` · ${profiler.spent_usd / profiler.cap_usd < 0.01 ? "under 1" : Math.round((profiler.spent_usd / profiler.cap_usd) * 100)}%` : ""}
                {profiler.month ? ` · ${new Date(`${profiler.month}-01T00:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}` : ""}
              </div>
            </div>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
