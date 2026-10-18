import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { api, type OpsBot, type OpsDay, type OpsUser } from "@/api";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ACTIVITY_RANGES, activity, cohortGrid, count, dailySeries, duration, firstLive, funnel, growthTiles, lastUntrackedDay, signupsByDay, untracked7d,
  type ActivityRangeKey, type GrowthTile,
} from "@/lib/ops";
import { cn } from "@/lib/utils";
import { ActivityChart, CohortTable, DailyChart, FunnelChart, SignupsChart, Stat } from "./charts";
import { Card, Choice, Empty, FOCUS, Figure, Hint, OPS_OPTIONS, SectionHead, Toggle, opsKey } from "./parts";

/**
 * Growth: are we growing? Outside users' headline figures with their week against the one before, the days' trends,
 * Bot activity, where people drop off and how fast they publish, and whether they come back.
 */

const DAY_RANGES = [7, 30, 90] as const;
/** daily is read once, 90 days: every range, and the tiles' two weeks. */
const DAILY_DAYS = 90;
const COHORT_WEEKS = 12;

const short = (value: number) => (value < 10 && !Number.isInteger(value) ? (Math.round(value * 10) / 10).toLocaleString("en-US") : count(Math.round(value)));

/** A tile's week: this week's figure, then its change against the 7 days before. */
function TileWeek({ tile, daily }: { tile: GrowthTile; daily: UseQueryResult<OpsDay[]> }) {
  if (daily.isPending) return <Skeleton className="mt-1 h-3 w-24" />;
  const change = tile.change;
  if (!change) return <span className="text-dc-faint">No count by day</span>;
  const lead = tile.how === "sum" ? `${count(change.now)} ${tile.noun}, last 7 full days` : `${short(change.now)} ${tile.noun}, last 7 full days`;
  let delta = null;
  if (change.before === null) delta = <span className="text-dc-faint">Nothing to compare with yet</span>;
  else if (!change.comparable) delta = <span className="text-dc-faint">Can't compare with the 7 days before yet</span>;
  else {
    const diff = tile.how === "sum" ? change.now - change.before : Math.round((change.now - change.before) * 10) / 10;
    const Icon = diff > 0 ? ArrowUp : diff < 0 ? ArrowDown : null;
    delta = (
      <span>
        <span className={cn("inline-flex items-center gap-0.5 font-semibold tabular-nums", diff > 0 ? "text-dc-green-text" : "text-foreground")}>
          {Icon ? <Icon aria-hidden className="size-3" /> : null}
          {diff > 0 ? "+" : diff < 0 ? "−" : "±"}
          {short(Math.abs(diff))}
        </span>{" "}
        vs the 7 days before
      </span>
    );
  }
  return (
    <>
      <span className="block">{lead}</span>
      <span className="block">{delta}</span>
    </>
  );
}

/** What the tab shows, kept by the page while another tab is open: the days shown, Bot activity's range and switch. */
export interface GrowthView {
  range: number;
  activity: ActivityRangeKey;
  /** What bots saw but didn't act on (messages they didn't answer, schedules that posted nothing): hidden unless asked for. */
  heard: boolean;
}
export const GROWTH_VIEW: GrowthView = { range: 30, activity: "7d", heard: false };

/** A day's average over a series, today (still going) left out when there are other days. */
const perDay = (values: number[]) => {
  const full = values.length > 1 ? values.slice(0, -1) : values;
  return full.reduce((sum, value) => sum + value, 0) / Math.max(1, full.length);
};

