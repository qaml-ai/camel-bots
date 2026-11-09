import { X } from "lucide-react";
import { DialogClose } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";

/** The modal's ×, as Discord's: 24px, in its softer grey, brighter on hover. */
export function ModalX() {
  const { t } = useI18n();
  return (
    <DialogClose className="absolute top-4 right-4 grid size-8 place-items-center rounded-sm text-dc-subtle transition-colors hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-sm:top-3 max-sm:right-3">
      <X aria-hidden className="size-6" />
      <span className="sr-only">{t("Close")}</span>
    </DialogClose>
  );
}

/** A modal's header with the × at its right: its title, then its line at `mt-1.5`. */
export const modalHead = "px-6 pt-[22px] pr-[56px] max-sm:px-4 max-sm:pt-5 max-sm:pr-12";
