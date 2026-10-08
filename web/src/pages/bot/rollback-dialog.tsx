import type { Bot, Version } from "@/api";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useRollback, usePending } from "./use-publish";

/** The confirm before a rollback: what it makes (a new version from the old one's code) and what it resets. */
export function RollbackDialog({ bot, version, onOpenChange, onDone }: { bot: Bot; version: Version | null; onOpenChange: (open: boolean) => void; onDone?: (released: Version) => void }) {
  const rollback = useRollback(bot);
  const pending = usePending(bot) > 0;
  return (
    <AlertDialog open={!!version} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Roll {bot.name} back to version {version?.version}?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                This publishes version {version?.version}'s code again as a new version, so Discord runs it right away. Nothing is lost: every version stays in
                the history.
              </p>
              <p>Your builder's code goes back to version {version?.version} too, so it picks up from what's running.{pending ? " Your unpublished changes are replaced; ask the builder if you want them back." : ""}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={rollback.isPending}
            onClick={() => {
              if (version) rollback.mutate(version.version, { onSuccess: (released) => onDone?.(released) });
              onOpenChange(false);
            }}
          >
            Roll back to v{version?.version}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
