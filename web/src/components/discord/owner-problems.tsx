import { Link } from "@tanstack/react-router";
import { CircleCheck, TriangleAlert, X } from "lucide-react";
import { useDismissProblem, useOwnerProblems } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { problemView } from "@/lib/owner-problems";
import { cn } from "@/lib/utils";

/**
 * Home's banner (docs/discord-ui.md): each of the person's bots on its own Discord app that is down, with the cause and
 * the one step that fixes it, from the same incidents the offline notices are about (GET /api/me/problems). Many owners
 * can't get a DM from camel and have no email on file: this is where they learn it. A problem can be dismissed only once
 * it's back; nothing shows when nothing is wrong (or the list didn't load).
 */
export function OwnerProblems({ className }: { className?: string }) {
  const problems = useOwnerProblems();
  const dismiss = useDismissProblem();
  if (!problems.data?.length) return null;
  return (
    <section aria-label="Problems with your bots" className={cn("grid gap-2", className)}>
      {problems.data.map((problem) => {
        const view = problemView(problem);
        const back = problem.state === "back";
        const Icon = back ? CircleCheck : TriangleAlert;
        return (
          <div
            key={problem.id}
            data-problem={problem.state}
            className={cn(
              "flex flex-wrap items-center gap-3 rounded-md border px-4 py-2.5 text-sm text-foreground",
              back ? "border-success/35 bg-success/10" : "border-warning/35 bg-warning/10",
            )}
          >
            <Icon aria-hidden className={cn("size-[18px] shrink-0", back ? "text-success" : "text-warning")} />
            <p className="min-w-[200px] flex-1">{view.text}</p>
            {view.fix ? (
              <Button asChild variant="blurple" className="h-7 gap-1.5 px-2.5 text-[13px]">
                <Link to="/bots/$botId" params={{ botId: view.fix.botId }} search={view.fix.token ? { fix: "token" } : {}}>
                  {view.fix.label}
                </Link>
              </Button>
            ) : null}
            {view.dismissable ? (
              <Button variant="ghost" size="icon-xs" aria-label={`Dismiss: ${view.text}`} onClick={() => dismiss.mutate(problem.id)}>
                <X aria-hidden />
              </Button>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
