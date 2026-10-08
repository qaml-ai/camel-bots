import { TriangleAlert } from "lucide-react";
import { api } from "@/api";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";

/** The Discord-style UI signed out: Camel, and Sign in with Discord. `notice`: why the last sign-in didn't finish. */
export function SignedOut({ notice }: { notice?: string }) {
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
      <Button variant="blurple" size="sm" className="px-3.5" onClick={() => api.signIn()}>
        Sign in with Discord
      </Button>
    </main>
  );
}
