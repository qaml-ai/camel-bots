import { TriangleAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import { api } from "@/api";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { CAMELAI_INVITE } from "@/lib/help";
import { PRIVACY_URL, TERMS_URL, TERMS_VERSION } from "@/lib/legal";
import { signedOutJustNow, useSignInFocus } from "./signed-out";

const legal = "whitespace-nowrap text-dc-link underline underline-offset-2 hover:decoration-2 focus-visible:decoration-2 focus-visible:outline-none";

/** One count of the page a page load, even when React runs effects twice. */
let viewed = false;

/**
 * The front door: `/` signed out (docs/discord-ui.md), for people who saw a camel bot in a server and got curious. It
 * says what this is, and its one button signs in with Discord (agreeing to the Terms, as the line under it says) to land
 * where signing in always does: new people in the create flow, everyone else home. `notice`: why the last sign-in
 * didn't finish. Every other page signed out keeps the plain sign-in page (SignedOut).
 */
export function FrontDoor({ notice }: { notice?: string }) {
  const signIn = useRef<HTMLButtonElement>(null);
  // Before the focus below, which uses up "just signed out": back here after signing out in this tab isn't a visit.
  useEffect(() => {
    if (viewed) return;
    viewed = true;
    if (!signedOutJustNow()) api.frontDoor("view");
  }, []);
  useSignInFocus(signIn);
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 px-4 py-10 text-center">
      <CamelAvatar className="size-18" />
      <h1 className="mt-1 max-w-md text-2xl font-semibold text-balance text-dc-strong">Saw a bot made with camelAI? Make your own.</h1>
      <p className="mb-2 max-w-sm text-balance text-muted-foreground">Describe what it should do. Camel builds it and runs it. Free while in beta.</p>
      {notice ? (
        <p role="alert" className="flex max-w-sm items-center gap-2 rounded-md border border-warning/25 bg-warning/10 px-2.5 py-2 text-left text-[13px] text-warning">
          <TriangleAlert className="size-4 shrink-0" />
          {notice}
        </p>
      ) : null}
      <Button
        ref={signIn}
        variant="blurple"
        size="sm"
        className="px-3.5"
        onClick={() => {
          api.frontDoor("sign_in");
          api.signIn({ agree: TERMS_VERSION });
        }}
      >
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
