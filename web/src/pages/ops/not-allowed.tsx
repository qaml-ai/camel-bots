import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";

/** Signed in, but not on the team: a plain word, and no data. */
export function NotAllowed() {
  return (
    <main className="grid min-h-dvh place-items-center p-6 text-center">
      <div className="max-w-sm">
        <h1 className="text-lg font-semibold text-dc-strong">This page is for the camelBots team</h1>
        <p className="mt-2 text-sm text-muted-foreground">Your account isn't on the team's list, so there's nothing to show here.</p>
        <Button asChild variant="grey" size="sm" className="mt-4 px-3.5">
          <Link to="/">Back to Camel</Link>
        </Button>
      </div>
    </main>
  );
}
