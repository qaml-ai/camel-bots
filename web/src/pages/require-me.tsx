import type { ReactNode } from "react";
import type { Me } from "@/api";
import { useMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Landing } from "./landing";

/** Renders its children with the signed-in person, or the landing page. */
export function RequireMe({ children, signedOut = <Landing /> }: { children: (me: Me) => ReactNode; signedOut?: ReactNode }) {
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
  return me.data ? children(me.data) : signedOut;
}
