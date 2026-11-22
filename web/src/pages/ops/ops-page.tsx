import { useIsFetching, useQueries, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { api, ApiError } from "@/api";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { kpis, takeaway, tokensLine } from "@/lib/ops";
import { useTabIdentity, type TabIdentity } from "@/lib/use-tab-identity";
import { cn } from "@/lib/utils";
import { ConnectCard } from "./connect-card";
import { CreatorsTab } from "./creators-tab";
import { GROWTH_VIEW, GrowthTab, type GrowthView } from "./growth-tab";
import { HealthTab } from "./health-tab";
import { MONEY_VIEW, MoneyTab, type MoneyView } from "./money-tab";
import { NotAllowed } from "./not-allowed";
import { FOCUS, OPS_OPTIONS, opsKey } from "./parts";
import { SPEND_VIEW, type SpendView } from "./spend-section";
import { SUPPORT_VIEW, SupportTab, type SupportView } from "./support-tab";
import { TRIAGE_VIEW, TriageTab, type TriageView } from "./triage-tab";
import { USAGE_VIEW, UsageTab, type UsageView } from "./usage-tab";

/**
 * The team's dashboard (`/ops`): how camelBots is used, and how it is doing, from the same rows as /ops/mcp's tools
 * (GET /api/ops/:tool), for the team only (OPS_MCP_USERS). Not in the app's navigation: its address, or the account
 * menu for the team. Outside users are everyone but the team's accounts. Seven tabs, each in the address (`?tab=`) so
 * it can be linked: Growth (the default), Usage, Money (paid credits), Creators, Support, Health and Triage (the alert-triage
 * agent's issues). A tab
 * reads its tools when it opens; the header's accounts, bots and health are read for every tab. Under every tab, how to
 * add /ops/mcp to the team's AI clients (ConnectCard).
 */

export const OPS_TABS = [
  { value: "growth", label: "Growth" },
  { value: "usage", label: "Usage" },
  { value: "money", label: "Money" },
  { value: "creators", label: "Creators" },
  { value: "support", label: "Support" },
  { value: "health", label: "Health" },
  { value: "triage", label: "Triage" },
] as const;
export type OpsTab = (typeof OPS_TABS)[number]["value"];

const forbidden = (query: UseQueryResult) => query.error instanceof ApiError && query.error.status === 403;
/** Kept open in a tab: an amber icon, and "Ops" first so a narrow tab still shows it. */
const OPS_TAB: TabIdentity = { title: "Ops · Camel", svg: "/favicon-ops.svg", png: "/favicon-32-ops.png" };

export function OpsPage({ tab, onTab }: { tab: OpsTab; onTab: (tab: OpsTab, replace: boolean) => void }) {
  const client = useQueryClient();
  /** Where the tab bar sits in the page before it sticks. */
  const anchor = useRef<HTMLDivElement>(null);
  /** How the last tab was picked: a click or tap is a step Back returns from; the arrow keys walking the tabs aren't. */
  const input = useRef<"pointer" | "key">("pointer");
  // Each tab's choices, kept here: a tab's content goes when another opens, and comes back as it was left.
  const [growthView, setGrowthView] = useState<GrowthView>(GROWTH_VIEW);
  const [usageView, setUsageView] = useState<UsageView>(USAGE_VIEW);
  const [spendView, setSpendView] = useState<SpendView>(SPEND_VIEW);
  const [moneyView, setMoneyView] = useState<MoneyView>(MONEY_VIEW);
  const [supportView, setSupportView] = useState<SupportView>(SUPPORT_VIEW);
  const [triageView, setTriageView] = useState<TriageView>(TRIAGE_VIEW);
  const [users, bots, health] = useQueries({
    queries: [
      { queryKey: opsKey("users"), queryFn: () => api.ops.users(), ...OPS_OPTIONS },
      { queryKey: opsKey("bots"), queryFn: () => api.ops.bots(), ...OPS_OPTIONS },
      { queryKey: opsKey("health"), queryFn: () => api.ops.health(), ...OPS_OPTIONS },
    ],
  });
  const fetching = useIsFetching({ queryKey: ["ops"] }) > 0;
  const allowed = ![users, bots, health].some(forbidden);
  // Only the dashboard itself: the "not allowed" page keeps the app's icon and title.
  useTabIdentity(allowed ? OPS_TAB : null);
  // Taken off the list since the page opened: nothing more shows.
  if (!allowed) return <NotAllowed />;
  const updated = Math.max(users.dataUpdatedAt, bots.dataUpdatedAt, health.dataUpdatedAt);
  const figures = users.data && bots.data ? kpis(users.data, bots.data) : null;

  /** A tab picked lower down the page starts at its top, under the tab bar; one picked at the top stays put. */
  const pick = (value: string) => {
    onTab(value as OpsTab, input.current === "key");
    const top = anchor.current ? anchor.current.getBoundingClientRect().top + window.scrollY : 0;
    if (window.scrollY > top) window.scrollTo({ top });
  };
  /** Once Usage has drawn it: `selector`'s element in view (and focused, when it can be). */
  const reveal = (selector: string) => {
    let tries = 0;
    const find = () => {
      const found = document.querySelector<HTMLElement>(selector);
      if (!found) return void (++tries < 30 && requestAnimationFrame(find));
      found.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      found.focus({ preventScroll: true });
    };
    requestAnimationFrame(find);
  };
  /** A person in Health's spend or Support: their row in Usage's Top builders, opened (the team's shown when they are). */
  const showPerson = (id: string, team: boolean) => {
    setUsageView((prev) => ({ ...prev, people: { query: "", team: prev.people.team || team }, open: new Set(prev.open).add(id) }));
    input.current = "pointer";
    pick("usage");
    reveal(`#top-builders [data-row="${CSS.escape(id)}"] button[aria-expanded]`);
  };
  /** A bot in Health's spend or Support: Usage's bots table, searched for it. */
  const showBot = (bot: { id: string; name: string | null; team: boolean }) => {
    setUsageView((prev) => ({ ...prev, bots: { query: bot.name ?? "", team: prev.bots.team || bot.team }, category: null }));
    input.current = "pointer";
    pick("usage");
    reveal(`#all-bots [data-row="${CSS.escape(bot.id)}"]`);
  };

  return (
    <main className="mx-auto grid w-full max-w-6xl px-4 pt-5 pb-14 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-3 pb-3.5">
        <div className="min-w-0">
          <Link to="/" className="text-xs text-muted-foreground hover:text-foreground hover:underline">Camel</Link>
          <h1 className="text-2xl font-semibold text-dc-strong">camelBots ops</h1>
          {/* A div, not a p: while it loads it holds the skeleton's div. */}
          <div className="mt-1 max-w-[75ch] text-sm text-foreground" aria-live="polite">
            {figures ? (
              <>
                {takeaway(figures, false)}
                {tokensLine(figures) ? (
                  <>
                    {" "}
                    {/* Whose: Top builders, searched for them. */}
                    <button
                      type="button"
                      onClick={() => {
                        setUsageView((prev) => ({ ...prev, people: { ...prev.people, query: "needs a new token" } }));
                        input.current = "pointer";
                        pick("usage");
                      }}
                      className={cn("rounded text-left underline decoration-input underline-offset-[3px] hover:text-dc-strong hover:decoration-muted-foreground", FOCUS)}
                    >
                      {tokensLine(figures)}
                    </button>
                  </>
                ) : null}
              </>
            ) : users.isError || bots.isError ? "Failed to load" : <Skeleton className="h-4 w-80 max-w-full" />}
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
          {updated ? <span>Updated {new Date(updated).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</span> : null}
          <Button variant="grey" size="sm" disabled={fetching} onClick={() => void client.invalidateQueries({ queryKey: ["ops"] })}>
            <RefreshCw className={cn(fetching && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </header>

      <Tabs value={tab} onValueChange={pick} className="gap-0">
        <div ref={anchor} aria-hidden />
        {/* Held at the top as the page scrolls, on the page's black, so a tab is always one click away. */}
        <div className="sticky top-0 z-20 -mx-4 mb-5 bg-background px-4 pt-2 sm:-mx-6 sm:px-6">
          <TabsList
            variant="underline" aria-label="Dashboard sections"
            onPointerDownCapture={() => (input.current = "pointer")} onKeyDownCapture={() => (input.current = "key")}
          >
            {OPS_TABS.map((entry) => (
              <TabsTrigger key={entry.value} value={entry.value}>
                {entry.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {/* A panel reached with Tab shows its ring, with room, as everything here does. */}
        <TabsContent value="growth" className={cn("rounded-md", FOCUS)}>
          <GrowthTab users={users} bots={bots} view={growthView} setView={setGrowthView} />
        </TabsContent>
        <TabsContent value="usage" className={cn("rounded-md", FOCUS)}>
          <UsageTab users={users} bots={bots} health={health} view={usageView} setView={setUsageView} />
        </TabsContent>
        <TabsContent value="money" className={cn("rounded-md", FOCUS)}>
          <MoneyTab view={moneyView} setView={setMoneyView} />
        </TabsContent>
        <TabsContent value="creators" className={cn("rounded-md", FOCUS)}>
          <CreatorsTab />
        </TabsContent>
        <TabsContent value="support" className={cn("rounded-md", FOCUS)}>
          <SupportTab users={users} bots={bots} view={supportView} setView={setSupportView} onPerson={showPerson} onBot={showBot} />
        </TabsContent>
        <TabsContent value="health" className={cn("rounded-md", FOCUS)}>
          <HealthTab health={health} spendView={spendView} setSpendView={setSpendView} onPerson={showPerson} onBot={showBot} />
        </TabsContent>
        <TabsContent value="triage" className={cn("rounded-md", FOCUS)}>
          <TriageTab view={triageView} setView={setTriageView} onPerson={showPerson} />
        </TabsContent>
      </Tabs>
      <ConnectCard />
    </main>
  );
}
