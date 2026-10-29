import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useEffect, useMemo, type Dispatch, type SetStateAction } from "react";
import { api, type OpsBot, type OpsDay, type OpsUser } from "@/api";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ACTIVITY_RANGES, KEPT_SINCE, activeLines, activity, botCohortGrid, cohortGrid, count, dailySeries, dollars, duration, firstLive, funnel, growthTiles, lastUntrackedDay, shortDay,
  signupCountries, signupOrigins, signupServers, signupsByDay, sourceStats, stickiness, turnover, untracked7d, type ActiveKind, type ActivityRangeKey, type GrowthTile,
} from "@/lib/ops";
import { cn } from "@/lib/utils";
import { ActivityChart, CohortTable, DailyChart, FunnelChart, LinesChart, SignupOriginsTable, SignupServersTable, SignupsChart, SourcesTable, Stat, TurnoverChart, sourceLabel, type CohortWords } from "./charts";
import { Card, Choice, Empty, FOCUS, Figure, Hint, OPS_OPTIONS, SectionHead, Toggle, opsKey, toolMissing } from "./parts";
import { WorldMap } from "./world-map";

/**
 * Growth: are we growing? Outside users' headline figures with their week against the one before, a glance at sales
 * against the AI bill (the Money tab has the rest), the days' trends (who is active, and who is new, returning and
 * lost), Bot activity, where people drop off and how fast they publish, and whether builders come back and bots stay
 * in use.
 */

const DAY_RANGES = [7, 30, 90] as const;
/** The Sources card's windows: sign-ups of the last 7 or 30 days. */
const SOURCE_RANGES = [7, 30] as const;
/** daily and actives are read once, 90 days: every range, the tiles' two weeks and the stickiness's 30 full days. */
const DAILY_DAYS = 90;
const COHORT_WEEKS = 12;
/** The sales glance's days. */
const MONEY_DAYS = 30;

/**
 * The Daily Active cards (from `actives`), and what each falls back to on a server from before it (from `daily`): that
 * day's count alone, as columns. A Daily Active card's figure is its stickiness (DAU/MAU).
 */
const ACTIVE_CARDS: Record<ActiveKind, {
  title: string; note: string; figure: (days: number) => string; turnoverTitle: string; turnoverNote: string; who: string;
  fallback: { note: string; name: string; value: (day: OpsDay) => number };
}> = {
  builders: {
    title: "Daily Active Builders",
    note: "People who messaged camel-builder. Each bar counts that day. The lines count the last 7 days and the last 30 days. The percent is how many of the last 30 days' builders show up on a typical day. Until we have 30 days of builders, it uses the days we have. Higher means people come back more often. The dashed end is today, still going.",
    figure: (days) => `of the last ${days} days' builders show up on a typical day`,
    turnoverTitle: "New, returning and lost builders",
    turnoverNote: "Each bar is the 7 days up to that day. Above zero is everyone who messaged camel-builder in those 7 days. New means their first message ever. Returning means they were also active in the 7 days before that. Back after a gap means active earlier, but not in the 7 days before that. Below zero are the ones lost. They were active in the 7 days before that, but not in these 7.",
    who: "builders",
    fallback: { note: "People who messaged camel-builder that day.", name: "Builders", value: (day) => day.builders_active },
  },
  bots: {
    title: "Daily Active Bots",
    note: "Outside bots that answered, posted or did work without posting. Each bar counts that day. The lines count the last 7 days and the last 30 days. The percent is how many of the last 30 days' bots are used on a typical day. Until we have 30 days of bots in use, it uses the days we have. A deleted bot still counts on the days it was used. The dashed end is today, still going.",
    figure: (days) => `of the last ${days} days' bots are used on a typical day`,
    turnoverTitle: "New, returning and lost bots",
    turnoverNote: "Each bar is the 7 days up to that day. Above zero is every outside bot used in those 7 days. New means used for the first time ever. Returning means also used in the 7 days before that. Back after a gap means used earlier, but not in the 7 days before that. Below zero are the ones lost. They were used in the 7 days before that, but not in these 7. A deleted bot still counts on the days it was used.",
    who: "bots",
    fallback: {
      note: "Outside bots used at least once that day: a command or button, or something they did with a message, schedule or join, quietly too.", name: "Bots used",
      value: (day) => day.bots_active,
    },
  },
};
/**
 * A Daily Active chart's series: that day as columns, in every daily card's blue (index.css --chart-1), so today's
 * count reads as on "Bots created"; the last 7 and 30 days as lines over them (each at or above its day's column, as
 * the three are nested), the 7 days a light blue and the 30 days a dim grey, so the widest context recedes (the two
 * checked apart from each other and the columns, for colour-blind readers too, on the dark card).
 */
