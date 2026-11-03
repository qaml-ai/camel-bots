import { Bot, ChartColumn, Coins, Hammer, History } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import type { CreditLedger, CreditRange } from "@/api";
import { useCredits } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Way } from "@/pages/free-credits";
import { openPaywall } from "@/lib/paywall";
import {
  columnLabel, credits, dateTime, expiringLine, HISTORY_NAMES, lotLine, poolName, RESOURCE_NAMES, RESOURCES, resetsIn, shortDate, signedCredits, spendColumns, spendTotals,
} from "@/lib/credit-ledger";
import { cn } from "@/lib/utils";

/**
 * Credits: what a person holds and what used it (GET /api/credits, read from camelRun each time). Their paid credits and
 * the lots they're in (the plan's month expires; packs and earned credits don't); each free day's pool (camel-builder
 * and every bot) with what is left until midnight UTC; their spend by bot and resource over the last day or week; and
 * every entry that moved their credits, one by one.
 */
export function CreditsPage() {
  const [range, setRange] = useState<CreditRange>("day");
  const [pages, setPages] = useState<number[]>([]);
  const ledger = useCredits(range);
  if (ledger.isError) return <p role="alert" className="p-6">Your credits couldn't be read just now. Try again in a minute.</p>;
  if (!ledger.data) return <main className="min-h-dvh" aria-busy="true" />;
  return <CreditsView ledger={ledger.data} range={range} onRange={setRange} older={pages} onOlder={next => setPages(list => [...list, next])} />;
}

export function CreditsView({ ledger, range, onRange, older, onOlder, now = Date.now() }: {
  ledger: CreditLedger; range: CreditRange; onRange(range: CreditRange): void; older: number[]; onOlder(next: number): void; now?: number;
}) {
  return (
    <main className="mx-auto grid w-full max-w-[720px] content-start gap-3 px-6 py-10 max-md:px-4 max-md:py-6">
      <header className="grid gap-1 pb-1">
        <h1 className="text-2xl leading-tight font-semibold text-dc-strong">Credits</h1>
        <p className="text-sm text-muted-foreground">What you hold, what your free AI has left today, and what used it.</p>
      </header>
      <Balance ledger={ledger} />
      <Today ledger={ledger} now={now} />
      <Spend ledger={ledger} range={range} onRange={onRange} />
      <HistoryList ledger={ledger} older={older} onOlder={onOlder} />
    </main>
  );
}

