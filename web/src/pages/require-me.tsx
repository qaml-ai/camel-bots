import type { ReactNode } from "react";
import type { Me } from "@/api";
import { useMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { pageUi } from "@/lib/ui-flag";
import { SignedOut } from "./discord/signed-out";
import { Landing } from "./landing";

/**
 * Renders its children with the signed-in person, or the page to sign in on: the landing page, or the Discord-style
 * UI's own. `notice`: why the last sign-in didn't finish.
 */
export function RequireMe({ children, notice }: { children: (me: Me) => ReactNode; notice?: string }) {
  const me = useMe();
  if (me.isPending) return <div className="min-h-dvh" aria-busy="true" />;
  if (me.isError)
    return (
      <div className="grid min-h-dvh place-items-center p-6 text-center">
        <div>
          <h1 className="text-lg font-semibold">We couldn't reach camel bots</h1>
          <p className="mt-2 text-sm text-muted-foreground">Check your connection, then try again.</p>
          <Button className="mt-4" variant="outline" onClick={() => me.refetch()}>Try again</Button>
        </div>
      </div>
    );
  if (me.data) return children(me.data);
  return pageUi() === "discord" ? <SignedOut notice={notice} /> : <Landing notice={notice} />;
}
