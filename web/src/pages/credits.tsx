import { Bot, ChartColumn, ChevronDown, Coins, Hammer, History } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import type { CreditLedger, CreditRange } from "@/api";
import { useCredits } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { Way } from "@/pages/free-credits";
import { openPaywall } from "@/lib/paywall";
import {
  columnLabel, credits, dateTime, expiringLine, historyName, lotLine, poolName, RESOURCES, resetsIn, resourceName, shortDate, signedCredits, spendColumns, spendTotals,
} from "@/lib/credit-ledger";
import { cn } from "@/lib/utils";

/**
 * Credits: what a person holds and what used it (GET /api/credits, read from camelRun each time). Their paid credits and
 * the lots they're in (the plan's month expires; packs and earned credits don't); each free day's pool (camel-builder
 * and every bot) with what is left until midnight UTC; their spend by bot and resource over the last day or week; and
 * every entry that moved their credits, one by one. Its words are in the person's language (docs/localization.md); an
 * entry's own words (camelRun's description, our reference) are data and shown as they are.
 */
export function CreditsPage({ embedded = false }: { embedded?: boolean }) {
  const { t } = useI18n();
  const [range, setRange] = useState<CreditRange>("day");
  const [pages, setPages] = useState<number[]>([]);
  const ledger = useCredits(range);
  if (ledger.isError) return <p role="alert" className={embedded ? undefined : "p-6"}>{t("Your credits couldn't be read just now. Try again in a minute.")}</p>;
  if (!ledger.data) return embedded ? <div className="min-h-60" aria-busy="true" /> : <main className="min-h-dvh" aria-busy="true" />;
  return <CreditsView ledger={ledger.data} range={range} onRange={setRange} older={pages} onOlder={next => setPages(list => [...list, next])} embedded={embedded} />;
}

/** `embedded`: inside Settings (pages/settings), whose own heading names it: the sections only. */
export function CreditsView({ ledger, range, onRange, older, onOlder, now = Date.now(), embedded = false }: {
  ledger: CreditLedger; range: CreditRange; onRange(range: CreditRange): void; older: number[]; onOlder(next: number): void; now?: number; embedded?: boolean;
}) {
  const { t } = useI18n();
  const sections = (
    <>
      <Balance ledger={ledger} />
      <Today ledger={ledger} now={now} />
      <Spend ledger={ledger} range={range} onRange={onRange} />
      <HistoryList ledger={ledger} older={older} onOlder={onOlder} />
    </>
  );
  if (embedded) return <div className="grid content-start gap-3">{sections}</div>;
  return (
    <main className="mx-auto grid w-full max-w-[720px] content-start gap-3 px-6 py-10 max-md:px-4 max-md:py-6">
      <header className="grid gap-1 pb-1">
        <h1 className="text-2xl leading-tight font-semibold text-dc-strong">{t("Credits")}</h1>
        <p className="text-sm text-muted-foreground">{t("What you hold, what your free AI has left today, and what used it.")}</p>
      </header>
      {sections}
    </main>
  );
}

