import { FileCode2 } from "lucide-react";
import { useState } from "react";
import type { Bot, Version } from "@/api";
import { useVersions } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ago } from "@/lib/time";
import { cn } from "@/lib/utils";
import { RollbackDialog } from "./rollback-dialog";
import { useRelease } from "./use-publish";
import { VersionsDialog, VersionTags, versionMeta } from "./versions-dialog";

/** Every version, newest first: open one to see its code, roll back to it (after a confirm), or publish one that didn't go out. */
export function VersionsList({ bot }: { bot: Bot }) {
  const versions = useVersions(bot.id);
  const release = useRelease(bot);
  const [confirming, setConfirming] = useState<Version | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  const live = bot.releasedVersion;

  if (versions.isPending) return <div className="space-y-2">{[0, 1, 2].map((index) => <Skeleton key={index} className="h-16 rounded-xl" />)}</div>;
  if (!versions.data?.length) return <p className="py-8 text-center text-sm text-muted-foreground">No versions yet. Each time you publish, a version is saved here, so you can always go back.</p>;

  return (
    <>
      <ol className="divide-y rounded-xl border bg-card">
        {versions.data.map((version) => {
          const isLive = version.released;
          // Newer than the live one: a release that didn't go out.
          const isNew = live !== null && version.version > live;
          const commands = version.manifest.commands.map((command) => `/${command}`).join(", ");
          return (
            <li key={version.version} className={cn("flex flex-wrap items-center gap-x-4 gap-y-2 p-4", isLive && "bg-success/5")}>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">Version {version.version}</span>
                  <VersionTags version={version} />
                  {isNew ? <span className="rounded-full bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand">Not published</span> : null}
                </div>
                <p className="mt-0.5 truncate text-sm text-muted-foreground">
                  {commands || "No commands"} · {version.hasSources ? versionMeta(version) : `${ago(version.createdAt)} · source not recorded`}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {version.hasSources ? (
                  <Button size="sm" variant="ghost" className="gap-2" onClick={() => setViewing(version.version)}>
                    <FileCode2 className="size-4" />
                    Code
                  </Button>
                ) : null}
                {isLive ? null : isNew ? (
                  <Button size="sm" onClick={() => release.mutate({ version: version.version })} disabled={release.isPending}>Publish</Button>
                ) : version.hasSources ? (
                  <Button size="sm" variant="outline" onClick={() => setConfirming(version)}>Roll back</Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      <RollbackDialog bot={bot} version={confirming} onOpenChange={(open) => !open && setConfirming(null)} />
      <VersionsDialog bot={bot} open={viewing !== null} initial={viewing} onOpenChange={(open) => !open && setViewing(null)} />
    </>
  );
}
