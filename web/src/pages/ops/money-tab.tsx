import { useQuery } from "@tanstack/react-query";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { api, type OpsMoney, type OpsMoneyDay } from "@/api";
import { Skeleton } from "@/components/ui/skeleton";
import { count, money } from "@/lib/ops";
import { TIER_LIMITS } from "@shared/tiers";
import { DayColumns, HBars, LinesChart, SplitBar, Stat } from "./charts";
import { Card, Choice, Empty, Figure, Hint, OPS_OPTIONS, SectionHead, opsKey, toolMissing } from "./parts";

/**
 * Money: what paid credits sell and cost (the `money` tool, src/ops/money.ts). Sales by product and what we keep after
 * Discord's cut, who buys, Plus and Pro, paid AI against what it cost us, who pays for the AI bill, the credits people
 * hold, bots without the "Made with camelAI" line, refunds, and how many who run out of free AI buy. Test purchases and
 * the team's accounts are left out. Until paid credits launch, it says nothing is sold yet.
 */

export const MONEY_RANGES = [7, 30, 90] as const;
/** What the tab shows, kept by the page while another tab is open. */
export interface MoneyView {
  days: number;
}
export const MONEY_VIEW: MoneyView = { days: 30 };

/** Each product's slot, in order (index.css --chart-*); refunds below zero in the next. */
const PRODUCTS = [
  { key: "pack500", label: "500 credits", price: 4.99, color: "var(--chart-1)" },
  { key: "pack1000", label: "1,050 credits", price: 9.99, color: "var(--chart-2)" },
  { key: "pack2500", label: "2,650 credits", price: 24.99, color: "var(--chart-3)" },
  { key: "plan", label: "Plus and Pro", price: TIER_LIMITS.plus.priceUsd, color: "var(--chart-4)" },
] as const;
const REFUNDED = { label: "Refunded", color: "var(--chart-5)" };

const signedMoney = (value: number) => (value < 0 ? `−${money(-value)}` : money(value));
const credits = (value: number) => count(Math.round(value));
/** A share in whole percent; one above 0 that would round to 0% says so. */
const percent = (share: number) => (share > 0 && share < 0.005 ? "under 1%" : `${Math.round(share * 100)}%`);
const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
/** A product's sales that day, in dollars at list price. */
const sold = (row: OpsMoneyDay, key: (typeof PRODUCTS)[number]["key"]) =>
  Math.round((key === "plan" ? row.plan_new + row.plan_renewed : row[key]) * PRODUCTS.find((product) => product.key === key)!.price * 100) / 100;

/** Anything holding purchases up now, in words (the purchases tool's state): none, nothing said. */
function processing(data: OpsMoney): string[] {
  const { events_waiting: waiting, events_failing: failing, unconsumed, skus_wrong_at: wrong } = data.summary.processing;
  return [
    ...(failing ? [`${plural(failing, "purchase event")} from Discord failed and ${failing === 1 ? "waits" : "wait"} to be tried again.`] : waiting > 5 ? [`${count(waiting)} purchase events from Discord are waiting to be handled.`] : []),
    ...(unconsumed ? [`${plural(unconsumed, "pack")} ${unconsumed === 1 ? "was" : "were"} granted but not used up in Discord yet. Nobody can buy that pack again until it is.`] : []),
    ...(wrong ? ["A product's SKU doesn't match what Discord lists. Its purchases wait until it is fixed."] : []),
  ];
}

