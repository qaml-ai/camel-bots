import { useQuery } from "@tanstack/react-query";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { api, type OpsSpendBot, type OpsSpendPerson } from "@/api";
import { Skeleton } from "@/components/ui/skeleton";
import { SPEND_KINDS, count, money, spendBars, spendNotes, spendTiles, type SpendTile } from "@/lib/ops";
import { cn } from "@/lib/utils";
import { Meter, SpendChart, Stat, spendColor } from "./charts";
import { Card, Choice, Empty, FOCUS, Figure, Hint, OPS_OPTIONS, Pill, SectionHead, Table, Toggle, opsKey, toolMissing, type ColumnDef } from "./parts";

/**
 * Health's Spend: what camelBots' AI cost each UTC day and what it went to (the `spend` tool, src/ops/spend.ts), the
 * month at its pace against camelRun's cap, spend per active builder and per bot used, and who and which bots spent the
 * most. The team's accounts are kept apart unless counted in. A person or bot links to them in Usage.
 */

export const SPEND_RANGES = [7, 30, 90] as const;
/** What the section shows, kept by the page while another tab is open. */
export interface SpendView {
  days: number;
  /** The team's accounts counted in with everyone's. */
  team: boolean;
}
export const SPEND_VIEW: SpendView = { days: 30, team: false };

/** A name that opens its row in Usage. */
function Link({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={cn("rounded text-left underline decoration-input underline-offset-[3px] hover:text-dc-strong hover:decoration-muted-foreground", FOCUS)}>
      {children}
    </button>
  );
}

const moneyCell = (value: number) => <span className={cn(!value && "text-dc-faint")}>{money(value)}</span>;

function Tile({ tile, loading }: { tile: SpendTile | null; loading: ReactNode }) {
  return (
    <Stat label={tile?.label ?? ""} title={tile?.definition} sub={tile?.sub}>
      {tile ? tile.value : loading}
      {tile?.share != null ? <Meter share={tile.share} label="This month's spend at this pace, of camelRun's cap" /> : null}
    </Stat>
  );
}