export function GrowthTab({ users, bots, view, setView }: {
  users: UseQueryResult<OpsUser[]>; bots: UseQueryResult<OpsBot[]>; view: GrowthView; setView: Dispatch<SetStateAction<GrowthView>>;
}) {
  const { range, activity: activityRange, heard: showHeard } = view;
  const setRange = (range: number) => setView((prev) => ({ ...prev, range }));
  const setActivityRange = (activity: ActivityRangeKey) => setView((prev) => ({ ...prev, activity }));
  const setShowHeard = (heard: boolean) => setView((prev) => ({ ...prev, heard }));
  const { range: hours } = ACTIVITY_RANGES.find((entry) => entry.key === activityRange)!;
  const daily = useQuery({ queryKey: opsKey("daily", DAILY_DAYS), queryFn: () => api.ops.daily(DAILY_DAYS), ...OPS_OPTIONS });
  const signups = useQuery({ queryKey: opsKey("signups_daily", range), queryFn: () => api.ops.signupsDaily(range), ...OPS_OPTIONS });
  const events = useQuery({ queryKey: opsKey("events_hourly", activityRange), queryFn: () => api.ops.eventsHourly(hours), ...OPS_OPTIONS });
  const cohorts = useQuery({ queryKey: opsKey("cohorts", COHORT_WEEKS), queryFn: () => api.ops.cohorts(COHORT_WEEKS), ...OPS_OPTIONS });

  const tiles = users.data && bots.data ? growthTiles(users.data, bots.data, daily.data) : null;
  const untracked = bots.data ? untracked7d(bots.data) : 0;
  const used = events.data ? activity(events.data, hours) : null;
  // Quiet use is one of the chart's groups (once): the note names it when the range has some.
  const quiet = !!used?.groups.includes("quiet");
  const live = users.data ? firstLive(users.data) : null;
  const grid = cohorts.data ? cohortGrid(cohorts.data) : null;
  const days = daily.data ?? [];
  const untrackedTill = daily.data ? lastUntrackedDay(days.slice(-range)) : null;
  const trends: Array<{ title: string; note: string; name: string; value: (day: OpsDay) => number; perDay?: boolean; tracked?: boolean }> = [
    { title: "Bots created", note: "New bots each day, drafts included.", name: "Bots created", value: (day) => day.bots_created },
    { title: "Bots that went live", note: "Bots published for the first time that day.", name: "First went live", value: (day) => day.bots_first_live },
    { title: "Versions published", note: "Every release that day: first ones and updates.", name: "Versions", value: (day) => day.versions_published },
    { title: "Active builders", note: "People who messaged camel-builder that day.", name: "Builders", value: (day) => day.builders_active, perDay: true },
    {
      title: "Messages to camel-builder", note: "What people sent camel-builder that day: on the web, in Discord DMs and from the ChatGPT app.", name: "Messages",
      value: (day) => day.builder_messages,
    },
    {
      title: "Bots used", note: "Outside bots used at least once that day: a command or button, or something they did with a message, schedule or join, quietly too.", name: "Bots used",
      value: (day) => day.bots_active, perDay: true, tracked: true,
    },
    {
      title: "People reached", note: "Different Discord users who saw outside bots do something that day. Quiet work (saved data, called an outside service or used AI without posting) reaches nobody.", name: "People reached", value: (day) => day.people_reached ?? 0, perDay: true,
      tracked: true,
    },
  ];
  const signupDays = signups.data ? signupsByDay(signups.data, range) : null;

  return (
    <div className="grid gap-4">
      <SectionHead title="Are we growing?">Outside users only: our own accounts are left out.</SectionHead>
      <section aria-label="Headline figures, outside users" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {(tiles ?? growthTiles([], [], undefined)).map((tile) => (
          <Stat key={tile.key} label={tile.label} title={tile.definition} sub={tiles ? <TileWeek tile={tile} daily={daily} /> : undefined}>
            {tiles ? (tile.value === null ? "—" : count(tile.value)) : users.isError || bots.isError ? "—" : <Skeleton className="h-8 w-14" />}
          </Stat>
        ))}
      </section>
      {/* The figures' definitions, reachable without a hover: closed until asked for. */}
      <details className="-mt-2 text-xs text-muted-foreground">
        <summary className={cn("w-fit cursor-pointer rounded hover:text-foreground", FOCUS)}>What these figures mean</summary>
        <dl className="mt-2 grid max-w-[90ch] grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
          {(tiles ?? growthTiles([], [], undefined)).map((tile) => (
            <div key={tile.key} className="contents">
              <dt className="text-foreground">{tile.label}</dt>
              <dd>{tile.definition}</dd>
            </div>
          ))}
        </dl>
      </details>
      {untracked ? (
        <p className="-mt-2 text-xs text-muted-foreground">
          This week's usage leaves out {count(untracked)} older events: they came before we kept track of whether bots acted on them. They drop out of
          the count within a week.
        </p>
      ) : null}

      <SectionHead
        title="Day by day"
        tools={<Choice label="Days shown" options={DAY_RANGES.map((days) => ({ value: days, label: `${days} days` }))} value={range} onChange={setRange} />}
      >
        By UTC day, outside users only. Today is still going.
      </SectionHead>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="Sign-ups, by where they came from"
          note={`"Discord page" is camelai.com/discord. "Direct" means no link tag.`}
          query={signups}
          figure={signupDays ? <Figure value={count(signupDays.total)}>in {range} days</Figure> : null}
        >
          {signupDays ? <SignupsChart data={signupDays} /> : null}
        </Card>
        {trends.map((trend) => {
          const series = dailySeries(days, range, trend.value);
          return (
            <Card
              key={trend.title}
              title={trend.title}
              note={trend.note}
              query={daily}
              figure={daily.data ? (trend.perDay ? <Figure value={short(perDay(series.values))}>a day on average</Figure> : <Figure value={count(series.total)}>in {range} days</Figure>) : null}
            >
              <DailyChart days={series.days} values={series.values} name={trend.name} label={`${trend.title} per day, the last ${range} days`} />
              {trend.tracked && untrackedTill ? (
                <Hint>Up to {new Date(`${untrackedTill}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}, only commands and buttons count: we didn't yet record whether bots acted on other events.</Hint>
              ) : null}
            </Card>
          );
        })}
      </div>

      <Card
        title="Bot activity"
        note={`Events where outside users' bots did something, per ${hours.by === "day" ? "day (UTC days)" : "hour (your time)"}: answered a command or button, responded to a message, posted on schedule${quiet ? ", or worked quietly (saved data, called an outside service or used AI without posting)" : ""}. Failed events on top, in red. Events bots saw but didn't act on are hidden unless you turn them on.`}
        query={events}
        tools={
          <div className="flex flex-wrap items-center gap-3">
            <Toggle id="activity-heard" label="Show events bots saw but didn't act on" checked={showHeard} onChange={setShowHeard} />
            <Choice label="Activity range" options={ACTIVITY_RANGES.map((entry) => ({ value: entry.key, label: entry.label }))} value={activityRange} onChange={setActivityRange} />
          </div>
        }
      >
        {used ? (
          <>
            <ActivityChart data={used} by={hours.by} heard={showHeard} />
            {used.untracked ? <Hint>{count(used.untracked)} older events aren't shown: they came before we tracked whether bots acted on them.</Hint> : null}
          </>
        ) : null}
      </Card>

      <SectionHead title="From sign-up to a bot in use">Where people stop, and how fast they get there.</SectionHead>
      <div className="grid items-start gap-4 lg:grid-cols-[2fr_1fr]">
        <Card
          title="Where people drop off"
          note={`Each step counts outside users who reached it. "Bot in use" means one of their bots did something in the last 7 days: answered a command or button, responded to a message, posted on schedule, or worked quietly.`}
          query={users}
        >
          {users.data ? <FunnelChart steps={funnel(users.data)} /> : null}
        </Card>
        <Stat
          label="Median time from sign-up to first live bot"
          title="For each outside person who published, the time from signing up to their first bot going live. Half were faster than this."
          sub={
            live?.median != null
              ? `Half of the ${count(live.people)} ${live.people === 1 ? "person" : "people"} who ever published got their first bot live faster than this (the funnel's Published counts those with a bot live now).`
              : live && !live.known ? "Shows once the dashboard's server says when each first bot went live." : live ? "Nobody outside the team has published a bot yet." : undefined
          }
        >
          {live?.median != null ? (
            <>
              {duration(live.median).value} <small className="text-sm font-medium text-muted-foreground">{duration(live.median).unit}</small>
            </>
          ) : users.isPending ? <Skeleton className="h-8 w-20" /> : "—"}
        </Stat>
      </div>

      <Card
        title="Do builders come back?"
        note="Outside people grouped by the week they signed up (weeks start on Monday, UTC). Each cell is the share who came back that many weeks after signing up: signed in or messaged camel-builder. Weeks before Oct 12, when every visit began to be kept, are minimums (≥)."
        query={cohorts}
      >
        {grid && grid.weeks.length && grid.cohorts.length ? (
          <CohortTable weeks={grid.weeks} cohorts={grid.cohorts} />
        ) : (
          <Empty>
            {cohorts.data?.length
              ? "Fills in a week after people sign up: each week's group gets a new column every 7 days."
              : "No outside sign-ups in the last 12 weeks yet. Each week's group shows here, with a new column every 7 days."}
          </Empty>
        )}
      </Card>
    </div>
  );
}
