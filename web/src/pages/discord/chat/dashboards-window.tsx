import type { JSX } from "react";
import type { Me } from "@/api";
import { modalBody, modalContent, modalFooter } from "@/components/discord/modal";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { ModalX } from "../bot/people";

export interface DashboardsWindowProps { open: boolean; me: Me; onTry: () => void; onDismiss: () => void }

/** Plain integration stub. The announcement's gate and actions live in announcement-window.tsx. */
export default function DashboardsWindow(props: DashboardsWindowProps): JSX.Element {
  const { t } = useI18n();
  return (
    <Dialog open={props.open} onOpenChange={open => { if (!open) props.onDismiss(); }}>
      <DialogContent className={modalContent(false)} showCloseButton={false}>
        <ModalX />
        <div className={modalBody}>
          <DialogTitle className="pr-8 leading-6">{t("Your bots can have dashboards now")}</DialogTitle>
          <DialogDescription>{t("Ask camel-builder for a page with stats, leaderboards and settings. It shows up right next to the chat.")}</DialogDescription>
        </div>
        <div className={modalFooter}>
          <Button variant="blurple" onClick={props.onTry}>{t("Show me")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
