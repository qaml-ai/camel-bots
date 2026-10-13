import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useMemo, type Dispatch, type SetStateAction } from "react";
import { api, type OpsBot, type OpsHealth, type OpsServer, type OpsUser } from "@/api";
import { Skeleton } from "@/components/ui/skeleton";
import {
  CATEGORIES, botRows, builderRows, categoryLabel, chatty, count, filterBotRows, filterBuilders, insightRollup, languageOf, languages, riskLabel, runsOn, serverKind,
  serverKinds, serversPerBot, serversWithOutsideBot, shortAgo, sizeBuckets, untracked7d, when, type BotRow, type BuilderRow, type Sort,
} from "@/lib/ops";
import { cn } from "@/lib/utils";
import { HBars, SplitBar, Stat } from "./charts";
import { AppPills, Card, Empty, FOCUS, Figure, Hint, OPS_OPTIONS, Pill, SectionHead, Table, failedCell, numberCell, opsKey, type ColumnDef, type TableState } from "./parts";

/**
 * Usage: who builds (Top builders), what their bots do (the profiler's categories, tags and features, what needs a
 * look, every bot) and where they run (the Discord servers, each counted once).
 */

/** The profiler's pace (src/ops/profiler.ts PROFILER_LIMITS): 20 published bots a round, a round every 15 minutes. */
const PROFILER_PACE = "It reads 20 every 15 minutes, so this fills in within a few hours of it starting.";
const runsOnText = (runsOn: string) => (runsOn.startsWith("own app: ") ? <>Own app <span className="text-muted-foreground">{runsOn.slice("own app: ".length)}</span></> : "Shared camel app");
/** What bots saw a day: one decimal under 10 ("0.4"), whole numbers above. */
const perDayText = (value: number) => (value < 10 ? (Math.round(value * 10) / 10).toLocaleString("en-US") : count(Math.round(value)));
const version = (bot: OpsBot) => (bot.live_version !== null ? `v${bot.live_version}` : <span className="text-dc-faint">draft</span>);

const PEOPLE_COLUMNS: ColumnDef<BuilderRow>[] = [
  { key: "name", label: "Person", cell: (row) => <>{row.name}{row.team ? <Pill tone="team">team</Pill> : null}</> },
  { key: "builder_messages_total", label: "Messages to camel\u2011builder", sub: "all time", numeric: true, hint: "Every message they sent camel-builder: web, Discord DMs and the ChatGPT app", cell: (row) => numberCell(row.builder_messages_total) },
  { key: "builder_messages_7d", label: "Messages to camel\u2011builder", sub: "last 7 days", numeric: true, hint: "Messages they sent camel-builder in the last 7 UTC days, today included", cell: (row) => numberCell(row.builder_messages_7d) },
  { key: "bots", label: "Bots", numeric: true, hint: "Bots they made, drafts included", cell: (row) => numberCell(row.bots) },
  { key: "live_bots", label: "Live bots", numeric: true, hint: "Bots with a published version", cell: (row) => numberCell(row.live_bots) },
  { key: "versions_published", label: "Versions published", numeric: true, hint: "Every version of their bots they published: first ones and updates", cell: (row) => numberCell(row.versions_published) },
  { key: "people_reached_7d", label: "People reached", sub: "last 7 days", numeric: true, hint: "Different Discord users who saw their bots do something in the last 7 days", cell: (row) => numberCell(row.people_reached_7d) },
  { key: "active_days_30d", label: "Active days", sub: "last 30 days", numeric: true, hint: "Days they signed in or messaged camel-builder in the last 30", cell: (row) => numberCell(row.active_days_30d) },
  { key: "last_seen", label: "Last active", hint: "Their last signed-in visit", cell: (row) => shortAgo(row.last_seen) || <span className="text-dc-faint">never</span> },
  { key: "came_from", label: "Came from", hint: "The link they signed up from", cell: (row) => row.came_from },
  {
    key: "apps", label: "Own apps", wide: true, hint: "Their own Discord apps, and whether each works: one that needs a new token or is turned off is red",
    cell: (row) => (row.own_apps.length ? <AppPills apps={row.own_apps} /> : <span className="text-dc-faint">—</span>),
  },
];

