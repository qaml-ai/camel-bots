import type { Bot } from "@/api";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { VersionsList } from "./versions-list";

export function VersionsDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Versions</DialogTitle>
          <DialogDescription>Each publish saves a version. Go back to an earlier one any time.</DialogDescription>
        </DialogHeader>
        <VersionsList bot={bot} />
      </DialogContent>
    </Dialog>
  );
}
