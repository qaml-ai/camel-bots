import type { ErrorComponentProps } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/api";
import { tellPageError } from "@/lib/app-start";
import { isStaleBuild, loadAfresh, reloadForNewBuild } from "@/lib/stale-build";
import { useI18n } from "@/i18n";

/**
 * What a page that couldn't show says, in place of the router's bare "Something went wrong!": what happened, and a
 * way on. A page whose code is of another build (camel bots was just updated) only needs loading again.
 */
export function PageError({ error, reset }: ErrorComponentProps) {
  const { t } = useI18n();
  const stale = isStaleBuild(error);
  // Told to the server, for operations: a page that failed may be where a new account stopped.
  useEffect(() => void tellPageError(error, api.appError), [error]);
  // Where Vite's own event didn't fire (Safari's engine reports a failed import here, not as a failed preload): load
  // the page again once, as it does; a second time within a minute, say so instead.
  const [reloading, setReloading] = useState(false);
  useEffect(() => {
    if (!stale) return;
    let storage: Storage | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      // Storage off.
    }
    if (reloadForNewBuild(storage, loadAfresh)) setReloading(true);
  }, [stale]);
  if (reloading) return <div aria-busy="true" className="min-h-dvh bg-background" />;
  return (
    <div role="alert" className="grid min-h-dvh place-items-center bg-background p-6 text-center">
      <div className="max-w-sm">
        <h1 className="text-lg font-semibold text-dc-strong">{stale ? t("camel bots was just updated") : t("This page didn't load")}</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {stale
            ? t("Load the page again to get the new version. Anything you just did in Discord went through.")
            : t("Something on this page went wrong. Try again, or go back to camel-builder.")}
        </p>
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          <Button variant="blurple" size="sm" className="px-3.5" onClick={() => (stale ? loadAfresh() : reset())}>
            {stale ? t("Load it again") : t("Try again")}
          </Button>
          <Button asChild variant="grey" size="sm" className="px-3.5">
            <a href="/">{t("Back to camel-builder")}</a>
          </Button>
        </div>
      </div>
    </div>
  );
}
