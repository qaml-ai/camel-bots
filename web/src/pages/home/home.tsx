import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import type { Me } from "@/api";
import { useBots } from "@/api/queries";
import { AppHeader } from "@/components/app-header";
import { Skeleton } from "@/components/ui/skeleton";
import { BotCard } from "./bot-card";
import { DescribeBox } from "./describe-box";

export function Home({ me }: { me: Me }) {
  const bots = useBots();
  const empty = bots.data?.length === 0;
  return (
    <div className="min-h-dvh">
      <AppHeader me={me} />
      <main className="mx-auto max-w-5xl px-4 py-10 sm:px-6 sm:py-14">
        {empty ? (
          <div className="mx-auto max-w-2xl pt-6 text-center sm:pt-12">
            <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">Hi {me.name}, what should your first bot do?</h1>
            <p className="mt-3 text-muted-foreground">Describe it like you'd tell a friend. We'll build it and you can try it right away.</p>
            <DescribeBox className="mt-8 text-left" />
          </div>
        ) : (
          <>
            <h1 className="text-2xl font-semibold tracking-tight">Your bots</h1>
            <ul className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-busy={bots.isPending}>
              <li>
                <Link
                  to="/new"
                  className="flex h-full min-h-44 flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed p-5 text-muted-foreground transition-colors hover:border-brand/50 hover:bg-brand-soft/40 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  <span className="grid size-11 place-items-center rounded-xl bg-brand text-brand-foreground shadow-md shadow-brand/30">
                    <Plus className="size-5" />
                  </span>
                  <span className="font-medium text-foreground">New bot</span>
                  <span className="text-sm">Describe it, try it, add it.</span>
                </Link>
              </li>
              {bots.isPending
                ? [0, 1].map((index) => (
                    <li key={index}>
                      <Skeleton className="h-44 rounded-2xl" />
                    </li>
                  ))
                : bots.data?.map((bot) => (
                    <li key={bot.id}>
                      <BotCard bot={bot} />
                    </li>
                  ))}
            </ul>
          </>
        )}
      </main>
    </div>
  );
}
