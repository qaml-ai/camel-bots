import type { Bot } from "@/api";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SettingsPanel } from "./settings-panel";

export function SettingsDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription className="sr-only">Name, emoji, pause, export and delete.</DialogDescription>
        </DialogHeader>
        <SettingsPanel bot={bot} onDeleted={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