function Balance({ ledger }: { ledger: CreditLedger }) {
  const buy = useRef<HTMLButtonElement>(null);
  const expiring = expiringLine(ledger);
  return (
    <Way lead icon={Coins} title="Your credits">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid">
          <span className="text-3xl leading-none font-semibold text-dc-strong tabular-nums">{ledger.balance === null ? "—" : credits(ledger.balance)}</span>
          <span className="pt-1 text-muted-foreground">
            {ledger.balance === null ? "Your balance couldn't be read just now." : ledger.balance < 0 ? "You owe these from a refund: your next purchase pays them first." : "Spent by camel-builder and every bot once their free AI for the day is used."}
          </span>
        </div>
        <Button ref={buy} variant="blurple" onClick={() => openPaywall("menu", buy.current)}>Buy credits</Button>
      </div>
      {expiring ? <p className="font-medium text-dc-strong">{expiring}</p> : null}
      {ledger.lots?.length ? (
        <ul aria-label="Your credits by where they came from" className="divide-y divide-input rounded-md border border-input bg-card">
          {ledger.lots.map((lot, index) => {
            const line = lotLine(lot);
            return (
              <li key={index} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span className="text-dc-strong">{line.name}</span>
                <span className="text-muted-foreground"><span className="font-medium text-dc-text tabular-nums">{line.credits}</span> · {line.when}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {ledger.lots?.length ? <p className="text-xs text-muted-foreground">Credits that expire are spent first.</p> : null}
    </Way>
  );
}

function Meter({ used, total, label }: { used: number; total: number; label: string }) {
  const share = total > 0 ? Math.min(1, used / total) : 0;
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={used} className="h-2 w-full overflow-hidden rounded-full bg-dc-input">
      <div className={cn("h-full rounded-full", share >= 1 ? "bg-dc-red-text" : share >= 0.8 ? "bg-[#eda100]" : "bg-brand")} style={{ width: `${share * 100}%` }} />
    </div>
  );
}

function Today({ ledger, now }: { ledger: CreditLedger; now: number }) {
  const today = ledger.today;
  return (
    <Way icon={Bot} title="Free AI today" tag={today ? `Back ${resetsIn(today.resetsAt, now)}` : undefined}>
      {!today ? <p>Today's free AI couldn't be read just now.</p> : (
        <>
          <p className="text-muted-foreground">camel-builder and each bot get their own free AI every day, used before your credits. It comes back at midnight UTC.</p>
          <ul className="grid gap-3">
            {today.pools.map(row => (
              <li key={row.pool} className="grid gap-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-dc-strong">
                    {row.pool === "builder" ? <Hammer aria-hidden className="size-3.5" /> : <Bot aria-hidden className="size-3.5" />}
                    {poolName(ledger, row.pool)}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {row.leftCredits > 0 ? `${credits(row.leftCredits)} of ${credits(row.freeCredits)} left` : `All ${credits(row.freeCredits)} used`}
                    {row.paidCredits > 0 ? ` · ${credits(row.paidCredits)} from your credits` : ""}
                  </span>
                </div>
                <Meter used={row.usedCredits} total={row.freeCredits} label={`${poolName(ledger, row.pool)}: ${credits(row.usedCredits)} of ${credits(row.freeCredits)} free credits used`} />
                {row.decide && row.decide.usedCredits > 0 ? (
                  <span className="text-xs text-muted-foreground">Decisions (ctx.decide) have their own {credits(row.decide.freeCredits)}: {credits(row.decide.leftCredits)} left</span>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </Way>
  );
}

/** The resources' colors, in their fixed order (validated for color vision in light and dark: lib/credit-ledger RESOURCES). */
const SERIES: Record<string, string> = {
  agent: "var(--series-1)", ai: "var(--series-2)", images: "var(--series-3)", voice: "var(--series-4)", decide: "var(--series-5)", builder: "var(--series-6)", other: "var(--series-7)",
};

function Spend({ ledger, range, onRange }: { ledger: CreditLedger; range: CreditRange; onRange(range: CreditRange): void }) {
  const [pool, setPool] = useState<string | null>(null);
  const spend = ledger.spend;
  const columns = spend ? spendColumns(spend, pool) : [];
  const most = Math.max(1, ...columns.map(column => column.total));
  const totals = spend ? spendTotals(spend) : [];
  const shown = new Set(columns.flatMap(column => column.parts.map(part => part.resource)));
  const [hover, setHover] = useState<number | null>(null);
  const focused = hover === null ? null : columns[hover];
  return (
    <Way icon={ChartColumn} title="What used them" tag={range === "day" ? "Last 24 hours" : "Last 7 days"}>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented value={range} onChange={onRange} options={[["day", "Day"], ["week", "Week"]]} label="Window" />
        <select aria-label="Which bot" value={pool ?? ""} onChange={event => setPool(event.target.value || null)} className="h-8 rounded-md border border-input bg-dc-field px-2 text-[13px] text-dc-text">
          <option value="">All bots and camel-builder</option>
          {ledger.pools.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
      </div>
      {!spend ? <p>Your spend couldn't be read just now.</p> : !columns.some(column => column.total > 0) ? <p className="text-muted-foreground">Nothing used AI in this window.</p> : (
        <div className="viz-root grid gap-2">
          <div className="relative">
            {/* One column per hour (or day), stacked by resource in their fixed order; hover says what each held. */}
            <div className="flex h-36 items-end gap-[2px] border-b border-input" onMouseLeave={() => setHover(null)}>
              {columns.map((column, index) => (
                <div
                  key={column.at}
                  className="flex h-full min-w-0 flex-1 flex-col justify-end"
                  onMouseEnter={() => setHover(index)}
                  onFocus={() => setHover(index)}
                  tabIndex={column.total > 0 ? 0 : -1}
                  aria-label={`${columnLabel(column.at, range)}: ${credits(column.total)} credits${column.parts.map(part => `, ${RESOURCE_NAMES[part.resource]} ${credits(part.credits)}`).join("")}`}
                >
                  <div className={cn("flex flex-col-reverse gap-[2px] overflow-hidden rounded-t-[4px]", hover === index && "opacity-80")} style={{ height: `${(column.total / most) * 100}%` }}>
                    {column.parts.map(part => <div key={part.resource} style={{ flexGrow: part.credits, background: SERIES[part.resource] }} />)}
                  </div>
                </div>
              ))}
            </div>
            {focused && focused.total > 0 ? (
              <div role="status" className={cn("pointer-events-none absolute top-0 grid gap-0.5 rounded-md border border-input bg-card px-2.5 py-1.5 text-xs shadow-md", hover! < columns.length / 2 ? "right-0" : "left-0")}>
                <span className="font-medium text-dc-strong">{range === "day" ? dateTime(focused.at) : shortDate(focused.at)} · {credits(focused.total)} credits</span>
                {focused.parts.map(part => (
                  <span key={part.resource} className="flex items-center gap-1.5 text-dc-text">
                    <span aria-hidden className="size-2 rounded-[2px]" style={{ background: SERIES[part.resource] }} />{RESOURCE_NAMES[part.resource]}: {credits(part.credits)}
                  </span>
                ))}
              </div>
            ) : null}
            <div className="flex justify-between pt-1 text-[11px] text-muted-foreground">
              <span>{columnLabel(columns[0]!.at, range)}</span>
              <span>{columnLabel(columns.at(-1)!.at, range)}</span>
            </div>
          </div>
          <ul aria-label="Legend" className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-dc-text">
            {RESOURCES.filter(resource => shown.has(resource)).map(resource => (
              <li key={resource} className="flex items-center gap-1.5"><span aria-hidden className="size-2.5 rounded-[2px]" style={{ background: SERIES[resource] }} />{RESOURCE_NAMES[resource]}</li>
            ))}
          </ul>
          <table className="w-full text-left text-[13px]">
            <caption className="sr-only">Credits used by each bot and resource in this window</caption>
            <thead className="text-xs text-muted-foreground"><tr><th className="py-1 font-medium">Bot</th><th className="py-1 font-medium">Used on</th><th className="py-1 text-right font-medium">Credits</th></tr></thead>
            <tbody className="divide-y divide-input">
              {totals.filter(row => !pool || row.pool === pool).map(row => (
                <tr key={row.pool}>
                  <td className="py-1.5 pr-2 align-top text-dc-strong">{poolName(ledger, row.pool)}</td>
                  <td className="py-1.5 pr-2 text-muted-foreground">{row.parts.map(part => `${RESOURCE_NAMES[part.resource]} ${credits(part.credits)}`).join(" · ")}</td>
                  <td className="py-1.5 text-right align-top font-medium text-dc-text tabular-nums">{credits(row.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {spend.truncated ? <p className="text-xs text-muted-foreground">This window had more AI calls than one page reads: the oldest of them aren't counted here.</p> : null}
        </div>
      )}
    </Way>
  );
}

function Segmented<T extends string>({ value, onChange, options, label }: { value: T; onChange(value: T): void; options: Array<[T, string]>; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-input bg-dc-input p-0.5">
      {options.map(([option, name]) => (
        <button key={option} type="button" role="radio" aria-checked={value === option} onClick={() => onChange(option)}
          className={cn("rounded px-2.5 py-1 text-xs font-medium", value === option ? "bg-card text-dc-strong shadow-sm" : "text-muted-foreground hover:text-dc-text")}>
          {name}
        </button>
      ))}
    </div>
  );
}

function HistoryList({ ledger, older, onOlder }: { ledger: CreditLedger; older: number[]; onOlder(next: number): void }) {
  return (
    <Way icon={History} title="History">
      {ledger.history.rows.length ? <HistoryRows rows={ledger.history.rows} /> : <p className="text-muted-foreground">Nothing yet: purchases, your plan's months, rewards and what you spend credits on show here.</p>}
      {older.map(before => <OlderPage key={before} before={before} />)}
      {ledger.history.next && !older.length ? <Button variant="grey" className="justify-self-start" onClick={() => onOlder(ledger.history.next!)}>Show older</Button> : null}
    </Way>
  );
}

function OlderPage({ before }: { before: number }) {
  const page = useCredits("day", before);
  if (!page.data) return <p className="text-muted-foreground" aria-busy="true">Loading…</p>;
  return <HistoryRows rows={page.data.history.rows} />;
}

function HistoryRows({ rows }: { rows: CreditLedger["history"]["rows"] }): ReactNode {
  return (
    <ul className="divide-y divide-input">
      {rows.map(row => (
        <li key={row.id} className="flex items-start justify-between gap-3 py-2">
          <span className="grid min-w-0">
            <span className="text-dc-strong">{HISTORY_NAMES[row.kind]}<span className="font-normal text-muted-foreground"> · {row.label}</span></span>
            <span className="text-xs text-muted-foreground">{dateTime(row.at)}</span>
          </span>
          <span className={cn("font-medium whitespace-nowrap tabular-nums", row.kind === "writeoff" ? "text-muted-foreground" : row.credits > 0 ? "text-dc-green-text" : "text-dc-text")}>
            {row.kind === "writeoff" ? credits(row.credits) : signedCredits(row.credits)}
          </span>
        </li>
      ))}
    </ul>
  );
}