export function MoneyTab({ view, setView }: { view: MoneyView; setView: Dispatch<SetStateAction<MoneyView>> }) {
  const { days } = view;
  const query = useQuery({ queryKey: opsKey("money", days), queryFn: () => api.ops.money(days), ...OPS_OPTIONS });
  const data = query.data;
  const s = data?.summary;
  const rows = data?.rows ?? [];
  const dates = rows.map((row) => row.day);
  const unsold = s ? s.first_sale_at === null : false;
  const placeholder = query.isPending ? <Skeleton className="h-8 w-20" /> : "—";
  const missing = toolMissing(query.error);
  const none = (words: ReactNode) => <Empty>{unsold ? "No sales yet." : words}</Empty>;

  const tiles: Array<{ label: string; title: string; value: ReactNode; sub?: ReactNode }> = s ? [
    {
      label: "Sales", title: "Sales of packs and of Plus and Pro plans in these days, at Discord's list prices, before refunds.",
      value: money(s.gross_usd), sub: unsold ? "No sales yet." : `${money(s.kept_usd)} kept after Discord's cut and refunds.`,
    },
    {
      label: "Buyers", title: "People who bought a pack or started Plus or Pro in these days. Renewals aren't buying.",
      value: count(s.buyers),
      sub: unsold
        ? "No sales yet."
        : `${count(s.first_buyers)} bought for the first time. ${s.buyer_share === null ? "No active builders in these days." : `${percent(s.buyer_share)} of active builders bought.`}`,
    },
    {
      label: "Plus and Pro", title: "Plans live now. A cancelled plan stays live until its paid month ends.",
      value: count(s.plans.active),
      sub: unsold ? "No sales yet." : `${count(s.plans.new)} new and ${count(s.plans.renewed)} renewed in these days. ${count(s.plans.cancelling)} cancelled, paid to the month's end.`,
    },
    {
      label: "Left after AI", title: "What we kept from sales in these days, less what AI paid with credits cost us. Invite credits are spent from the same balances, so their AI counts here with no sale behind it.",
      value: s.paid.margin_usd === null ? "—" : signedMoney(s.paid.margin_usd),
      sub: s.paid.read_from === null
        ? "Shows once people's balances are read."
        : `${money(s.kept_usd)} kept, less ${money(s.paid.cost_usd)} of AI.${s.paid.invite_credits ? ` Invites gave ${credits(s.paid.invite_credits)} credits.` : ""}`,
    },
    {
      label: "Credits not spent yet", title: "Credits in people's balances now: what we still owe in AI.",
      value: s.held ? credits(s.held.credits) : "—",
      sub: s.held ? `About ${money(s.held.cost_usd)} of AI at our cost. ${plural(s.held.people, "person holds", "people hold")} them.` : "Shows once people's balances are read.",
    },
    {
      label: "Refunds", title: "Purchases Discord refunded in these days.",
      value: count(s.refunds),
      sub: !s.refunds
        ? "None in these days."
        : `${money(s.refunds_usd)}. ${s.credits_unrecovered ? `${credits(s.credits_unrecovered)} credits were spent already and are owed.` : "All their credits were taken back."}`,
    },
  ] : [];
  const labels = ["Sales", "Buyers", "Plus and Pro", "Left after AI", "Credits not spent yet", "Refunds"];

  // Paid AI by day: what sales kept, and what AI paid with credits cost us.
  const paidDays = rows.some((row) => (row.paid_credits ?? 0) > 0);
  // The AI bill by day: the part paid with credits (at our cost) and the rest.
  const billed = rows.some((row) => row.ai_bill_usd !== null);
  const unpaidShare = s && s.ai_bill.usd > 0 ? (s.ai_bill.usd - s.ai_bill.unpaid_usd) / s.ai_bill.usd : null;
  // Balances by day, from the first day they were read.
  const heldFrom = rows.findIndex((row) => row.held_credits !== null);
  const heldDays = heldFrom < 0 ? [] : rows.slice(heldFrom);
  const lineBots = s ? s.made_with.plan_bots + s.made_with.paid_bots : 0;
  const builderShare = s && s.paid.credits > 0 ? s.paid.builder_credits / s.paid.credits : null;

  return (
    <div className="grid gap-4">
      <SectionHead
        title="Money"
        tools={<Choice label="Days shown" options={MONEY_RANGES.map((value) => ({ value, label: `${value} days` }))} value={days} onChange={(next) => setView((prev) => ({ ...prev, days: next }))} />}
      >
        By UTC day. Prices are Discord's list prices. Test purchases and our own accounts are left out.
      </SectionHead>
      {unsold ? (
        <p className="-mt-2 text-sm text-foreground">No sales yet. Everything here starts with the first purchase once paid credits launch.</p>
      ) : null}
      {data
        ? processing(data).map((line) => (
          <p key={line} role="status" className="-mt-2 text-sm text-warning">{line}</p>
        ))
        : null}
      <section aria-label="Money figures" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {s
          ? tiles.map((tile) => <Stat key={tile.label} label={tile.label} title={tile.title} sub={tile.sub}>{tile.value}</Stat>)
          : labels.map((label) => <Stat key={label} label={label} sub={missing ? "Shows once the server is updated" : undefined}>{placeholder}</Stat>)}
      </section>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card
          title="Sales per day"
          note="What was sold each UTC day at Discord's list prices, by product. Plus and Pro count each month paid, the first and each renewal. Refunds are below zero. Kept is after Discord's cut, about 79% of the price."
          query={query}
          figure={s && !unsold ? <Figure value={money(s.gross_usd)}>in {days} days</Figure> : null}
        >
          {data && rows.some((row) => row.gross_usd > 0 || row.refunds_usd > 0) ? (
            <DayColumns
              dollars
              days={dates}
              series={PRODUCTS.map((product) => ({ label: product.label, color: product.color, values: rows.map((row) => sold(row, product.key)) }))}
              below={[{ ...REFUNDED, values: rows.map((row) => row.refunds_usd) }]}
              more={(index) => [{ label: "Kept after Discord's cut", value: signedMoney(rows[index].kept_usd) }]}
              label={`Sales per day: ${money(s!.gross_usd)} in ${days} days, ${money(s!.kept_usd)} kept`}
            />
          ) : none("No sales in these days.")}
        </Card>

        <Card
          title="Buyers per day"
          note="People who bought a pack or started Plus or Pro that day. A renewal isn't counted. Someone who bought twice that day counts once."
          query={query}
          figure={s && !unsold ? <Figure value={count(s.buyers)}>{s.buyers === 1 ? "person" : "people"} in {days} days</Figure> : null}
        >
          {data && rows.some((row) => row.buyers > 0) ? (
            <DayColumns
              days={dates}
              series={[
                { label: "First purchase", color: "var(--chart-1)", values: rows.map((row) => row.first_buyers) },
                { label: "Bought before", color: "var(--chart-2)", values: rows.map((row) => row.buyers - row.first_buyers) },
              ]}
              label={`Buyers per day: ${count(s!.buyers)} people in ${days} days, ${count(s!.first_buyers)} buying for the first time`}
            />
          ) : none("Nobody bought in these days.")}
        </Card>

        <Card
          title="Plus and Pro per day"
          note="Months paid each UTC day, a first month or a renewal. Below zero are plans whose last month ended. A cancelled plan stays live until its paid month ends."
          query={query}
          figure={s && !unsold ? <Figure value={count(s.plans.active)}>live now</Figure> : null}
        >
          {data && rows.some((row) => row.plan_new || row.plan_renewed || row.plans_ended) ? (
            <DayColumns
              days={dates}
              series={[
                { label: "New", color: "var(--chart-1)", values: rows.map((row) => row.plan_new) },
                { label: "Renewed", color: "var(--chart-2)", values: rows.map((row) => row.plan_renewed) },
              ]}
              below={[{ label: "Ended", color: "var(--chart-4)", values: rows.map((row) => row.plans_ended) }]}
              label={`Plus and Pro per day: ${count(s!.plans.new)} new, ${count(s!.plans.renewed)} renewed and ${count(s!.plans.ended)} ended in ${days} days`}
            />
          ) : none("No paid months for Plus or Pro in these days.")}
        </Card>

        <Card
          title="Sales kept and AI paid with credits"
          note={`What we kept from sales each UTC day after Discord's cut and refunds, and the estimated cost of AI paid with credits.${s?.gpt_multiplier !== undefined ? ` The estimate uses the current GPT multiplier of ${s.gpt_multiplier}× for the whole period.` : ""} Invite credits are spent from the same balances, so their AI counts here with no sale behind it. AI is often spent days after the sale that paid for it.`}
          query={query}
          figure={s && s.paid.margin_usd !== null ? <Figure value={signedMoney(s.paid.margin_usd)}>left after AI in {days} days</Figure> : null}
        >
          {data && paidDays ? (
            <>
              <LinesChart
                dollars
                days={dates}
                lines={[
                  // The chart has no room below zero: a day of refunds alone reads as nothing kept, and the Refunds card has them.
                  { label: "Kept from sales", color: "var(--chart-1)", values: rows.map((row) => Math.max(0, row.kept_usd)) },
                  { label: "Our AI cost", color: "var(--chart-2)", values: rows.map((row) => row.paid_cost_usd ?? 0) },
                ]}
                label={`Paid AI per day: ${credits(s!.paid.credits)} credits spent in ${days} days, ${money(s!.kept_usd)} kept from sales against ${money(s!.paid.cost_usd)} of AI`}
              />
              {builderShare !== null ? <Hint>camel-builder used {percent(builderShare)} of these credits. Bots used the rest.</Hint> : null}
              {s!.paid.credits_expired || s!.paid.made_with_credits ? (
                <Hint>
                  Also in these days, {credits(s!.paid.credits_expired)} Plus and Pro credits ended unused and {credits(s!.paid.made_with_credits)} credits took the line off bots.
                  Those cost us nothing.
                </Hint>
              ) : null}
            </>
          ) : s && s.paid.read_from === null ? (
            <Empty>{unsold ? "No sales yet. " : ""}Shows once people's balances are read. They're read from camelRun every 5 minutes while paid credits are on.</Empty>
          ) : none("No credits were spent on AI in these days.")}
        </Card>

        <Card
          title="Who pays for the AI bill"
          note="camelRun's whole AI bill each UTC day. The part paid with credits is what that AI cost us, invite credits included. The rest is free AI and work nobody pays for, like test servers, triage and the bot profiler."
          query={query}
          figure={s && unpaidShare !== null && !unsold ? <Figure value={percent(unpaidShare)}>paid with credits</Figure> : s && s.ai_bill.days ? <Figure value={money(s.ai_bill.usd)}>in {days} days</Figure> : null}
        >
          {data && billed ? (
            <DayColumns
              dollars
              days={dates}
              series={[
                { label: "Paid with credits", color: "var(--chart-1)", values: rows.map((row) => row.paid_cost_usd ?? 0) },
                { label: "Free and everything else", color: "var(--chart-other)", values: rows.map((row) => Math.max(0, Math.round(((row.ai_bill_usd ?? 0) - (row.paid_cost_usd ?? 0)) * 100) / 100)) },
              ]}
              more={(index) => [{ label: "AI bill", value: rows[index].ai_bill_usd === null ? "not known" : money(rows[index].ai_bill_usd) }]}
              label={`AI bill per day: ${money(s!.ai_bill.usd)} in ${days} days, ${money(s!.ai_bill.usd - s!.ai_bill.unpaid_usd)} of it paid with credits`}
            />
          ) : (
            <Empty>camelRun's bill isn't read yet.</Empty>
          )}
        </Card>

        <Card
          title="Credits people hold"
          note="Credits in people's balances at each UTC day's last read, from packs and paid plans. It's what we still owe in AI. Plus and Pro credits left at the month's end go."
          query={query}
          figure={s?.held ? <Figure value={credits(s.held.credits)}>now</Figure> : null}
        >
          {s?.held ? (
            <>
              {heldDays.length > 1 ? (
                <LinesChart
                  days={heldDays.map((row) => row.day)}
                  lines={[{ label: "Not spent yet", color: "var(--chart-1)", values: heldDays.map((row) => Math.round(row.held_credits ?? 0)) }]}
                  label={`Credits held, by day: ${credits(s.held.credits)} now`}
                />
              ) : (
                <Empty>The line shows from the second day balances are read.</Empty>
              )}
              <Hint>
                {s.held.owed_credits
                  ? `${plural(s.held.owing_people, "person owes", "people owe")} ${credits(s.held.owed_credits)} credits, refunded after they were spent. Their next purchase pays it back first.`
                  : "Nobody owes credits from a refund."}
              </Hint>
            </>
          ) : (
            <Empty>{unsold ? "No sales yet. " : ""}Shows once people's balances are read.</Empty>
          )}
        </Card>

        <Card
          title={`Bots without "Made with camelAI"`}
          note={`Published bots whose About me has no "Made with camelAI" line now. Plus takes it off up to ${TIER_LIMITS.plus.madeWithFreeBots} of a person's bots. Pro takes it off all of them. Anyone else pays 100 credits for each 30 days.`}
          query={query}
          figure={s && lineBots ? <Figure value={count(lineBots)}>{lineBots === 1 ? "bot" : "bots"}</Figure> : null}
        >
          {s && lineBots ? (
            <>
              <SplitBar
                unit="bots"
                label="Bots without the line"
                parts={[
                  { label: "Plus and Pro", value: s.made_with.plan_bots, color: "var(--chart-1)" },
                  { label: "Paid with credits", value: s.made_with.paid_bots, color: "var(--chart-2)" },
                ]}
              />
              <Hint>{plural(s.made_with.plan_people, "person has", "people have")} bots without the line through Plus or Pro.</Hint>
            </>
          ) : none("No bots without the line yet.")}
        </Card>

        <Card
          title="Refunds"
          note="Discord refunds a purchase, and we take back the credits it gave. Credits already spent can't be taken back, so the person owes them and their next purchase pays them first."
          query={query}
          figure={s && s.refunds ? <Figure value={count(s.refunds)}>in {days} days</Figure> : null}
        >
          {s && s.refunds ? (
            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[13px]">
              {[
                ["Refunds", count(s.refunds)],
                ["Money refunded", money(s.refunds_usd)],
                ["Credits taken back", credits(s.credits_clawed_back)],
                ["Credits spent already, now owed", credits(s.credits_unrecovered)],
              ].map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-foreground">{label}</dt>
                  <dd className="text-right font-semibold text-dc-strong tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          ) : none("No refunds in these days.")}
        </Card>
      </div>


      <Card
        title="From running out of free AI to buying"
        note={`People who ran out of free AI in the last ${s?.funnel.days ?? 14} days. camel-builder turned them away for the day, or one of their bots used its free AI. Bought counts a purchase within ${s?.funnel.within_days ?? 7} days after they first ran out.`}
        query={query}
        figure={s && s.funnel.ran_out ? <Figure value={percent(s.funnel.bought / s.funnel.ran_out)}>bought</Figure> : null}
      >
        {s && s.funnel.ran_out ? (
          <>
            <HBars
              label="From running out of free AI to buying"
              max={s.funnel.ran_out}
              unit="people"
              items={[
                { key: "ran_out", label: "Ran out of free AI", value: s.funnel.ran_out },
                { key: "bought", label: `Bought within ${s.funnel.within_days} days`, value: s.funnel.bought },
              ]}
            />
            <Hint>
              camel-builder turned away {plural(s.funnel.builder, "person", "people")}. {plural(s.funnel.bots, "person's bot", "people's bots")} used {s.funnel.bots === 1 ? "its" : "their"} free
              AI, and {count(s.funnel.buttons)} of them got a DM with the buy buttons.
            </Hint>
          </>
        ) : (
          <Empty>Nobody ran out of free AI in the last {s?.funnel.days ?? 14} days.</Empty>
        )}
        <Hint>
          Discord tells us only about purchases, so we can't see who opens the store or presses a buy button outside the paywall. camel-builder's refusals don't record whether
          they went to Discord with the buy buttons or to the website. These events are kept 14 days.
        </Hint>
      </Card>

      <Card title="Saw the paywall" query={query}>
        {s?.funnel.paywall ? (
          <>
            <HBars label="Saw the paywall" max={s.funnel.paywall.shown || 1} unit="people" items={[
              { key: "shown", label: "Saw the paywall", value: s.funnel.paywall.shown },
              { key: "clicked", label: "Clicked buy", value: s.funnel.paywall.clicked },
              { key: "bought", label: `Bought within ${s.funnel.within_days} days`, value: s.funnel.paywall.bought },
            ]} />
            <Hint>{s.funnel.paywall.invited} people copied or shared an invite from it.</Hint>
          </>
        ) : null}
      </Card>


      {/* Test Mode's, and the team's own (Discord gives the app's team its products at $0): never sales. */}
      {s && s.tests + (s.team ?? 0) ? (
        <Hint>{plural(s.tests + (s.team ?? 0), "test and team purchase")} in these days {s.tests + (s.team ?? 0) === 1 ? "isn't" : "aren't"} counted.</Hint>
      ) : null}
    </div>
  );
}
