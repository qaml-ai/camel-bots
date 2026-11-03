import { errorText, useAgreeToTerms } from "@/api/queries";
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useSignOut } from "@/components/user-menu";
import { PRIVACY_URL, TERMS_CHANGES, TERMS_URL, TERMS_VERSION } from "@/lib/legal";
import { cn } from "@/lib/utils";
import { focusSignInNext } from "@/pages/discord/signed-out";
import { modalContent, modalFooter } from "./modal";

import { T } from "@/i18n";

const link = "whitespace-nowrap text-dc-link underline underline-offset-2 hover:decoration-2 focus-visible:decoration-2 focus-visible:outline-none";

/**
 * Asks someone signed in who hasn't agreed to the Terms and Privacy Policy as they are now (/api/me's termsAgreed):
 * everyone with an account from before them, and anyone who signed in another way than the sign-in page's button.
 * Over whatever page they're on, until they agree (POST /api/me/terms: it goes, for good) or sign out. Escape and a
 * click beside it do nothing. A dialog the page opens itself after it (Add to Discord, back from Discord) shows over
 * it, and this one is there again once that one closes. `next`: what agreeing starts, when the page knows (an idea's
 * link: making its bot); otherwise using camelBot. `changed`: they agreed to an earlier version (/api/me's
 * termsChanged), so a line under the text says what changed (TERMS_CHANGES); someone who never agreed doesn't get it.
 */
export function TermsDialog({ next = "use camelBot", changed = false }: { next?: string; changed?: boolean }) {
  const agree = useAgreeToTerms();
  const signOut = useSignOut();
  return (
    <AlertDialog open>
      <AlertDialogContent onEscapeKeyDown={(event) => event.preventDefault()} className={cn(modalContent(false), "data-[size=default]:sm:max-w-[440px]")}>
        <div className="grid gap-3 px-6 pt-[22px] pb-6 max-sm:px-4 max-sm:pt-5 max-sm:pb-5">
          <AlertDialogTitle className="text-xl leading-tight font-semibold text-dc-strong"><T source={"Our Terms and Privacy Policy"} /></AlertDialogTitle>
          {/* What changed is part of the description, so a screen reader says it with the rest when the dialog opens. */}
          <AlertDialogDescription asChild className="grid gap-3 text-[15px] leading-relaxed text-foreground">
            <div>
              <p>
                 <T source={"Please read our"} />{" "}
                <a href={TERMS_URL} target="_blank" rel="noreferrer" className={link}>
                   <T source={"Terms of Service"} /> </a>{" "}
                 <T source={"and"} />{" "}
                <a href={PRIVACY_URL} target="_blank" rel="noreferrer" className={link}>
                   <T source={"Privacy Policy"} /> </a>
                 <T source={". To"} /> {next}<T source={", you need to agree to them."} /> </p>
              {changed ? <p>{TERMS_CHANGES}</p> : null}
            </div>
          </AlertDialogDescription>
          {agree.isError ? (
            <p role="alert" className="text-[13px] text-dc-red-text">
              {errorText(agree.error)}
            </p>
          ) : null}
        </div>
        <div className={modalFooter}>
          <Button
            type="button"
            variant="text-link"
            onClick={() => {
              // The dialog goes with the rest: the sign-in page takes focus, as after the account menu's Sign out.
              focusSignInNext();
              void signOut();
            }}
          >
             <T source={"Sign out"} /> </Button>
          <Button type="button" variant="blurple" disabled={agree.isPending} onClick={() => agree.mutate(TERMS_VERSION)}>
             <T source={"I agree"} /> </Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
