import { ChevronDown, Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { BotBudget } from "@/api";
import { useSetBotBudget } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { budgetLine, budgetSteps, usdText } from "@/lib/budget";
import { cn } from "@/lib/utils";

/**
 * Raise the bot's daily AI budget: the steps above it up to the cap, each a click (the server sets at most the cap, and
 * the bot's next AI call has it). At the cap, it says so instead.
 */
export function RaiseBudget({ botId, budget, className }: { botId: string; budget: BotBudget; className?: string }) {
  const set = useSetBotBudget(botId);
  const steps = budgetSteps(budget.dailyUsd, budget.maxUsd);
  if (!steps.length) return <span className="text-[13px] text-muted-foreground">That's the most a bot can have ({usdText(budget.maxUsd)} a day).</span>;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="blurple" className={cn("h-7 gap-1.5 px-2.5 text-[13px]", className)} disabled={set.isPending}>
          {set.isPending ? <Loader2 className="animate-spin" /> : null}
          Raise limit
          <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">A day, up to {usdText(budget.maxUsd)}</DropdownMenuLabel>
        {steps.map((usd) => (
          <DropdownMenuItem key={usd} onSelect={() => set.mutate(usd, { onSuccess: (next) => toast(`AI budget is now ${usdText(next.dailyUsd)} a day`) })}>
            {usdText(usd)} a day
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The bot's AI use today on its page: "AI use today: $X of $Y (resets in N h)", the control to raise it, and all the
 * owner's bots against their daily ceiling. Nothing for a bot that doesn't use AI.
 */
export function AiBudgetTile({ botId, budget }: { botId: string; budget: BotBudget | undefined }) {
  if (!budget?.usesAi) return null;
  const share = budget.dailyUsd > 0 ? Math.min(1, budget.usedUsd / budget.dailyUsd) : 1;
  return (
    <div className="grid gap-1.5 rounded-xl border bg-card px-4 py-3 md:col-span-2" data-testid="ai-budget">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 flex-1 text-sm font-semibold text-dc-strong">{budgetLine(budget)}</p>
        <RaiseBudget botId={botId} budget={budget} />
      </div>
      <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-secondary">
        <div className={cn("h-full rounded-full", share >= 1 ? "bg-warning" : "bg-brand")} style={{ width: `${Math.round(share * 100)}%` }} />
      </div>
      <span className="text-xs text-muted-foreground">
        All your bots today: {usdText(budget.owner.usedUsd)} of {usdText(budget.owner.maxUsd)}
      </span>
    </div>
  );
}