function Balance({ ledger }: { ledger: CreditLedger }) {
  const { t, locale } = useI18n();
  const buy = useRef<HTMLButtonElement>(null);
  const expiring = expiringLine(ledger, locale);
  return (
    <Way lead icon={Coins} title={t("Your credits")}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid">
          <span className="text-3xl leading-none font-semibold text-dc-strong tabular-nums">{ledger.balance === null ? "—" : credits(ledger.balance, locale)}</span>
          <span className="pt-1 text-muted-foreground">
            {ledger.balance === null ? t("Your balance couldn't be read just now.") : ledger.balance < 0 ? t("You owe these from a refund: your next purchase pays them first.") : t("Spent by camel-builder and every bot once their free AI for the day is used.")}
          </span>
        </div>
        <Button ref={buy} variant="blurple" onClick={() => openPaywall("menu", buy.current)}>{t("Buy credits")}</Button>
      </div>
      {expiring ? <p className="font-medium text-dc-strong">{expiring}</p> : null}
      {ledger.lots?.length ? (
        <ul aria-label={t("Your credits by where they came from")} className="divide-y divide-input rounded-md border border-input bg-card">
          {ledger.lots.map((lot, index) => {
            const line = lotLine(lot, locale);
            return (
              <li key={index} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span className="text-dc-strong">{line.name}</span>
                <span className="text-muted-foreground"><span className="font-medium text-dc-text tabular-nums">{line.credits}</span> · {line.when}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {ledger.lots?.length ? <p className="text-xs text-muted-foreground">{t("Your free AI is always used first. After that, camelBot Plus credits go before bought and earned ones, because they end with the month.")}</p> : null}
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
  const { t, locale } = useI18n();
  const today = ledger.today;
  const n = (value: number) => credits(value, locale);
  return (
    <Way icon={Bot} title={t("Free AI today")} tag={today ? t("Back {when}", { when: resetsIn(today.resetsAt, now, locale) }) : undefined}>
      {!today ? <p>{t("Today's free AI couldn't be read just now.")}</p> : (
        <>
          <p className="text-muted-foreground">{t("camel-builder and each bot get their own free AI every day. It is always used before your credits, Plus included. It comes back at midnight UTC.")}</p>
          <ul className="grid gap-3">
            {today.pools.map(row => {
              const name = poolName(ledger, row.pool);
              const left = row.leftCredits > 0 ? t("{left} of {total} left", { left: n(row.leftCredits), total: n(row.freeCredits) }) : t("All {total} used", { total: n(row.freeCredits) });
              return (
                <li key={row.pool} className="grid gap-1.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-medium text-dc-strong">
                      {row.pool === "builder" ? <Hammer aria-hidden className="size-3.5" /> : <Bot aria-hidden className="size-3.5" />}
                      {name}
                    </span>
                    <span className="text-muted-foreground tabular-nums">
                      {row.paidCredits > 0 ? t("{free} · {paid} from your credits", { free: left, paid: n(row.paidCredits) }) : left}
                    </span>
                  </div>
                  <Meter used={row.usedCredits} total={row.freeCredits} label={t("{name}: {used} of {total} free credits used", { name, used: n(row.usedCredits), total: n(row.freeCredits) })} />
                  {row.decide && row.decide.usedCredits > 0 ? (
                    <span className="text-xs text-muted-foreground">{t("Decisions (ctx.decide) have their own {total}: {left} left", { total: n(row.decide.freeCredits), left: n(row.decide.leftCredits) })}</span>
                  ) : null}
                </li>
              );
            })}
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
  const { t, locale } = useI18n();
  const [pool, setPool] = useState<string | null>(null);
  const spend = ledger.spend;
  const columns = spend ? spendColumns(spend, pool) : [];
  const most = Math.max(1, ...columns.map(column => column.total));
  const totals = spend ? spendTotals(spend) : [];
  const shown = new Set(columns.flatMap(column => column.parts.map(part => part.resource)));
  const [hover, setHover] = useState<number | null>(null);
  const focused = hover === null ? null : columns[hover];
  const n = (value: number) => credits(value, locale);
  const part = (resource: Parameters<typeof resourceName>[0], value: number) => t("{resource} {credits}", { resource: resourceName(resource), credits: n(value) });
  return (
    <Way icon={ChartColumn} title={t("What used them")} tag={range === "day" ? t("Last 24 hours") : t("Last 7 days")}>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented value={range} onChange={onRange} options={[["day", t("Day")], ["week", t("Week")]]} label={t("Window")} />
        {/* The browser's own list (best on phones), with Discord's chevron instead of the browser's arrow. */}
        <span className="relative inline-flex min-w-0 max-w-full">
          <select aria-label={t("Which bot")} value={pool ?? ""} onChange={event => setPool(event.target.value || null)} className="h-8 min-w-0 max-w-full appearance-none rounded-md border border-input bg-dc-field pr-8 pl-2.5 text-[13px] text-dc-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <option value="">{t("All bots and camel-builder")}</option>
            {ledger.pools.map(entry => <option key={entry.id} value={entry.id}>{poolName(ledger, entry.id)}</option>)}
          </select>
          <ChevronDown aria-hidden className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        </span>
      </div>
      {!spend ? <p>{t("Your spend couldn't be read just now.")}</p> : !columns.some(column => column.total > 0) ? <p className="text-muted-foreground">{t("Nothing used AI in this window.")}</p> : (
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
                  aria-label={t("{when}: {credits} credits ({parts})", { when: columnLabel(column.at, range, locale), credits: n(column.total), parts: column.parts.map(entry => part(entry.resource, entry.credits)).join(", ") })}
                >
                  <div className={cn("flex flex-col-reverse gap-[2px] overflow-hidden rounded-t-[4px]", hover === index && "opacity-80")} style={{ height: `${(column.total / most) * 100}%` }}>
                    {column.parts.map(entry => <div key={entry.resource} style={{ flexGrow: entry.credits, background: SERIES[entry.resource] }} />)}
                  </div>
                </div>
              ))}
            </div>
            {focused && focused.total > 0 ? (
              <div role="status" className={cn("pointer-events-none absolute top-0 grid gap-0.5 rounded-md border border-input bg-card px-2.5 py-1.5 text-xs shadow-md", hover! < columns.length / 2 ? "right-0" : "left-0")}>
                <span className="font-medium text-dc-strong">{t("{when} · {credits} credits", { when: range === "day" ? dateTime(focused.at, locale) : shortDate(focused.at, locale), credits: n(focused.total) })}</span>
                {focused.parts.map(entry => (
                  <span key={entry.resource} className="flex items-center gap-1.5 text-dc-text">
                    <span aria-hidden className="size-2 rounded-[2px]" style={{ background: SERIES[entry.resource] }} />{t("{resource}: {credits}", { resource: resourceName(entry.resource), credits: n(entry.credits) })}
                  </span>
                ))}
              </div>
            ) : null}
            <div className="flex justify-between pt-1 text-[11px] text-muted-foreground">
              <span>{columnLabel(columns[0]!.at, range, locale)}</span>
              <span>{columnLabel(columns.at(-1)!.at, range, locale)}</span>
            </div>
          </div>
          <ul aria-label={t("Legend")} className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-dc-text">
            {RESOURCES.filter(resource => shown.has(resource)).map(resource => (
              <li key={resource} className="flex items-center gap-1.5"><span aria-hidden className="size-2.5 rounded-[2px]" style={{ background: SERIES[resource] }} />{resourceName(resource)}</li>
            ))}
          </ul>
          <table className="w-full table-fixed text-left text-[13px]">
            <caption className="sr-only">{t("Credits used by each bot and resource in this window")}</caption>
            <thead className="text-xs text-muted-foreground"><tr><th className="w-[30%] py-1 font-medium">{t("Bot")}</th><th className="py-1 font-medium">{t("Used on")}</th><th className="w-[18%] py-1 text-right font-medium">{t("Credits")}</th></tr></thead>
            <tbody className="divide-y divide-input">
              {totals.filter(row => !pool || row.pool === pool).map(row => (
                <tr key={row.pool}>
                  <td className="py-1.5 pr-2 align-top break-words text-dc-strong">{poolName(ledger, row.pool)}</td>
                  <td className="py-1.5 pr-2 break-words text-muted-foreground">{row.parts.map(entry => part(entry.resource, entry.credits)).join(" · ")}</td>
                  <td className="py-1.5 text-right align-top font-medium text-dc-text tabular-nums">{n(row.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {spend.truncated ? <p className="text-xs text-muted-foreground">{t("This window had more AI calls than one page reads: the oldest of them aren't counted here.")}</p> : null}
        </div>
      )}
    </Way>
  );
}

function Segmented<V extends string>({ value, onChange, options, label }: { value: V; onChange(value: V): void; options: Array<[V, string]>; label: string }) {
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
  const { t } = useI18n();
  return (
    <Way icon={History} title={t("History")}>
      {ledger.history.rows.length ? <HistoryRows rows={ledger.history.rows} /> : <p className="text-muted-foreground">{t("Nothing yet: purchases, your plan's months, rewards and what you spend credits on show here.")}</p>}
      {older.map(before => <OlderPage key={before} before={before} />)}
      {ledger.history.next && !older.length ? <Button variant="grey" className="justify-self-start" onClick={() => onOlder(ledger.history.next!)}>{t("Show older")}</Button> : null}
    </Way>
  );
}

function OlderPage({ before }: { before: number }) {
  const { t } = useI18n();
  const page = useCredits("day", before);
  if (!page.data) return <p className="text-muted-foreground" aria-busy="true">{t("Loading…")}</p>;
  return <HistoryRows rows={page.data.history.rows} />;
}

/** Each entry: its kind in the person's language, then its own words (camelRun's description or our reference) as they are. */
function HistoryRows({ rows }: { rows: CreditLedger["history"]["rows"] }): ReactNode {
  const { locale } = useI18n();
  return (
    <ul className="divide-y divide-input">
      {rows.map(row => (
        <li key={row.id} className="flex items-start justify-between gap-3 py-2">
          <span className="grid min-w-0">
            <span className="break-words text-dc-strong">{historyName(row.kind)}{row.label ? <span className="font-normal text-muted-foreground"> · {row.label}</span> : null}</span>
            <span className="text-xs text-muted-foreground">{dateTime(row.at, locale)}</span>
          </span>
          <span className={cn("font-medium whitespace-nowrap tabular-nums", row.kind === "writeoff" ? "text-muted-foreground" : row.credits > 0 ? "text-dc-green-text" : "text-dc-text")}>
            {row.kind === "writeoff" ? credits(row.credits, locale) : signedCredits(row.credits, locale)}
          </span>
        </li>
      ))}
    </ul>
  );
}
