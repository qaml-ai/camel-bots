import type { RefObject } from "react";
import { useMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { YourEmail } from "./email-verify";
import { ModalClose, modalContent, modalFooter } from "./get-help-dialog";

import { T } from "@/i18n";

/**
 * "Your email", from the account menu: the one address help replies and bot alerts go to, and changing it (or
 * adding one) with a code, as Get help does. There's no settings page (docs/discord-ui.md).
 */
export function EmailDialog({ open, onOpenChange, returnFocus }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the focus goes back to once it closes (what opened it was in a menu, gone by then). */
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const me = useMe().data;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {me ? (
        <DialogContent
          showCloseButton={false}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus?.current?.focus();
          }}
          className={modalContent(false)}
        >
          <YourEmail me={me} />
          <div className={modalFooter}>
            <Button type="button" variant="blurple" onClick={() => onOpenChange(false)}>
               <T source={"Done"} /> </Button>
          </div>
          <ModalClose />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