const ACTIVE_BARS = { key: "day", label: "That day", color: "var(--chart-1)" } as const;
const ACTIVE_LINES = [
  { key: "week", label: "Last 7 days", color: "color-mix(in oklab, var(--chart-1) 50%, var(--foreground))" },
  { key: "month", label: "Last 30 days", color: "var(--dc-faint)" },
] as const;

/** The bots' retention grid, in its words (CohortTable's are the builders'). */
const BOT_WORDS: CohortWords = {
  label: "Share of each go-live week's bots used, by weeks since they went live", group: "Went live", size: "Bots", did: "were used", fewer: "Fewer used",
  going: "That week isn't over for every bot yet.", minimum: "On some of these days only commands and buttons counted.",
};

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
  /** The Sources card's window, in days. */
  sources: (typeof SOURCE_RANGES)[number];
  /** Whose countries the map shows: "all", or a source as signupOrigins folds them. */
  countries: string;
}
export const GROWTH_VIEW: GrowthView = { range: 30, activity: "7d", heard: false, sources: 30, countries: "all" };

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
  const setSourceRange = (sources: GrowthView["sources"]) => setView((prev) => ({ ...prev, sources }));
  const setCountrySource = (countries: string) => setView((prev) => ({ ...prev, countries }));
  const { range: hours } = ACTIVITY_RANGES.find((entry) => entry.key === activityRange)!;
  const daily = useQuery({ queryKey: opsKey("daily", DAILY_DAYS), queryFn: () => api.ops.daily(DAILY_DAYS), ...OPS_OPTIONS });
  const signups = useQuery({ queryKey: opsKey("signups_daily", range), queryFn: () => api.ops.signupsDaily(range), ...OPS_OPTIONS });
  const events = useQuery({ queryKey: opsKey("events_hourly", activityRange), queryFn: () => api.ops.eventsHourly(hours), ...OPS_OPTIONS });
  const cohorts = useQuery({ queryKey: opsKey("cohorts", COHORT_WEEKS), queryFn: () => api.ops.cohorts(COHORT_WEEKS), ...OPS_OPTIONS });
  const actives = useQuery({ queryKey: opsKey("actives", DAILY_DAYS), queryFn: () => api.ops.actives(DAILY_DAYS), ...OPS_OPTIONS });
  const botCohorts = useQuery({ queryKey: opsKey("bot_cohorts", COHORT_WEEKS), queryFn: () => api.ops.botCohorts(COHORT_WEEKS), ...OPS_OPTIONS });
  const money = useQuery({ queryKey: opsKey("money", MONEY_DAYS), queryFn: () => api.ops.money(MONEY_DAYS), ...OPS_OPTIONS });

  const tiles = users.data && bots.data ? growthTiles(users.data, bots.data, daily.data) : null;
  const untracked = bots.data ? untracked7d(bots.data) : 0;
  const used = events.data ? activity(events.data, hours) : null;
  // Quiet use is one of the chart's groups (once): the note names it when the range has some.
  const quiet = !!used?.groups.includes("quiet");
  const live = users.data ? firstLive(users.data) : null;
  const grid = cohorts.data ? cohortGrid(cohorts.data) : null;
  const botGrid = botCohorts.data ? botCohortGrid(botCohorts.data) : null;
  const days = daily.data ?? [];
  const untrackedTill = daily.data ? lastUntrackedDay(days.slice(-range)) : null;
  type Trend = { title: string; note: string; name: string; value: (day: OpsDay) => number; perDay?: boolean; tracked?: boolean };
  // In two runs around the Daily Active cards and their pairs, so each pair shares a row of the two columns.
  const trends: Trend[] = [
    { title: "Bots created", note: "New bots each day, drafts included.", name: "Bots created", value: (day) => day.bots_created },
    { title: "Bots that went live", note: "Bots published for the first time that day.", name: "First went live", value: (day) => day.bots_first_live },
    { title: "Versions published", note: "Every release that day: first ones and updates.", name: "Versions", value: (day) => day.versions_published },
  ];
  const later: Trend[] = [
    {
      title: "Messages to camel-builder", note: "What people sent camel-builder that day: on the web, in Discord DMs and from the ChatGPT app.", name: "Messages",
      value: (day) => day.builder_messages,
    },
    {
      title: "People reached", note: "Different Discord users who saw outside bots do something that day. Quiet work (saved data, called an outside service or used AI without posting) reaches nobody.", name: "People reached", value: (day) => day.people_reached ?? 0, perDay: true,
      tracked: true,
    },
  ];
  const signupDays = signups.data ? signupsByDay(signups.data, range) : null;
  const signupPlaces = signups.data ? signupServers(signups.data) : null;
  const origins = signups.data ? signupOrigins(signups.data) : null;
  // The map's countries: every source's (is any recorded at all?), and the picked source's. Kept between renders, so the
  // map is drawn again only when they change.
  const everywhere = useMemo(() => (signups.data ? signupCountries(signups.data) : null), [signups.data]);
  const countries = useMemo(
    () => (signups.data && view.countries !== "all" ? signupCountries(signups.data, view.countries) : everywhere),
    [signups.data, view.countries, everywhere],
  );
  // A pick with no sign-ups in these days (or folded into "Other") shows all, and stays all: it doesn't come back later.
  const pickGone = countries?.source === "all" && view.countries !== "all";
  useEffect(() => {
    if (pickGone) setView((prev) => ({ ...prev, countries: "all" }));
  }, [pickGone, setView]);
  /** The source picked, in quotes as the notes name sources ("ChatGPT"); null for all. */
  const picked = countries && countries.source !== "all" ? `"${sourceLabel(countries.source)}"` : null;
  const sources = users.data ? sourceStats(users.data, view.sources) : null;
  /** Bots' usage up to this day counted only commands and buttons: said under each chart of it. */
  const untrackedHint = untrackedTill ? (
    <Hint>Up to {shortDay(untrackedTill)}, only commands and buttons count. We didn't yet record whether bots acted on other events.</Hint>
  ) : null;

  const trendCard = (trend: Trend) => {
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
        {trend.tracked ? untrackedHint : null}
      </Card>
    );
  };

  /**
   * A Daily Active card and its pair, side by side from lg: from `actives`; on a server from before it (404), the
   * Daily Active card falls back to that day's columns from `daily`, and the pair says it shows once the server is
   * updated.
   */
  const activePair = (kind: ActiveKind) => {
    const words = ACTIVE_CARDS[kind];
    const tracked = kind === "bots";
    const rows = actives.data;
    if (toolMissing(actives.error)) {
      const series = dailySeries(days, range, words.fallback.value);
      return [
        <Card key={kind} paired title={words.title} note={words.fallback.note} query={daily} figure={daily.data ? <Figure value={short(perDay(series.values))}>a day on average</Figure> : null}>
          <DailyChart days={series.days} values={series.values} name={words.fallback.name} label={`${words.title}, the last ${range} days`} />
          {tracked ? untrackedHint : null}
        </Card>,
        <Card key={`${kind}-turnover`} paired title={words.turnoverTitle} note={words.turnoverNote} query={actives}>{null}</Card>,
      ];
    }
    const lines = rows ? activeLines(rows, range, kind) : null;
    const sticky = rows ? stickiness(rows, kind) : null;
    const moves = rows ? turnover(rows, range, kind) : null;
    // The last full day (yesterday), for the charts' names: today's is still going.
    const at = lines ? Math.max(0, lines.days.length - 2) : 0;
    return [
      <Card
        key={kind}
        paired
        title={words.title}
        note={words.note}
        query={actives}
        figure={sticky ? <Figure value={`${Math.round(sticky.share * 100)}%`}>{words.figure(sticky.days)}</Figure> : null}
      >
        {lines ? (
          <>
            <LinesChart
              days={lines.days}
              bars={{ label: ACTIVE_BARS.label, color: ACTIVE_BARS.color, values: lines[ACTIVE_BARS.key] }}
              lines={ACTIVE_LINES.map((line) => ({ label: line.label, color: line.color, values: lines[line.key] }))}
              label={`${words.title}, the last ${range} days. ${shortDay(lines.days[at])}: ${count(lines.day[at])} that day, ${count(lines.week[at])} in the last 7 days, ${count(lines.month[at])} in the last 30 days`}
            />
            {tracked ? untrackedHint : null}
          </>
        ) : null}
      </Card>,
      <Card key={`${kind}-turnover`} paired title={words.turnoverTitle} note={words.turnoverNote} query={actives}>
        {moves ? (
          <>
            <TurnoverChart
              data={moves}
              label={`${words.turnoverTitle}, the last ${range} days. The 7 days up to ${shortDay(moves.days[at])}: ${count(moves.active[at])} ${words.who}, ${count(moves.parts.new[at])} new, ${count(moves.parts.back[at])} back after a gap, ${count(moves.parts.returning[at])} returning, and ${count(moves.lost[at])} lost`}
            />
            {tracked ? untrackedHint : null}
          </>
        ) : null}
      </Card>,
    ];
  };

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

      <Card
        title="Sales and the AI bill"
        note={`What we kept from sales each UTC day, after Discord's cut and refunds, against camelRun's whole AI bill. The last ${MONEY_DAYS} days. The Money tab has the rest.`}
        query={money}
        figure={money.data ? (
          money.data.summary.first_sale_at === null
            ? <Figure value="No sales yet">{money.data.summary.ai_bill.days ? `${dollars(money.data.summary.ai_bill.usd)} AI bill` : ""}</Figure>
            : <Figure value={dollars(money.data.summary.kept_usd)}>kept, against a {dollars(money.data.summary.ai_bill.usd)} AI bill</Figure>
        ) : null}
      >
        {money.data ? (
          <LinesChart
            dollars
            height={120}
            days={money.data.rows.map((row) => row.day)}
            bars={{ label: "Sales kept", color: "var(--chart-1)", values: money.data.rows.map((row) => row.kept_usd) }}
            lines={[{ label: "AI bill", color: "var(--chart-2)", values: money.data.rows.map((row) => row.ai_bill_usd ?? 0) }]}
            label={`Sales kept and the AI bill per day, the last ${MONEY_DAYS} days: ${dollars(money.data.summary.kept_usd)} kept, ${dollars(money.data.summary.ai_bill.usd)} AI bill`}
          />
        ) : null}
      </Card>

      <SectionHead
        title="Day by day"
        tools={<Choice label="Days shown" options={DAY_RANGES.map((days) => ({ value: days, label: `${days} days` }))} value={range} onChange={setRange} />}
      >
        By UTC day, outside users only. Today is still going.
      </SectionHead>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="Sign-ups, by where they came from"
          note={`"Discord page" is camelai.com/discord, and names like "Top menu", "Blog" or "Home page" are other places on camelai.com. ChatGPT and Codex are people whose account was made connecting camelBots there ("Other MCP app" for any other). "Direct" means none of those. "Other" adds up the smallest sources. Hover a day to see which.`}
          query={signups}
          figure={signupDays ? <Figure value={count(signupDays.total)}>in {range} days</Figure> : null}
        >
          {signupDays ? <SignupsChart data={signupDays} /> : null}
        </Card>
        {trends.map(trendCard)}
        {activePair("builders")}
        {activePair("bots")}
        {later.map(trendCard)}
      </div>

      <Card
        title="Sources"
        note={`Outside people who signed up in the last ${view.sources} days, by where they came from: a link's tag, or ChatGPT or Codex when connecting camelBots there made their account. "Other" adds up the smallest sources, each listed under it. "Got a bot live" counts anyone whose bot ever went live. "Active 2+ days" means they signed in or messaged camel-builder on more than one UTC day.`}
        query={users}
        tools={<Choice label="Sources window" options={SOURCE_RANGES.map((days) => ({ value: days, label: `${days} days` }))} value={view.sources} onChange={setSourceRange} />}
      >
        {sources?.rows.length ? (
          <>
            <SourcesTable rows={sources.rows} all={sources.all} days={view.sources} />
            {!sources.known ? <Hint>ChatGPT and Codex show once the dashboard's server says each person's source. Until then, these are link tags only.</Hint> : null}
          </>
        ) : (
          <Empty>No outside sign-ups in the last {view.sources} days.</Empty>
        )}
      </Card>

      <Card
        title="Were they in Discord already?"
        note={`Whether the last ${range} days' sign-ups already ran a Discord server, or were in one with someone else's camel bot, when they signed up. "Manage a server" means they own one or are an admin there. The shares are of the known ones. It isn't known for people who signed up in camelBot's DMs or before we began recording it, or when Discord didn't answer.`}
        query={signups}
      >
        {signupPlaces?.some((row) => row.known) ? (
          <SignupServersTable rows={signupPlaces} />
        ) : (
          <Empty>None known in these {range} days yet. It's recorded for each new sign-up on the website.</Empty>
        )}
      </Card>

      <Card
        title="Sign-ups by country"
        note={`The countries the last ${range} days' sign-ups came from. Brighter blue means more sign-ups. The country is from their first sign-in on the website. "Not recorded" means we don't know it. That's everyone who signed up before we began recording countries, and people who signed up in Discord and haven't signed in on the website since.`}
        query={signups}
        tools={
          everywhere?.recorded && everywhere.sources.length > 1 ? (
            <Choice
              label="Sign-ups from"
              options={[{ value: "all", label: "All" }, ...everywhere.sources.map((source) => ({ value: source, label: sourceLabel(source) }))]}
              value={countries?.source ?? "all"}
              onChange={setCountrySource}
            />
          ) : null
        }
      >
        {!everywhere?.recorded || !countries ? (
          <Empty>None recorded in these {range} days yet. It's recorded at each sign-in on the website.</Empty>
        ) : countries.recorded ? (
          <>
            {/* First, so the map isn't taken for everyone while most aren't recorded. */}
            <p className="mb-2 text-xs text-muted-foreground">
              We know the country of {countries.recorded === countries.signups ? "all" : `${count(countries.recorded)} of the`} {count(countries.signups)} sign-ups
              {picked ? ` from ${picked}` : ""} in these {range} days.
            </p>
            <WorldMap data={countries} name={`Sign-ups by country${picked ? ` from ${picked}` : ""}, the last ${range} days`} />
          </>
        ) : (
          <Empty>No sign-ups from {picked} have a known country in these {range} days.</Empty>
        )}
      </Card>

      <Card
        title="Where sign-ups are from"
        note={`The countries the last ${range} days' sign-ups signed in from, and the language their Discord app is set to, by where they came from. The country is from their first sign-in on the website. The language is from their latest. "Not recorded" means we don't know yet. That's everyone who signed up before we began recording these, and people who signed up in Discord and haven't signed in on the website since.`}
        query={signups}
      >
        {origins?.recorded ? (
          <SignupOriginsTable rows={origins.rows} all={origins.all} days={range} />
        ) : (
          <Empty>None recorded in these {range} days yet. It's recorded at each sign-in on the website.</Empty>
        )}
      </Card>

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

      <Card
        title="Do bots stay in use?"
        note={`Outside bots grouped by the week they first went live (weeks start on Monday, UTC). Each cell is the share of bots used that many weeks after they went live. Some bots go live and are never used, so the first week can be under 100%. Cells marked ≥ are minimums, because on some of their days only commands and buttons counted. Bots deleted before ${KEPT_SINCE ? shortDay(KEPT_SINCE) : "we started keeping them"} aren't recorded, so early weeks may look better than they were.`}
        query={botCohorts}
      >
        {botGrid && botGrid.weeks.length && botGrid.cohorts.length ? (
          <CohortTable weeks={botGrid.weeks} cohorts={botGrid.cohorts} words={BOT_WORDS} top={1} />
        ) : (
          <Empty>No outside bots went live in the last 12 weeks yet. Each week's group shows here, with a new column every 7 days.</Empty>
        )}
      </Card>
    </div>
  );
}