/** A person's bots, opened under their row: what each does and how it is doing. */
function PersonBots({ person, bots }: { person: BuilderRow; bots: BotRow[] }) {
  const theirs = bots.filter((bot) => bot.owner_id === person.id).sort((a, b) => b.events_7d - a.events_7d);
  return (
    <div className="grid gap-2 text-xs">
      <p className="text-muted-foreground">
        {person.name}'s bots{person.joined ? `, joined ${when(person.joined)}` : ""}
        {person.dm_turns ? ` · also sent camel-builder ${count(person.dm_turns)} ${person.dm_turns === 1 ? "message" : "messages"} in Discord DMs` : ""}
      </p>
      {person.own_apps.length ? (
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-foreground">
          <span className="text-muted-foreground">Own Discord apps:</span>
          <AppPills apps={person.own_apps} />
        </p>
      ) : null}
      {theirs.length ? (
        <div className="overflow-x-auto">
          <table aria-label={`${person.name}'s bots`} className="border-collapse tabular-nums">
            <thead>
              <tr className="text-left text-dc-faint">
                {["Bot", "Kind", "What it does", "Version", "Servers", "Used 7d", "Failed 7d", "Last event", "Runs on"].map((head, index) => (
                  <th key={head} scope="col" className={cn("py-1 pr-4 font-medium whitespace-nowrap", index >= 4 && index <= 6 && "text-right")}>{head}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {theirs.map((bot) => (
                <tr key={bot.id} className="align-top text-foreground">
                  <td className="py-1 pr-4 whitespace-nowrap">{bot.name ?? <span className="text-muted-foreground">(unnamed draft)</span>}{bot.paused ? <Pill tone="bad">paused</Pill> : null}</td>
                  <td className="py-1 pr-4 whitespace-nowrap">{bot.kind || <span className="text-dc-faint">{bot.live_version === null ? "draft" : "not looked at yet"}</span>}</td>
                  <td className="max-w-72 min-w-48 py-1 pr-4">{bot.summary ?? <span className="text-dc-faint">—</span>}</td>
                  <td className="py-1 pr-4 whitespace-nowrap">{version(bot)}</td>
                  <td className="py-1 pr-4 text-right">{count(bot.servers)}</td>
                  <td className="py-1 pr-4 text-right">{count(bot.events_7d)}</td>
                  <td className="py-1 pr-4 text-right">{failedCell(bot.failed_7d)}</td>
                  <td className="py-1 pr-4 whitespace-nowrap">{shortAgo(bot.last_event) || <span className="text-dc-faint">none</span>}</td>
                  <td className="py-1 pr-4 whitespace-nowrap">{runsOnText(bot.runs_on)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-muted-foreground">No bots yet.</p>
      )}
    </div>
  );
}

/** What the tab shows, kept by the page while another tab is open: the tables' searches, switches, sorts and open rows, and the kind picked. */
export interface UsageView {
  people: TableState;
  open: Set<string>;
  peopleSort: Sort<string>;
  bots: TableState;
  botsSort: Sort<string>;
  category: string | null;
}
export const USAGE_VIEW: UsageView = {
  people: { query: "", team: false }, open: new Set(), peopleSort: { key: "builder_messages_7d", dir: -1 }, bots: { query: "", team: false }, botsSort: { key: "events_7d", dir: -1 },
  category: null,
};

export function UsageTab({ users, bots, health, view, setView }: {
  users: UseQueryResult<OpsUser[]>; bots: UseQueryResult<OpsBot[]>; health: UseQueryResult<OpsHealth>; view: UsageView; setView: Dispatch<SetStateAction<UsageView>>;
}) {
  const insights = useQuery({ queryKey: opsKey("bot_insights"), queryFn: () => api.ops.botInsights(), ...OPS_OPTIONS });
  const servers = useQuery({ queryKey: opsKey("servers"), queryFn: () => api.ops.servers(), ...OPS_OPTIONS });
  const update = (patch: Partial<UsageView>) => setView((prev) => ({ ...prev, ...patch }));
  const { people, open: openPeople, bots: botsState, category } = view;
  const setPeople = (people: TableState) => update({ people });
  const setOpenPeople = (open: Set<string>) => update({ open });
  const setBotsState = (bots: TableState) => update({ bots });
  const setCategory = (category: string | null) => update({ category });

  const allBots = useMemo(() => (bots.data ? botRows(bots.data, insights.data?.rows) : []), [bots.data, insights.data]);
  const builders = useMemo(() => (users.data && bots.data ? builderRows(users.data, bots.data) : []), [users.data, bots.data]);
  const rollup = insights.data ? insightRollup(insights.data.rows) : null;
  const pool = allBots.filter((bot) => botsState.team || !bot.team);

  /** An owner in the bots table: their row in Top builders, opened, in view. */
  const showPerson = (id: string) => {
    const person = builders.find((row) => row.id === id);
    if (!person) return;
    setPeople({ query: "", team: people.team || person.team });
    setOpenPeople(new Set(openPeople).add(id));
    requestAnimationFrame(() => {
      const button = document.querySelector<HTMLElement>(`#top-builders [data-row="${CSS.escape(id)}"] button[aria-expanded]`);
      button?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      button?.focus({ preventScroll: true });
    });
  };
  /** A kind picked on the chart (again: none): the bots table shows only those, and comes into view. */
  const pickCategory = (key: string | null, scroll: boolean) => {
    const next = category === key ? null : key;
    setCategory(next);
    if (next && scroll) {
      const card = document.getElementById("all-bots");
      const box = card?.getBoundingClientRect();
      if (card && box && (box.top > window.innerHeight - 120 || box.bottom < 80)) {
        card.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      }
    }
  };

  const BOT_COLUMNS: ColumnDef<BotRow>[] = [
    { key: "name", label: "Bot", cell: (row) => <>{row.name ?? <span className="text-muted-foreground">(unnamed draft)</span>}{row.paused ? <Pill tone="bad">paused</Pill> : null}{row.team ? <Pill tone="team">team</Pill> : null}</> },
    {
      key: "owner", label: "Owner", hint: "Click to see their row in Top builders",
      cell: (row) => (
        <button type="button" onClick={() => showPerson(row.owner_id)} className={cn("rounded text-left underline decoration-input underline-offset-[3px] hover:text-dc-strong hover:decoration-muted-foreground", FOCUS)}>
          {row.owner ?? "?"}
        </button>
      ),
    },
    { key: "kind", label: "Kind", hint: "What it mainly does, as the profiler reads its live version", cell: (row) => row.kind || <span className="text-dc-faint">{row.live_version === null ? "draft" : "not looked at yet"}</span> },
    { key: "tags", label: "Who it's for", hint: "The game or crowd it serves, when it is clearly about one", cell: (row) => row.tags || <span className="text-dc-faint">—</span> },
    { key: "summary", label: "What it does", fixed: true, wrap: true, hint: "One line the profiler wrote from its live version", cell: (row) => row.summary ?? <span className="text-dc-faint">—</span> },
    { key: "servers", label: "Servers", numeric: true, hint: "Discord servers it is in; several channels of one server count once", cell: (row) => numberCell(row.servers) },
    { key: "events_7d", label: "Used", sub: "last 7 days", numeric: true, hint: "Times people used it: a command or button, or something it did with a message, schedule or join, quietly too (saved data, called an outside service, used AI)", cell: (row) => numberCell(row.events_7d) },
    { key: "failed_7d", label: "Failed", sub: "last 7 days", numeric: true, hint: "Times its code failed, whatever the event was", cell: (row) => failedCell(row.failed_7d) },
    { key: "live_version", label: "Version", numeric: true, hint: "Its live version's number: how many times it has been published", cell: (row) => version(row) },
    { key: "runs_on", label: "Runs on", hint: "The shared camel app, or its owner's own Discord app", cell: (row) => runsOnText(row.runs_on) },
    { key: "last_event", label: "Last event", hint: "When it last ran on anything", cell: (row) => shortAgo(row.last_event) || <span className="text-dc-faint">none</span> },
  ];

  const withBot = servers.data ? serversWithOutsideBot(servers.data) : [];
  const sizes = sizeBuckets(withBot), kinds = serverKinds(withBot), spoken = languages(withBot), busy = chatty(withBot);
  const perBot = bots.data ? serversPerBot(bots.data) : [0, 0, 0, 0];
  const where = bots.data ? runsOn(bots.data) : null;
  const filling = bots.data ? untracked7d(bots.data) > 0 : false;
  const busyKnown = servers.data?.some((server) => server.used_7d !== undefined);
  const notProfiled = rollup && !rollup.profiled;

  return (
    <div className="grid gap-4">
      <SectionHead title="People">Who builds with camel-builder and what they made. Click a person to see their bots.</SectionHead>
      <Card
        id="top-builders"
        title="Top builders"
        note={`Starts sorted by messages to camel-builder in the last 7 days. "People reached" counts different Discord users who saw their bots do something in the last 7 days.`}
        query={[users, bots]}
      >
        <Table
          label="Top builders" rows={builders} columns={PEOPLE_COLUMNS} initial={view.peopleSort} sort={[view.peopleSort, (peopleSort) => update({ peopleSort })]} filter={(rows, state) => filterBuilders(rows, state.query, state.team)}
          search="Search people, bots, apps or where they came from" teamLabel="Show team accounts" state={[people, setPeople]} open={[openPeople, setOpenPeople]}
          expand={(row) => <PersonBots person={row} bots={allBots} />} empty="Nobody matches."
        />
      </Card>

      <SectionHead title="Bots">What outside bots do, which features they use, and where they run.</SectionHead>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="What bots do"
          note="Outside published bots by what they mainly do, as the profiler reads their live version. Click a bar to show those bots in the table below."
          query={insights}
          figure={rollup?.profiled ? <Figure value={count(rollup.profiled)}>looked at</Figure> : null}
        >
          {rollup && !notProfiled ? (
            <>
              <HBars
                items={rollup.categories.map((entry) => ({ key: entry.key, label: entry.label, value: entry.value, definition: entry.definition }))}
                label="Outside published bots by what they do" unit="bots" selected={category} onSelect={(key) => pickCategory(key, true)}
              />
              {category ? <Hint>Showing {categoryLabel(category)} bots in the table below. Click it again to show all.</Hint> : null}
              {rollup.waiting ? <Hint>{count(rollup.waiting)} published {rollup.waiting === 1 ? "bot isn't" : "bots aren't"} looked at yet: the profiler reads 20 every 15 minutes.</Hint> : null}
              <details className="mt-2.5 text-xs text-muted-foreground">
                <summary className={cn("w-fit cursor-pointer rounded hover:text-foreground", FOCUS)}>What each kind means</summary>
                <dl className="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
                  {CATEGORIES.map((entry) => (
                    <div key={entry.key} className="contents">
                      <dt className="text-foreground">{entry.label}</dt>
                      <dd>{entry.definition}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            </>
          ) : (
            <Empty>The profiler hasn't looked at any published bots yet. {PROFILER_PACE}</Empty>
          )}
        </Card>
        <Card
          title="Who it's for"
          note="The game or crowd a bot serves, kept apart from what it does: a Minecraft server's moderation bot is Moderation, for Minecraft. A bot can have more than one."
          query={insights}
        >
          {rollup && !notProfiled ? (
            rollup.tags.length ? (
              <>
                <HBars items={rollup.tags} label="Outside published bots by who they are for" />
                {rollup.untagged ? <Hint>{count(rollup.untagged)} other {rollup.untagged === 1 ? "bot isn't" : "bots aren't"} about one game or crowd.</Hint> : null}
              </>
            ) : (
              <Empty>None of the {count(rollup.profiled)} bots looked at so far is about one game or crowd.</Empty>
            )
          ) : (
            <Empty>Shows once the profiler has looked at published bots. {PROFILER_PACE}</Empty>
          )}
        </Card>
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card title="Features bots use" note="Share of the outside published bots the profiler looked at that use each feature." query={insights}>
          {rollup && !notProfiled ? (
            <HBars items={rollup.features} label="Share of outside published bots using each feature" max={100} format={(value) => `${Math.round(value)}%`} unit="of bots" />
          ) : (
            <Empty>Shows once the profiler has looked at published bots. {PROFILER_PACE}</Empty>
          )}
        </Card>
        <div className="grid min-w-0 gap-4">
          <Card
            title="Runs on"
            note="Live outside bots: on the shared camel app, or on their owner's own Discord app."
            query={bots}
            figure={where ? <Figure value={count(where.own + where.shared)}>live bots</Figure> : null}
          >
            {where ? (
              <SplitBar
                label="Live outside bots by the app they run on" unit="bots"
                parts={[{ label: "Owner's own Discord app", value: where.own, color: "var(--chart-1)" }, { label: "Shared camel app", value: where.shared, color: "var(--chart-2)" }]}
              />
            ) : null}
          </Card>
          <Card
            title="Needs a look"
            note="Published bots the profiler thinks may be built to harm: a raid tool, an account stealer, spam or a scam. Only the team sees this, and it should stay short. A flag is a reason to look, not proof."
            query={insights}
          >
            {rollup?.review.length ? (
              <ul className="grid gap-2">
                {rollup.review.map((row) => (
                  <li key={row.id} className="grid gap-0.5 rounded-lg border border-dashed border-input px-3 py-2">
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[13px]">
                      <b className="font-semibold text-dc-strong">{row.name ?? "(unnamed)"}</b>
                      <span className="text-xs text-muted-foreground">by {row.owner ?? "?"}</span>
                    </div>
                    <ul className="text-xs text-warning">
                      {row.risk_reasons.map((reason) => <li key={reason}>{riskLabel(reason)}</li>)}
                    </ul>
                    {row.summary ? <p className="text-xs text-foreground">{row.summary}</p> : null}
                    <p className="text-xs text-dc-faint">
                      live v{row.live_version}{row.profiled_at ? ` · looked at ${shortAgo(row.profiled_at)}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
            ) : rollup?.profiled ? (
              <Empty>Nothing flagged. The profiler has looked at {count(rollup.profiled)} published {rollup.profiled === 1 ? "bot" : "bots"} and none needs a look.</Empty>
            ) : (
              <Empty>Nothing flagged yet: the profiler hasn't looked at any published bots so far.</Empty>
            )}
          </Card>
        </div>
      </div>
      <Card
        id="all-bots"
        title="All bots"
        note="Sorted by times used in the last 7 days. Version is the live release's number. Click an owner to see their row in Top builders."
        query={bots}
      >
        <Table
          label="Bots" rows={allBots} columns={BOT_COLUMNS} initial={view.botsSort} sort={[view.botsSort, (botsSort) => update({ botsSort })]} state={[botsState, setBotsState]}
          filter={(rows, state) => filterBotRows(rows, state.query, state.team, category)} search="Search bots, owners or what they do" teamLabel="Show team bots"
          above={
            rollup && !notProfiled ? (
              <div role="group" aria-label="Show bots of one kind" className="mb-2.5 flex flex-wrap gap-1.5">
                {[{ key: null, label: "All kinds", value: pool.length }, ...rollup.categories.map((entry) => ({ ...entry, value: pool.filter((bot) => bot.category === entry.key).length }))].map((chip) => (
                  <button
                    key={chip.key ?? "all"}
                    type="button"
                    aria-pressed={category === chip.key}
                    title={"definition" in chip ? chip.definition : undefined}
                    aria-label={`${chip.label}, ${count(chip.value)} ${chip.value === 1 ? "bot" : "bots"}`}
                    onClick={() => pickCategory(chip.key, false)}
                    className={cn(
                      "rounded-full border border-input px-2.5 py-0.5 text-xs whitespace-nowrap text-muted-foreground hover:bg-white/[0.04] hover:text-foreground",
                      "aria-pressed:border-brand aria-pressed:bg-brand-soft aria-pressed:text-dc-strong", FOCUS,
                    )}
                  >
                    {chip.label}
                    <span className="ml-1 text-dc-faint tabular-nums">{count(chip.value)}</span>
                  </button>
                ))}
              </div>
            ) : null
          }
        />
      </Card>

      <SectionHead title="Servers">Big communities or small personal servers? Each Discord server counts once, however many of our bots or channels are in it.</SectionHead>
      <div className="grid items-start gap-4 lg:grid-cols-[2fr_1fr]">
        <Card
          title="Servers per bot"
          note="Live outside bots by how many Discord servers they're in. A bot in several channels of one server counts once."
          query={bots}
          figure={bots.data ? <Figure value={count(perBot.reduce((sum, value) => sum + value, 0))}>live bots</Figure> : null}
        >
          <HBars
            label="Live outside bots by number of servers"
            items={["Not in any server", "1 server", "2 servers", "3 or more"].map((label, index) => ({ key: String(index), label, value: perBot[index] }))}
          />
        </Card>
        <div className="grid gap-3">
          <Stat label="Servers with an outside bot" sub="Each Discord server counts once, however many of our bots are in it." title="Discord servers where at least one bot an outside user made is added">
            {servers.data ? count(withBot.length) : servers.isError ? "—" : <Skeleton className="h-8 w-14" />}
          </Stat>
          <Stat label="Servers with the shared camel app" sub="Where the shared app is installed today. Bots on their own app are counted in Servers per bot.">
            {health.data ? (health.data.summary.guilds === null ? "—" : count(health.data.summary.guilds)) : health.isError ? "—" : <Skeleton className="h-8 w-14" />}
          </Stat>
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Server size" note="Servers with an outside bot, by member count. Discord's counts, read every 6 hours." query={servers}>
          {withBot.length && sizes.unknown < withBot.length ? (
            <>
              <HBars items={sizes.buckets.map((bucket) => ({ key: bucket.label, label: bucket.label, value: bucket.value }))} label="Servers with an outside bot by member count" unit="servers" />
              {sizes.unknown ? <Hint>{count(sizes.unknown)} more {sizes.unknown === 1 ? "server isn't" : "servers aren't"} counted yet: sizes are read every 6 hours.</Hint> : null}
            </>
          ) : (
            <Empty>{withBot.length ? "Sizes show after the next count: Discord's member counts are read every 6 hours." : "No server has an outside bot yet."}</Empty>
          )}
        </Card>
        <Card title="Personal or community?" note="Personal: 10 members or fewer, or its owner built one of its bots and it is a small (50 members or fewer), non-Community server. Community: the rest." query={servers}>
          {kinds.personal + kinds.community ? (
            <>
              <SplitBar
                label="Servers with an outside bot, personal or community" unit="servers"
                parts={[{ label: "Community", value: kinds.community, color: "var(--chart-1)" }, { label: "Personal", value: kinds.personal, color: "var(--chart-2)" }]}
              />
              {kinds.unknown ? <Hint>{count(kinds.unknown)} more {kinds.unknown === 1 ? "server" : "servers"} not known yet: Discord hasn't said its size or owner.</Hint> : null}
            </>
          ) : (
            <Empty>{withBot.length ? "Shows after the next count: Discord's member counts are read every 6 hours." : "No server has an outside bot yet."}</Empty>
          )}
        </Card>
        <Card
          title="How chatty each server is"
          note="What bots there saw each day, on average over the last 7 days: messages, reactions, joins and commands, all channels together. Two of our bots in one server each count what they see."
          query={servers}
        >
          {busy.length ? (
            <>
              <HBars
                items={busy.slice(0, 8).map((server) => ({ key: server.guild, label: server.name, sub: server.members !== null ? `${count(server.members)} members` : undefined, value: server.perDay }))}
                label="What bots saw a day, per server" unit="a day" format={perDayText}
              />
              {busy.length > 8 ? <Hint>The 8 busiest of {count(busy.length)} servers.</Hint> : null}
              {filling ? <Hint>Still filling: events from before this week's release don't say which server they came from, so these averages are low for now.</Hint> : null}
            </>
          ) : (
            <Empty>
              {busyKnown || !servers.data
                ? "Fills in as bots see messages: each event records the server it came from, so a full week shows 7 days after the release."
                : "Shows once the dashboard's server counts each server's own events."}
            </Empty>
          )}
        </Card>
        <Card
          title="Server language"
          note="Community servers with an outside bot, by their main language as Discord says it. Community servers only: other servers default to English, whatever their people speak."
          query={servers}
        >
          {spoken.items.length ? (
            <>
              <HBars items={spoken.items} label="Community servers with an outside bot by main language" max={100} format={(value) => `${Math.round(value)}%`} unit="of Community servers" />
              {spoken.unknown ? <Hint>{count(spoken.unknown)} more {spoken.unknown === 1 ? "Community server" : "Community servers"} not known yet: their language is read with their details.</Hint> : null}
            </>
          ) : (
            <Empty>
              {!withBot.length ? "No server has an outside bot yet." : spoken.communities ? "Shows once Discord tells us the servers' languages, read with their details every 6 hours." : "None of the servers with an outside bot is a Community server yet."}
            </Empty>
          )}
        </Card>
      </div>
      <Card title="Largest servers" note="The biggest servers with an outside bot." query={servers}>
        {withBot.some((server) => server.members !== null) ? (
          <Table
            label="Largest servers" rows={largest(withBot)} initial={{ key: "members", dir: -1 }} maxHeight="none"
            columns={[
              { key: "name", label: "Server", cell: (row) => row.name },
              { key: "members", label: "Members", numeric: true, cell: (row) => numberCell(row.members ?? undefined) },
              { key: "online", label: "Online", numeric: true, hint: "Members online when it was last counted", cell: (row) => numberCell(row.online ?? undefined) },
              { key: "language", label: "Language", cell: (row) => row.language || <span className="text-dc-faint">—</span> },
              { key: "kind", label: "Kind", hint: "Personal: 10 members or fewer, or a small non-Community server whose owner built one of its bots", cell: (row) => row.kind || <span className="text-dc-faint">—</span> },
              { key: "bot_count", label: "Bots", numeric: true, hint: "Our bots in it", cell: (row) => <span title={row.bots.join(", ")}>{count(row.bot_count)}</span> },
              { key: "app_list", label: "Our apps", cell: (row) => row.app_list },
            ]}
          />
        ) : (
          <Empty>{withBot.length ? "Shows after the next count: Discord's member counts are read every 6 hours." : "No server has an outside bot yet."}</Empty>
        )}
      </Card>
    </div>
  );
}

type LargestRow = OpsServer & { id: string; language: string; kind: string; bot_count: number; app_list: string };
/** The ten biggest servers with a member count, for their table. */
const largest = (servers: OpsServer[]): LargestRow[] =>
  servers
    .filter((server) => server.members !== null)
    .sort((a, b) => b.members! - a.members!)
    .slice(0, 10)
    .map((server) => ({
      ...server, id: server.guild, language: server.locale ? languageOf(server.locale) : "", kind: serverKind(server), bot_count: server.bots.length,
      app_list: server.apps.map((app) => (app.startsWith("own app: ") ? app.slice("own app: ".length) : "Shared camel app")).join(", "),
    }));
