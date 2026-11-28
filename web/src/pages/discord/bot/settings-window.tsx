import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Dialog, DialogOverlay, DialogPortal } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { PhoneHeader } from "@/pages/settings/phone-header";
import { UnsavedBarRoom } from "./page/unsaved-bar";
import { UnsavedGuarded, useUnsavedGuard } from "./page/unsaved-guard";
import { holdHead, liftToFit } from "./page/window";
import type { BotPagePlace } from "@shared/bot-page-places";
import { flashRow } from "./invite-link";
import { useLinkedPlace, type PlaceOptions } from "./linked-place";

/** Where the window opens, and the Settings row to light up on return. */
export type WindowOpening = PlaceOptions & { linkedRow?: BotPagePlace };

/**
 * A row of the Settings tab that opens a window (Configuration, Safety limits, Look in Discord, More profile options,
 * Pause, download or delete…), as Discord's settings rows are: its name in white, a quiet line under it, a chevron, and
 * the whole row a press. Every block on the tab either saves at once or is one of these, so one unsaved changes bar at
 * most is ever on the tab itself (Name's). Without `onOpen` it opens nothing (Configuration with no settings yet) and
 * has no chevron. `summary` can hold a problem in red, or a Try again.
 */
export function WindowRow({ place, ready = true, title, summary, onOpen }: { place: BotPagePlace; ready?: boolean; title: string; summary?: ReactNode; onOpen?: (opening: WindowOpening) => void }) {
  const titleId = useId(), summaryId = useId();
  const button = useRef<HTMLButtonElement>(null);
  useLinkedPlace(place, { ready: ready && !!onOpen, open: options => {
    button.current?.scrollIntoView({ block: "center" });
    button.current?.focus({ preventScroll: true });
    onOpen?.({ linkedRow: place, ...options });
  } });
  const words = <span className="grid min-w-0 flex-1 gap-0.5 text-sm">
    <b id={titleId} data-row-title={onOpen ? undefined : true} tabIndex={onOpen ? undefined : -1} className="font-semibold text-dc-strong outline-none">{title}</b>
    {summary ? <span id={summaryId} className="text-[13px] text-muted-foreground">{summary}</span> : null}
  </span>;
  // The card's corners are round: the first and last rows' hover follows them.
  return <div id={place} className="group/row scroll-mt-20 border-t first:border-t-0">
    {onOpen
      ? <button ref={button} data-row-title type="button" aria-haspopup="dialog" aria-labelledby={titleId} aria-describedby={summary ? summaryId : undefined} onClick={() => onOpen({})}
        className="flex w-full items-center gap-4 px-4 py-3.5 text-left group-first/row:rounded-t-[11px] group-last/row:rounded-b-[11px] hover:bg-(--dc-row-hover) focus-visible:rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-ring">
        {words}
        <ChevronRight aria-hidden="true" className="size-5 flex-none text-dc-subtle" />
      </button>
      : <div className="flex px-4 py-3.5">{words}</div>}
  </div>;
}

/**
 * A Settings tab row's window (`WindowRow`'s): the dashboard's row window look (index.css, `.dash-window`), 600px wide
 * and at most 85% of the screen's height, its title staying put while its body scrolls, the whole screen with a back
 * arrow on a phone. Its top stays where it opened while what it shows changes height (`holdHead`).
 *
 * While something in it has unsaved changes, its unsaved changes bar is docked at its bottom, under the body, and its
 * close (Escape, the cross, a press outside, a phone's back arrow) is held back: the bar turns red and shakes, as
 * Discord's does (page/unsaved-guard.tsx). Its guard is under the Settings tab's, so a tab press is held back too.
 * The focus goes into the window as it opens and back to what opened it as it closes. `box`: the window itself, where
 * the focus can go when what had it goes (a Save that went with the bar). `loading`: what it shows is still being read;
 * until its first read is in it has its loaded cap's height (index.css, `.dash-window.is-loading.is-capped`), so it
 * opens where it will stay, as a window read already does, and a few pixels short are made up after (`liftToFit`).
 */
