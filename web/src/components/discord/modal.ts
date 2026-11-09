import { cn } from "@/lib/utils";

/**
 * Discord's modal: about 460px, a darker footer strip, and only its middle scrolls. `full`: full screen on phones, as
 * Discord mobile's are. Its own file: the Terms dialog, in every page's code, uses it without Get help's (loaded when
 * it opens).
 */
export const modalContent = (full: boolean) =>
  cn(
    "flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-[12px] border-input bg-popover p-0 shadow-[0_16px_48px_rgb(0_0_0/0.6)] sm:max-w-[460px]",
    full && "max-sm:inset-0 max-sm:h-dvh max-sm:max-h-none max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none max-sm:border-0 max-sm:shadow-none",
  );
export const modalBody = "grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-6 pt-[18px] pb-6 max-sm:px-4 max-sm:pt-4 max-sm:pb-5";
/**
 * The darker strip under a modal, its buttons on the right, the main one last. On a phone they stack full width, the
 * main one on top, as Discord mobile's do.
 */
export const modalFooter =
  "flex flex-none flex-wrap items-center justify-end gap-2 border-t bg-card px-6 py-4 max-sm:flex-col-reverse max-sm:flex-nowrap max-sm:items-stretch max-sm:px-4 max-sm:pt-3.5 max-sm:pb-[max(14px,env(safe-area-inset-bottom))] max-sm:[&>*]:h-11 max-sm:[&>*]:w-full";
