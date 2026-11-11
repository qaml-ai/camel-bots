import type { JSX } from "react";
import { X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { Me } from "@/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { DashboardsArt } from "./dashboards-art";

/**
 * The window that tells a builder their bots can have dashboards, once, over the builder chat. Discord's own
 * feature-announcement window: the art edge to edge under rounded corners with the × over it, a short title, a
 * sentence a line, and one button. On a phone it is a sheet from the bottom, as Discord's mobile app shows these, its
 * button a thumb tall and full width. When it shows and what Show me does are the caller's; it is loaded only for those
 * who get it (React.lazy), with its art. `bot`: the one the preview window shows, whose test channel the art names.
 */
export interface DashboardsWindowProps { open: boolean; me: Me; bot: { name: string } | null; onTry: () => void; onDismiss: () => void }

/** Mock mode's `&artT=<ms>`: the art held at that moment, for screenshots of its frames. */
function artTime(): number | undefined {
  if (import.meta.env.VITE_API !== "mock") return undefined;
  const asked = new URLSearchParams(window.location.search).get("artT");
  const time = asked === null || asked.trim() === "" ? NaN : Number(asked);
  return Number.isFinite(time) ? Math.max(0, time) : undefined;
}

/**
 * No line ends on an article or a short word that leads into the next one ("a", "your"; French "une", "des", "de",
 * "votre"; and the like): the space after it doesn't break.
 */
const LEADS = new Set(["a", "an", "the", "your", "un", "une", "le", "la", "les", "des", "du", "de", "à", "au", "aux", "votre", "vos", "el", "los", "las", "una", "tu", "tus",
  "um", "uma", "o", "os", "as", "seu", "sua", "na", "no", "ao", "do", "da", "ein", "eine", "einen", "einem", "der", "die", "das", "dem", "den", "deinem", "deine", "deinen"]);
const keepTogether = (text: string) => text.split(" ").map((word, at, all) => (at === all.length - 1 ? word : `${word}${LEADS.has(word.toLowerCase()) ? "\u00a0" : " "}`)).join("");

/**
 * A sentence naming the preview's Dashboard switch (`{dashboard}`), the switch's own word set in the switch's bold
 * white, so it points at the one selected in the art. No markup in the translations: the word goes in here.
 */
function withSwitch(sentence: string, word: string) {
  const [before = "", after = ""] = sentence.split("{dashboard}");
  return <>{keepTogether(before)}<span className="font-semibold whitespace-nowrap text-dc-strong">{word}</span>{keepTogether(after)}</>;
}

/** The keyboard's ring on this window's two controls: 2px, light, 2px out (the × sits on the art's gradient). */
const RING = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dc-strong";

/** Centred over the chat from 640px; under that, a sheet from the bottom edge that slides up and back down. */
const WINDOW = cn(
  "fixed top-[50%] left-[50%] z-50 flex max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] flex-col overflow-x-hidden overflow-y-auto rounded-[12px] border border-input bg-popover shadow-[0_16px_48px_rgb(0_0_0/0.6)] outline-none [scrollbar-width:none] sm:max-w-[620px]",
  "duration-200 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
  "max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:max-h-[calc(100dvh-24px)] max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-[16px] max-sm:border-x-0 max-sm:border-b-0",
  "max-sm:duration-300 max-sm:ease-out max-sm:data-[state=open]:zoom-in-100 max-sm:data-[state=closed]:zoom-out-100 max-sm:data-[state=open]:slide-in-from-bottom max-sm:data-[state=closed]:slide-out-to-bottom",
);

export default function DashboardsWindow({ open, me, bot, onTry, onDismiss }: DashboardsWindowProps): JSX.Element {
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onDismiss(); }}>
      <DialogPortal>
        {/* Darker behind this window than behind the app's others: it is the moment's one thing. */}
        <DialogOverlay className="bg-black/70" />
        <DialogPrimitive.Content
          data-slot="dialog-content"
          // The window itself takes the focus, not its button: it can open while someone types in the chat, and their
          // next Enter must not press Show me. Tab reaches the × and the button.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          className={WINDOW}
        >
          <DashboardsArt me={me} bot={bot} freezeAt={artTime()} className="flex-none" />
          {/* In the window's own corner, on the art's gradient, above the scene (which starts below its ring). A finger's
              44px around the 24px disc. */}
          <DialogClose className={cn("absolute top-3 right-3 z-10 grid size-6 place-items-center rounded-full bg-black/40 text-white transition-colors after:absolute after:-inset-2.5 after:content-[''] hover:bg-black/60 max-sm:top-2 max-sm:right-2", RING)}>
            <X aria-hidden className="size-4" />
            <span className="sr-only">{t("Close")}</span>
          </DialogClose>
          <div className="flex flex-col items-center px-10 pt-6 pb-8 text-center max-sm:px-4 max-sm:pt-5 max-sm:pb-[max(20px,calc(env(safe-area-inset-bottom)+12px))]">
            <DialogTitle className="text-[22px] leading-7 font-bold text-balance text-dc-strong [word-break:auto-phrase] max-sm:text-xl max-sm:leading-[26px]">
              {keepTogether(t("Your bots can have dashboards now"))}
            </DialogTitle>
            {/* A sentence a line, each balanced. */}
            <DialogDescription className="mt-2 max-w-[540px] text-base leading-[22px] text-dc-subtle [word-break:auto-phrase] max-sm:text-[15px] max-sm:leading-5">
              <span className="block text-balance">{keepTogether(t("Ask camel-builder for a page with stats, leaderboards and settings."))}</span>
              <span className="block text-balance">{withSwitch(t("It shows up under {dashboard}, next to your test channel."), t("Dashboard"))}</span>
            </DialogDescription>
            <Button variant="blurple" onClick={onTry} className={cn("mt-6 h-11 min-w-[168px] px-8 text-base max-sm:mt-5 max-sm:w-full", RING)}>
              {t("Show me")}
            </Button>
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}
