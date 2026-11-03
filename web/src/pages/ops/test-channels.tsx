import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api, type OpsTestServers } from "@/api";
import { Skeleton } from "@/components/ui/skeleton";
import { count } from "@/lib/ops";
import { testServerCard, testServerCaught, testServerDays, testServerPicker, testServerWeek, testServersEmpty } from "@/lib/ops-test-servers";
import { HBars, LinesChart, Stat } from "./charts";
import { Card, Empty, Figure, OPS_OPTIONS, SectionHead, opsKey, toolMissing } from "./parts";

/**
 * Usage's Test channels (docs/test-server-copy.md): whether people try their bots in a copy of their real server, what
 * camel-builder's question and the web picker lead to, and what runs on a copy caught. Outside the team. The figures
 * are the last 7 days; the chart and the cards the last 30.
 */

const WEEK = 7;
const MONTH = 30;
const FILLS = "Fills in as people try their bots in test channels.";
const percent = (share: number | null) => (share === null ? "" : `${Math.round(share * 100)}%`);
const bots = (value: number) => `in ${count(value)} ${value === 1 ? "bot" : "bots"}`;

/** A figure once its query has answered: a placeholder while it reads, a dash when it failed or there is nothing yet. */
function figure(query: UseQueryResult<OpsTestServers>, show: (answer: OpsTestServers) => ReactNode | null): ReactNode {
  if (query.data) return show(query.data) ?? "—";
  return query.isError ? "—" : <Skeleton className="h-8 w-20" />;
}

export function TestChannels() {
  const week = useQuery({ queryKey: opsKey("test_servers", WEEK), queryFn: () => api.ops.testServers(WEEK), ...OPS_OPTIONS });
  const month = useQuery({ queryKey: opsKey("test_servers", MONTH), queryFn: () => api.ops.testServers(MONTH), ...OPS_OPTIONS });
  const figures = week.data ? testServerWeek(week.data) : null;
  const empty = month.data ? testServersEmpty(month.data) : false;
  const days = month.data ? testServerDays(month.data, MONTH) : null;
  const asked = month.data ? testServerCard(month.data) : null;
  const picker = month.data ? testServerPicker(month.data) : null;
  const caught = month.data ? testServerCaught(month.data) : null;
  const missing = toolMissing(week.error);

  return (
    <>
      <SectionHead title="Test channels">Whether people try their bots in a copy of their real server, and what that catches.</SectionHead>
      {missing ? null : (
        <div className="grid gap-3 sm:grid-cols-3">
          <Stat
            label="Testing in their real server" sub="People who tried a bot in its test channel"
            title="In the last 7 days, of the people who tried one of their bots in its test channel themselves, those who tried it in a copy of their real server"
          >
            {figure(week, () => figures!.people.ran ? (
              <>
                {count(figures!.people.onCopy)} of {count(figures!.people.ran)}
                <span className="ml-2 text-sm font-normal text-muted-foreground">{percent(figures!.people.share)}</span>
              </>
            ) : null)}
          </Stat>
          <Stat
            label="Picked by them" sub="The rest were worked out from the one server a bot is in"
            title="Test runs in a copy in the last 7 days, theirs and camel-builder's, that copied a server the person picked"
          >
            {figure(week, () => figures!.picked.copies ? (
              <>
                {percent(figures!.picked.share)}
                <span className="ml-2 text-sm font-normal text-muted-foreground">{count(figures!.picked.picked)} of {count(figures!.picked.copies)} runs</span>
              </>
            ) : null)}
          </Stat>
          <Stat
            label="Copies that failed"
            title="Test runs in the last 7 days that used the made-up server because the copy couldn't be made"
            sub={(
              <ul className="grid gap-0.5">
                {[["camelBot left the server", figures?.failed.gone], ["Discord didn't answer", figures?.failed.noAnswer], ["They don't manage it anymore", figures?.failed.notManager]].map(([label, value]) => (
                  <li key={label} className="flex justify-between gap-3">
                    <span>{label}</span>
                    <span className="text-foreground tabular-nums">{value === undefined ? "" : count(value as number)}</span>
                  </li>
                ))}
              </ul>
            )}
          >
            {figure(week, () => count(figures!.failed.total))}
          </Stat>
        </div>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-[3fr_2fr]">
        <Card
          title="People testing each day"
          note="People who tried a bot in its test channel themselves, each UTC day of the last 30. Someone who tried both that day is on both lines."
          query={month}
        >
          {days && !empty ? (
            <LinesChart
              days={days.days}
              lines={[
                { label: "In a copy of their server", color: "var(--chart-1)", values: days.onCopy },
                { label: "In the made-up server", color: "var(--chart-other)", values: days.onMadeUp },
              ]}
              label={`People testing in a copy of their server and in the made-up server, each day of the last ${MONTH}`}
            />
          ) : (
            <Empty>{FILLS}</Empty>
          )}
        </Card>
        <Card title="What it caught" note="What test runs in a copy flagged, the last 30 days. Without a copy, none of these show." query={month}>
          {caught?.some((entry) => entry.times) ? (
            <HBars
              label="What test runs in a copy caught" unit="times"
              items={caught.map((entry) => ({ key: entry.kind, label: entry.label, value: entry.times, sub: entry.times ? bots(entry.bots) : undefined, definition: entry.definition }))}
            />
          ) : (
            <Empty>{empty ? FILLS : "Nothing yet."}</Empty>
          )}
        </Card>
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card
          title="Which server is this bot for?"
          note="camel-builder asks when it can't tell. The last 30 days."
          query={month}
          figure={asked?.shown ? <Figure value={count(asked.shown)}>shown</Figure> : null}
        >
          {asked?.shown ? (
            <HBars
              label="What people answered camel-builder's question" unit="times" max={asked.shown}
              items={[
                { key: "server", label: "A server", value: asked.server, definition: "One of their servers on the card. The test channel copies it" },
                {
                  key: "another", label: "Another server", value: asked.another, sub: asked.another ? `Of those, ${count(asked.anotherPicked)} picked one` : undefined,
                  definition: "Opens the server picker on the web. Picked one means the test channel then copied a server it didn't before",
                },
                { key: "many", label: "Lots of servers", value: asked.many, definition: "The bot is for many servers, so it copies none" },
                { key: "not-now", label: "Not now", value: asked.notNow },
                { key: "none", label: "No answer", value: asked.none, definition: "Shown, and not answered yet" },
              ]}
            />
          ) : (
            <Empty>{empty ? FILLS : "camel-builder hasn't asked yet."}</Empty>
          )}
        </Card>
        <Card
          title="The server picker"
          note="From the test channel's ⋯ menu, or camel-builder's Another server. The last 30 days."
          query={month}
          figure={picker?.opened ? <Figure value={count(picker.opened)}>opened</Figure> : null}
        >
          {picker?.opened ? (
            <HBars
              label="What people did in the server picker" unit="times" max={Math.max(picker.opened, picker.server + picker.madeUp + picker.add)}
              items={[
                { key: "server", label: "Picked a server", value: picker.server, definition: "The test channel copies it" },
                { key: "made-up", label: "Picked the made-up server", value: picker.madeUp },
                { key: "add", label: "Add camelBot clicked", value: picker.add, definition: "For a server the bot's app isn't in yet. It opens Discord's screen to add it" },
              ]}
            />
          ) : (
            <Empty>{empty ? FILLS : "Nobody has opened it yet."}</Empty>
          )}
        </Card>
      </div>
    </>
  );
}
