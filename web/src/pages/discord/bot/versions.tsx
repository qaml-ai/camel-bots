import { useId, useState } from "react";
import type { Bot, Version } from "@/api";
import { useVersions } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { commandText } from "@/lib/commands";
import { liveVersion, notPublished } from "@/lib/release-state";
import { cn } from "@/lib/utils";
import { usePending, useRelease, useRollback } from "../../bot/use-publish";
import { useConfirmFocus } from "./confirm-focus";
import { small } from "./problems";

const day = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** A small label beside a version: Live, Not published. */
export function Tag({ live, children }: { live?: boolean; children: string }) {
  return <span className={cn("ml-2 rounded px-1.5 py-px text-[11px] font-bold uppercase", live ? "bg-success/18 text-[#57d38c]" : "bg-secondary text-foreground")}>{children}</span>;
}

/**
 * Its versions, newest first (the tab shows from the second one). Once it's published, a version newer than the live
 * one can be published, and an older one (with its code kept) rolled back to, after a confirm in its row.
 */
export function VersionsPanel({ bot }: { bot: Bot }) {
  const versions = useVersions(bot.id);
  const release = useRelease(bot);
  const rollback = useRollback(bot);
  const pending = usePending(bot) > 0;
  const [confirming, setConfirming] = useState<number | null>(null);
  const focus = useConfirmFocus();
  const question = useId();
  if (versions.isPending) return <Skeleton className="h-40 rounded-xl" />;
  const list = versions.data ?? [];
  // The bot's record and its versions are separate reads: the newer says what's live (lib/release-state.ts).
  const live = liveVersion(bot, list);
  if (!list.length)
    return (
      <p className="rounded-xl border border-dashed border-input p-8 text-center text-sm text-muted-foreground">
        No versions yet. Each time you publish, a version is saved here, so you can always go back.
      </p>
    );
  const action = (version: Version) => {
    if (live === null || version.version === live) return null;
    if (notPublished(version, live))
      return (
        <Button variant="blurple" className={small} disabled={release.isPending} onClick={() => release.mutate({ version: version.version })}>
          Publish
        </Button>
      );
    if (!version.hasSources) return null;
    if (confirming === version.version)
      return (
        <span role="group" aria-label={`Roll back to version ${version.version}?`} className="flex basis-full flex-wrap items-center justify-end gap-2">
          <span id={question} className="text-[13px] text-muted-foreground">
            Discord switches to version {version.version}'s code now, as a new version. Saved data stays.{pending ? " Your unpublished changes are replaced." : ""}
          </span>
          <Button
            variant="blurple"
            className={small}
            disabled={rollback.isPending}
            onClick={() => {
              focus.return();
              setConfirming(null);
              rollback.mutate(version.version);
            }}
          >
            Roll back
          </Button>
          <Button
            ref={focus.safe}
            variant="text-link"
            className={small}
            aria-describedby={question}
            onClick={() => {
              focus.return();
              setConfirming(null);
            }}
          >
            Cancel
          </Button>
        </span>
      );
    return (
      <Button ref={focus.asker} variant="grey" className={small} onClick={() => setConfirming(version.version)}>
        Roll back
      </Button>
    );
  };
  return (
    <ol aria-label="Versions" className="rounded-xl border bg-card">
      {list.map((version) => {
        const isLive = version.version === live;
        const newer = notPublished(version, live);
        // The live version's commands share the app with its Discord Activity entry point, which camel keeps.
        const kept = isLive && bot.app?.entryPoint ? ["Discord Activity entry point (kept)"] : [];
        const commands = [...version.manifest.commands.map((command) => commandText(bot, command)), ...kept].join(", ");
        return (
          <li key={version.version} className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 border-t px-3.5 py-2.5 text-sm first:border-t-0", isLive && "bg-success/[0.06]")}>
            <div className="grid min-w-0 flex-1 gap-0.5">
              <div>
                <b className="font-semibold text-dc-strong">Version {version.version}</b>
                {isLive ? <Tag live>Live</Tag> : null}
                {newer ? <Tag>Not published</Tag> : null}
              </div>
              <span className="text-[13px] text-muted-foreground">
                {commands || "No commands"} · {day(version.createdAt)}
                {version.rolledBackFrom !== null ? ` · from version ${version.rolledBackFrom}'s code` : ""}
              </span>
            </div>
            {action(version)}
          </li>
        );
      })}
    </ol>
  );
}
