import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, type RefObject } from "react";
import { api } from "@/api";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { CAMELAI_INVITE } from "@/lib/help";
import { PRIVACY_URL, TERMS_URL, TERMS_VERSION } from "@/lib/legal";

let focusNext = false;

const legal = "whitespace-nowrap text-dc-link underline underline-offset-2 hover:decoration-2 focus-visible:decoration-2 focus-visible:outline-none";

/** After signing out from the account menu: the sign-in page's button takes focus when it shows, as the menu goes. */
export function focusSignInNext() {
  focusNext = true;
}

/** Whether the sign-in page showing now follows signing out in this tab (its button hasn't taken focus yet). */
export function signedOutJustNow() {
  return focusNext;
}

/** The sign-in button, `ref`, takes focus when the page shows just after signing out (focusSignInNext). */
export function useSignInFocus(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!focusNext) return;
    focusNext = false;
    ref.current?.focus();
  }, [ref]);
}

/**
 * The Discord-style UI signed out: Camel, Sign in with Discord, under it that signing in agrees to the Terms and
 * Privacy Policy (the button's sign-in says so: the server records it), and the camelAI Discord for questions.
 * `notice`: why the last sign-in didn't finish.
 */
export function SignedOut({ notice }: { notice?: string }) {
  const signIn = useRef<HTMLButtonElement>(null);
  useSignInFocus(signIn);
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 p-4 text-center">
      <CamelAvatar className="size-18" />
      <h1 className="mt-1 text-2xl font-semibold text-dc-strong">Camel</h1>
      <p className="mb-2 text-muted-foreground">You're signed out.</p>
      {notice ? (
        <p role="alert" className="flex max-w-sm items-center gap-2 rounded-md border border-warning/25 bg-warning/10 px-2.5 py-2 text-left text-[13px] text-warning">
          <TriangleAlert className="size-4 shrink-0" />
          {notice}
        </p>
      ) : null}
      <Button ref={signIn} variant="blurple" size="sm" className="px-3.5" onClick={() => api.signIn({ agree: TERMS_VERSION })}>
        Sign in with Discord
      </Button>
      <p className="max-w-sm text-[13px] text-foreground">
        By signing in, you agree to our{" "}
        <a href={TERMS_URL} target="_blank" rel="noreferrer" className={legal}>
          Terms
        </a>{" "}
        and{" "}
        <a href={PRIVACY_URL} target="_blank" rel="noreferrer" className={legal}>
          Privacy Policy
        </a>
        .
      </p>
      <p className="mt-2 text-[13px] text-muted-foreground">
        Questions? Join our{" "}
        <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" className="text-dc-link hover:underline focus-visible:underline focus-visible:outline-none">
          camelAI Discord
        </a>
        .
      </p>
    </main>
  );
}
