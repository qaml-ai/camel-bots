import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

import {T, useI18n} from "@/i18n";

/** A message of someone's in the test channel, edited by them (#224): the bot's messageEdited handler gets the new text. */
export function EditDialog({ who, text, onClose, onSave }: { who: string; text: string; onClose: () => void; onSave: (text: string) => void }) {
  const { t } = useI18n();
  const [value, setValue] = useState(text);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="border-input bg-popover">
        <DialogHeader>
          <DialogTitle className="text-dc-strong"><T source={"Edit"} /> {who}<T source={"'s message"} /></DialogTitle>
          <DialogDescription><T source={"The bot hears the edit as it would on Discord, with the new text."} /></DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (value.trim()) onSave(value);
          }}
          className="contents"
        >
          <Textarea aria-label={t("The message's new text")} value={value} onChange={(event) => setValue(event.target.value)} rows={3} autoFocus />
          <DialogFooter>
            <Button type="button" variant="grey" onClick={onClose}>
               <T source={"Cancel"} /> </Button>
            <Button type="submit" variant="blurple" disabled={!value.trim() || value === text}>
               <T source={"Save edit"} /> </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