export function SettingsWindow({ linkedRow, title, box: given, loading = false, onClose, children }: { linkedRow?: BotPagePlace; title: string; box?: { current: HTMLDivElement | null }; loading?: boolean; onClose: () => void; children: ReactNode }) {
  const { t } = useI18n();
  const guard = useUnsavedGuard();
  const close = () => guard.leave(onClose);
  const [scrolled, setScrolled] = useState(false);
  const [dock, setDock] = useState<HTMLElement | null>(null);
  const own = useRef<HTMLDivElement | null>(null);
  const box = given ?? own;
  // What had the focus as it opened (the row's button): where the focus goes back to as it closes.
  const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
  const unhold = useRef<(() => void) | null>(null);
  // The dialog draws its content a moment after this component, so its top is held from its own ref.
  const held = useCallback((element: HTMLDivElement | null) => {
    box.current = element;
    unhold.current?.();
    unhold.current = element ? holdHead(element) : null;
  }, [box]);
  useEffect(() => () => unhold.current?.(), []);
  // Its first read only: read again later, it keeps the size it has.
  const [firstLoad, setFirstLoad] = useState(loading);
  if (firstLoad && !loading) setFirstLoad(false);
  const fitted = useRef(!loading);
  useLayoutEffect(() => {
    if (firstLoad || fitted.current || !box.current) return;
    fitted.current = true;
    liftToFit(box.current);
  }, [firstLoad, box]);
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogPortal>
      <DialogOverlay className="dash-dim bg-black/85" />
      <DialogPrimitive.Content ref={held} aria-describedby={undefined} tabIndex={-1}
        className={cn("dash-window duration-200 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98]", scrolled && "is-scrolled", firstLoad && "is-loading is-capped")}
        onOpenAutoFocus={event => { event.preventDefault(); box.current?.focus(); }}
        onCloseAutoFocus={event => {
          if (linkedRow) flashRow(linkedRow);
          if (!(opener instanceof HTMLElement) || !opener.isConnected) return;
          event.preventDefault();
          opener.focus();
        }}
        // Escape is not this window's when it comes from something drawn outside it (a drop-down's list, a confirm
        // that isn't the top window yet), nor from a search box with words in it (the box empties).
        onEscapeKeyDown={event => {
          const at = event.target;
          const outside = at instanceof Element && at !== document.body && !box.current?.contains(at);
          if (outside || (at instanceof HTMLInputElement && at.type === "search" && at.value)) event.preventDefault();
        }}>
        <PhoneHeader title={title} back={t("Close window")} onBack={close} className="dash-window-bar bg-card min-[560px]:hidden" />
        {/* The title on a computer; a phone's is in its header. (The window's own rules win over a utility on the
            same element, so the head is hidden from around it.) */}
        <div className="contents max-[559.98px]:hidden">
          <header className="dash-window-head">
            <DialogPrimitive.Title className="dash-window-name">{title}</DialogPrimitive.Title>
          </header>
        </div>
        <UnsavedGuarded guard={guard}>
          <UnsavedBarRoom room={dock}>
            <div className="dash-window-body" onScroll={event => setScrolled(event.currentTarget.scrollTop > 0)}>
              {/* With no head over it on a phone, 16px of room at its top. */}
              <div className="flex min-w-0 flex-col gap-5 max-[559.98px]:pt-4">{children}</div>
            </div>
          </UnsavedBarRoom>
          {/* The unsaved changes bar is docked here, outside what scrolls, so it never lies over a field. */}
          <div ref={setDock} className="dash-save-slot dash-window-dock" />
        </UnsavedGuarded>
        <DialogPrimitive.Close className="dash-modal-close dash-focus dash-window-x" aria-label={t("Close window")}>
          {/* Discord's cross, as the dashboard's windows have it. */}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.25 1.25l13.5 13.5m0-13.5l-13.5 13.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPortal>
  </Dialog>;
}
