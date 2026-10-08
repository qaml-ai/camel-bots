import type { Bot } from "@/api";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { IdentityPanel } from "./identity-panel";

export function IdentityDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{bot.name} on Discord</DialogTitle>
          <DialogDescription className="sr-only">Its own Discord app: profile, servers and connection.</DialogDescription>
        </DialogHeader>
        <IdentityPanel bot={bot} />
      </DialogContent>
    </Dialog>
  );
}
