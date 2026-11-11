import type { JSX } from "react";
import { X } from "lucide-react";
import type { Me } from "@/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { DashboardsArt } from "./dashboards-art";

/**
 * The window that tells a builder their bots can have dashboards, once, over the builder chat. Discord's own
 * feature-announcement window: the art edge to edge under rounded corners with the × over its corner, a short title, a
 * line or two, and one button. On a phone it is a sheet from the bottom, as Discord's mobile app shows these, its button
 * a thumb tall and full width. When it shows and what Show me does are the caller's; it is loaded only for those who
 * get it (React.lazy), with its art.
 */
export interface DashboardsWindowProps { open: boolean; me: Me; onTry: () => void; onDismiss: () => void }

/** Mock mode's `&artT=<ms>`: the art held at that moment, for screenshots of its frames. */
function artTime(): number | undefined {
  if (import.meta.env.VITE_API !== "mock") return undefined;
  const asked = new URLSearchParams(window.location.search).get("artT");
  const time = asked === null || asked.trim() === "" ? NaN : Number(asked);
  return Number.isFinite(time) ? Math.max(0, time) : undefined;
}

/** Centred over the chat from 640px; under that, a sheet from the bottom edge that slides up and back down. */
const WINDOW = cn(
  "flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-x-hidden overflow-y-auto rounded-[12px] border-input bg-popover p-0 shadow-[0_16px_48px_rgb(0_0_0/0.6)] [scrollbar-width:none] sm:max-w-[580px]",
  "max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:max-h-[calc(100dvh-24px)] max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-[16px] max-sm:border-x-0 max-sm:border-b-0",
  "max-sm:duration-300 max-sm:ease-out max-sm:data-[state=open]:zoom-in-100 max-sm:data-[state=closed]:zoom-out-100 max-sm:data-[state=open]:slide-in-from-bottom max-sm:data-[state=closed]:slide-out-to-bottom",
);

export default function DashboardsWindow({ open, me, onTry, onDismiss }: DashboardsWindowProps): JSX.Element {
  const { t, locale } = useI18n();
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onDismiss(); }}>
      <DialogContent
        showCloseButton={false}
        // The window itself takes the focus, not its button: it can open while someone types in the chat, and their
        // next Enter must not press Show me. Tab reaches the × and the button.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
        className={WINDOW}
      >
        <DashboardsArt me={me} freezeAt={artTime()} className="flex-none" />
        {/* Over the art's corner: a soft disc keeps the × clear of whatever the art holds there. */}
        <DialogClose className="absolute top-2.5 right-2.5 z-10 grid size-8 place-items-center rounded-full bg-[color-mix(in_oklab,var(--popover)_66%,transparent)] text-dc-strong backdrop-blur-[6px] transition-colors after:absolute after:-inset-1.5 after:content-[''] hover:bg-[color-mix(in_oklab,var(--popover)_90%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dc-strong">
          <X aria-hidden className="size-[18px]" />
          <span className="sr-only">{t("Close")}</span>
        </DialogClose>
        <div className="flex flex-col items-center px-10 pt-6 pb-8 text-center max-sm:px-4 max-sm:pt-5 max-sm:pb-[max(20px,env(safe-area-inset-bottom))]">
          <DialogTitle className="text-[22px] leading-7 font-bold text-balance text-dc-strong [word-break:auto-phrase] max-sm:text-xl max-sm:leading-[26px]">
            {t("Your bots can have dashboards now")}
          </DialogTitle>
          <DialogDescription className="mt-2 max-w-[440px] text-base leading-[22px] text-balance text-dc-subtle [word-break:auto-phrase] max-sm:text-[15px] max-sm:leading-5">
            {/* The second sentence as one piece: it starts a line of its own rather than leave a word behind. */}
            {t("Ask camel-builder for a page with stats, leaderboards and settings.")}{locale === "ja" ? "" : " "}
            <span className="inline-block">{t("It shows up next to your test channel.")}</span>
          </DialogDescription>
          <Button variant="blurple" onClick={onTry} className="mt-6 h-11 min-w-[168px] px-8 text-base max-sm:mt-5 max-sm:w-full">
            {t("Show me")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
