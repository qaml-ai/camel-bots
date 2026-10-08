import { TriangleAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import { api } from "@/api";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";

let focusNext = false;

/** After signing out from the account menu: the sign-in page's button takes focus when it shows, as the menu goes. */
export function focusSignInNext() {
  focusNext = true;
}

/** The Discord-style UI signed out: Camel, and Sign in with Discord. `notice`: why the last sign-in didn't finish. */
export function SignedOut({ notice }: { notice?: string }) {
  const signIn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focusNext) return;
    focusNext = false;
    signIn.current?.focus();
  }, []);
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
      <Button ref={signIn} variant="blurple" size="sm" className="px-3.5" onClick={() => api.signIn()}>
        Sign in with Discord
      </Button>
    </main>
  );
}