export function SpendSection({ view, setView, onPerson, onBot }: {
  view: SpendView; setView: Dispatch<SetStateAction<SpendView>>;
  /** Open a person's row in Usage's Top builders; a bot's in its bots table. */
  onPerson: (id: string, team: boolean) => void; onBot: (bot: OpsSpendBot) => void;
}) {
  const { days, team } = view;
  const spend = useQuery({ queryKey: opsKey("spend", `${days}:${team ? "with-team" : "outside"}`), queryFn: () => api.ops.spend(days, team), ...OPS_OPTIONS });
  const data = spend.data;
  const chart = data ? spendBars(data) : null;
  const notes = data ? spendNotes(data) : [];
  const tiles = data ? spendTiles(data) : null;
  const missing = toolMissing(spend.error);
  const placeholder = spend.isPending ? <Skeleton className="h-8 w-20" /> : "—";
  const labels = ["This month, at this pace", `In these ${days} days`, "Per active builder", "Per bot used"];
  const who = team ? "Team accounts are counted in with everyone's." : "Team accounts are kept apart.";

  const PEOPLE: ColumnDef<OpsSpendPerson>[] = [
    {
      key: "name", label: "Person", hint: "Click to see their row in Usage",
      cell: (row) => <><Link onClick={() => onPerson(row.id, row.team)}>{row.name ?? row.id}</Link>{row.team ? <Pill tone="team">team</Pill> : null}</>,
    },
    { key: "builder_usd", label: "camel‑builder", numeric: true, hint: "Their chats with camel-builder, and its helpers working on their bots", cell: (row) => moneyCell(row.builder_usd) },
    { key: "previews_usd", label: "Test runs", numeric: true, hint: "The AI their bots used while they tried them out before publishing", cell: (row) => moneyCell(row.previews_usd) },
    { key: "bots_usd", label: "Their bots' AI", numeric: true, hint: "What their published bots' own AI cost in Discord", cell: (row) => moneyCell(row.bots_usd) },
    { key: "total_usd", label: "Total", numeric: true, hint: "All three together", cell: (row) => <b className="font-semibold text-dc-strong">{money(row.total_usd)}</b> },
  ];
  const BOTS: ColumnDef<OpsSpendBot>[] = [
    {
      key: "name", label: "Bot", hint: "Click to see it in Usage",
      cell: (row) => (
        <>
          {row.deleted ? <span className="text-muted-foreground">{row.name ?? "A deleted bot"}</span> : <Link onClick={() => onBot(row)}>{row.name ?? "(unnamed)"}</Link>}
          {row.deleted ? <Pill>deleted</Pill> : null}
          {row.team ? <Pill tone="team">team</Pill> : null}
        </>
      ),
    },
    {
      key: "owner", label: "Owner", hint: "Click to see their row in Usage",
      cell: (row) => (row.owner && row.owner_id ? <Link onClick={() => onPerson(row.owner_id!, row.team)}>{row.owner}</Link> : <span className="text-dc-faint">—</span>),
    },
    { key: "usd", label: "Its own AI", numeric: true, hint: "What the bot's AI cost in Discord: answers, images, voice notes and its agents", cell: (row) => <b className="font-semibold text-dc-strong">{money(row.usd)}</b> },
    { key: "days", label: "Days it used AI", numeric: true, hint: "Of the days shown", cell: (row) => (row.days === undefined ? <span className="text-dc-faint">—</span> : count(row.days)) },
  ];

  return (
    <>
      <SectionHead
        title="Spend"
        tools={
          <div className="flex flex-wrap items-center gap-3">
            <Toggle id="spend-team" label="Count team accounts" checked={team} onChange={(next) => setView((prev) => ({ ...prev, team: next }))} />
            <Choice label="Spend days shown" options={SPEND_RANGES.map((value) => ({ value, label: `${value} days` }))} value={days} onChange={(next) => setView((prev) => ({ ...prev, days: next }))} />
          </div>
        }
      >
        What camelBots' AI cost each UTC day, and what it went to. {who}
      </SectionHead>
      <section aria-label="Spend figures" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {tiles
          ? tiles.map((tile) => <Tile key={tile.key} tile={tile} loading={placeholder} />)
          : labels.map((label) => (
            <Stat key={label} label={label} sub={missing ? "Shows once the server is updated" : undefined}>{placeholder}</Stat>
          ))}
      </section>
      <Card
        title="Spend per day"
        note="camelRun's total each UTC day (today's so far), split by what it went to. Each dollar is in one part; what we can't match to anyone is grey."
        query={spend}
        figure={data && data.summary.window.camelrun_days ? <Figure value={money(data.summary.window.camelrun_usd)}>in {count(days)} days</Figure> : null}
      >
        {chart ? (
          <>
            {chart.bars.some((bar) => bar.total || chart.kinds.some((kind) => bar.parts[kind] > 0)) ? (
              <SpendChart data={chart} />
            ) : (
              <Empty>Nothing was spent in these days, or nothing has been read yet: camelRun's total is read every 5 minutes.</Empty>
            )}
            {notes.map((note) => <Hint key={note}>{note}</Hint>)}
            <details className="mt-2.5 text-xs text-muted-foreground">
              <summary className={cn("w-fit cursor-pointer rounded hover:text-foreground", FOCUS)}>What each part means</summary>
              <dl className="mt-2 grid max-w-[90ch] grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
                {SPEND_KINDS.map((kind) => (
                  <div key={kind.key} className="contents">
                    <dt className="flex items-center gap-1.5 text-foreground">
                      <span aria-hidden className="size-2.5 rounded-[2px]" style={{ background: spendColor(kind.key) }} />
                      {kind.label}
                    </dt>
                    <dd>{kind.definition}</dd>
                  </div>
                ))}
              </dl>
            </details>
          </>
        ) : null}
      </Card>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card
          title="Top spenders"
          note={`Who drove the most spend in these ${days} days: their camel-builder chats, their test runs, and their published bots' own AI. Click a name to see them in Usage.`}
          query={spend}
        >
          {data ? (
            <Table
              label="Top spenders" rows={data.people ?? []} columns={PEOPLE} initial={{ key: "total_usd", dir: -1 }} maxHeight="26rem"
              empty={`Nobody${team ? "" : " outside the team"} spent anything in these ${days} days.`}
            />
          ) : null}
        </Card>
        <Card
          title="Most expensive bots"
          note={`Published bots whose own AI cost the most in these ${days} days, in Discord. What they cost while being built and tried out is their owner's, under Top spenders.`}
          query={spend}
        >
          {data ? (
            <Table
              label="Most expensive bots" rows={data.bots ?? []} columns={BOTS} initial={{ key: "usd", dir: -1 }} maxHeight="26rem"
              empty={`No bot${team ? "" : " outside the team"} used AI in these ${days} days.`}
            />
          ) : null}
        </Card>
      </div>
    </>
  );
}
