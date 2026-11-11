import type { ReactNode } from "react";
import type { Me } from "@/api";
import { useMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { TermsDialog } from "@/components/discord/terms-dialog";
import { SignedOut } from "./discord/signed-out";
import { useI18n } from "@/i18n";

/**
 * Renders its children with the signed-in person, or the page to sign in on. `notice`: why the last sign-in didn't
 * finish; `hint`, what signing in opens there. `front`: that page is the front door, whose views and sign-ins are counted (SignedOut). Someone who hasn't
 * agreed to the Terms as they are now gets the page with a dialog over it that asks; `termsNext`: what agreeing starts
 * there (TermsDialog's `next`). `signedOut`: what the page shows signed out in place of the sign-in page (a public
 * bot's dashboard signs in from its own card); `pending`, while it asks who is signed in (that page's empty card).
 */
export function RequireMe({ children, notice, hint, front, termsNext, signedOut, pending }: { children: (me: Me) => ReactNode; notice?: string; hint?: string; front?: boolean; termsNext?: string; signedOut?: ReactNode; pending?: ReactNode }) {
  const me = useMe();
  const { t } = useI18n();
  if (me.isPending) return pending ?? <div className="min-h-dvh" aria-busy="true" />;
  if (me.isError)
    return (
      <div className="grid min-h-dvh place-items-center p-6 text-center">
        <div>
          <h1 className="text-lg font-semibold">{t("We couldn't reach camel bots")}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t("Check your connection, then try again.")}</p>
          <Button className="mt-4" variant="outline" onClick={() => me.refetch()}>{t("Try again")}</Button>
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
  return signedOut ?? <SignedOut notice={notice} hint={hint} front={front} />;
}
