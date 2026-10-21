import type { ReactNode } from "react";
import type { Me } from "@/api";
import { useMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { TermsDialog } from "@/components/discord/terms-dialog";
import { SignedOut } from "./discord/signed-out";

/**
 * Renders its children with the signed-in person, or the page to sign in on. `notice`: why the last sign-in didn't
 * finish. `front`: that page is the front door, whose views and sign-ins are counted (SignedOut). Someone who hasn't
 * agreed to the Terms as they are now gets the page with a dialog over it that asks; `termsNext`: what agreeing starts
 * there (TermsDialog's `next`).
 */
export function RequireMe({ children, notice, front, termsNext }: { children: (me: Me) => ReactNode; notice?: string; front?: boolean; termsNext?: string }) {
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
  if (me.data)
    return (
      <>
        {children(me.data)}
        {me.data.termsAgreed ? null : <TermsDialog next={termsNext} changed={me.data.termsChanged} />}
      </>
    );
  return <SignedOut notice={notice} front={front} />;
}
