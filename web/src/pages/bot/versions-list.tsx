import { useState } from "react";
import type { Bot, Version } from "@/api";
import { useVersions } from "@/api/queries";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ago } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useRelease } from "./use-publish";

/** Every version the builder made, newest first, with publish and one-click rollback (after a confirm). */
export function VersionsList({ bot }: { bot: Bot }) {
  const versions = useVersions(bot.id);
  const release = useRelease(bot);
  const [confirming, setConfirming] = useState<Version | null>(null);
  const inDiscord = bot.bindings.length > 0;
  const live = bot.releasedVersion;

  if (versions.isPending) return <div className="space-y-2">{[0, 1, 2].map((index) => <Skeleton key={index} className="h-16 rounded-xl" />)}</div>;
  if (!versions.data?.length) return <p className="py-8 text-center text-sm text-muted-foreground">No versions yet. Each time you publish, a version is saved here, so you can always go back.</p>;

  return (
    <>
      <ol className="divide-y rounded-xl border bg-card">
        {versions.data.map((version) => {
          const isLive = version.released || version.version === live;
          const isNew = live === null || version.version > live;
          const commands = version.manifest.commands.map((command) => `/${command}`).join(", ");
          return (
            <li key={version.version} className={cn("flex flex-wrap items-center gap-x-4 gap-y-2 p-4", isLive && "bg-success/5")}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">Version {version.version}</span>
                  {isLive ? <span className="rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success">Live</span> : null}
                  {isNew && live !== null ? <span className="rounded-full bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand">Not published</span> : null}
                </div>
                <p className="mt-0.5 truncate text-sm text-muted-foreground">
                  {commands || "No commands"} · {ago(version.createdAt)}
                </p>
              </div>
              {inDiscord && !isLive ? (
                isNew ? (
                  <Button size="sm" onClick={() => release.mutate({ version: version.version })} disabled={release.isPending}>Publish</Button>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => setConfirming(version)} disabled={release.isPending}>Roll back</Button>
                )
              ) : null}
            </li>
          );
        })}
      </ol>
      <AlertDialog open={!!confirming} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Roll {bot.name} back to version {confirming?.version}?</AlertDialogTitle>
            <AlertDialogDescription>
              Discord will use version {confirming?.version} right away. Your newer versions stay here, so you can publish them again any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirming) release.mutate({ version: confirming.version, rollback: true });
                setConfirming(null);
              }}
            >
              Roll back
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
