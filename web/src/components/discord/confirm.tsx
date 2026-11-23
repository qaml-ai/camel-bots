import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertDialog as AlertDialogPrimitive } from "radix-ui";
import { AlertDialog, AlertDialogOverlay, AlertDialogPortal } from "@/components/ui/alert-dialog";
import { Dots } from "@/components/discord/dots";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/** What a confirm asks: its title, a line or two under it, and the words of the button that acts. */
export interface ConfirmAsk {
  title: ReactNode;
  text?: ReactNode;
  /** The button that acts ("Discard changes", "Delete"). */
  action: string;
  /** "Cancel" unless given ("Keep editing"). */
  cancel?: string;
  /** `danger`: the button that acts is red, for what can't be taken back. */
  tone?: "default" | "danger";
}

/**
 * Whether the last press was a pointer's (a mouse, a finger) rather than a key's. Chrome rings a button that code
 * focuses after something else had a keyboard ring (a field typed into, a select's line), even when the window was
 * opened with a click: so a window opened by a pointer starts with the focus on itself, not on Cancel, and shows no
 * ring until a key is pressed (Tab then goes to Cancel). Opened from the keyboard, Cancel has the focus and its ring.
 */
let pointerLast = false;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", () => { pointerLast = true; }, true);
  document.addEventListener("keydown", () => { pointerLast = false; }, true);
}

/**
 * Discord's small confirm window, instead of the browser's confirm(): a title, a line or two under it, then a quiet
 * Cancel and, on its right, the button that acts (red with `tone="danger"`). It is the dashboard's confirm window's
 * look (index.css, `.dash-modal`; pages/discord/bot/page/actions.tsx's ConfirmWindow adds what the dashboard needs:
 * fields, a problem line, a window under it). On a phone its buttons stack at full width, the one that acts on top.
 *
 * Escape, the cross and Cancel all cancel. The keyboard starts on Cancel (`pointerLast`, above), and when the window
 * closes the focus goes back to what had it when it opened. While `busy` (the action's call runs) the button that acts shows the dots and
 * nothing in the window takes a press, until the caller closes it.
 */
export function ConfirmDialog({ open, title, text, action, cancel, tone = "default", busy = false, onConfirm, onCancel }: ConfirmAsk & {
  open: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const opener = useRef<Element | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const leave = () => { if (!busy) onCancel(); };
  return <AlertDialog open={open} onOpenChange={next => { if (!next) leave(); }}>
    <AlertDialogPortal>
      {/* Discord's dim: lighter on the light theme (index.css, --dc-dim). */}
      <AlertDialogOverlay className="bg-(--dc-dim)" />
      <AlertDialogPrimitive.Content ref={box} className="dash-modal duration-200 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
        onOpenAutoFocus={event => {
          opener.current = document.activeElement;
          if (pointerLast && box.current) { event.preventDefault(); box.current.focus(); }
        }}
        onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
        // The dialog gives focus back to its own trigger, and this window has none: back to what had it, while it's there.
        onCloseAutoFocus={event => {
          const from = opener.current;
          if (!(from instanceof HTMLElement) || from === document.body || !from.isConnected) return;
          event.preventDefault();
          from.focus();
        }}>
        <AlertDialogPrimitive.Title className="dash-modal-title">{title}</AlertDialogPrimitive.Title>
        {text ? <AlertDialogPrimitive.Description className="dash-modal-text">{text}</AlertDialogPrimitive.Description> : null}
        <div className="dash-modal-foot">
          <AlertDialogPrimitive.Cancel className="dash-modal-btn dash-focus" aria-disabled={busy || undefined}>{cancel ?? t("Cancel")}</AlertDialogPrimitive.Cancel>
          {/* The press is ours alone: the caller closes the window (at once, or when its call has ended). */}
          <AlertDialogPrimitive.Action className={cn("dash-modal-btn dash-focus", tone === "danger" ? "is-danger" : "is-action")} aria-disabled={busy || undefined} aria-busy={busy || undefined}
            onClick={event => { event.preventDefault(); if (!busy) onConfirm(); }}>
            <span className={busy ? "opacity-0" : undefined}>{action}</span>
            {busy ? <span className="absolute inset-0 grid place-items-center"><Dots /></span> : null}
          </AlertDialogPrimitive.Action>
        </div>
        {/* A plain button: a second Cancel of the dialog's would take the keyboard's first place from the real one. */}
        <button type="button" className="dash-modal-close dash-focus" aria-label={t("Close window")} aria-disabled={busy || undefined} onClick={leave}>
          {/* Discord's cross: thin, 15px across with its round ends. */}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.25 1.25l13.5 13.5m0-13.5l-13.5 13.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
      </AlertDialogPrimitive.Content>
    </AlertDialogPortal>
  </AlertDialog>;
}

/**
 * A confirm to wait for, where the browser's `window.confirm` was: `const [confirm, confirmDialog] = useConfirm()`,
 * render `{confirmDialog}`, then `if (await confirm({ title, text, action: "Discard", tone: "danger" })) …`. It answers
 * true for the button that acts and false for anything else. A second ask while one is open answers the first false,
 * and so does its owner going away (its window closed, the page left), so nothing waits on it forever.
 */
export function useConfirm(): [(ask: ConfirmAsk) => Promise<boolean>, ReactNode] {
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const answer = useRef<((yes: boolean) => void) | null>(null);
  useEffect(() => () => {
    answer.current?.(false);
    answer.current = null;
  }, []);
  const settle = useCallback((yes: boolean) => {
    answer.current?.(yes);
    answer.current = null;
    setAsk(null);
  }, []);
  const confirm = useCallback((next: ConfirmAsk) => new Promise<boolean>(resolve => {
    answer.current?.(false);
    answer.current = resolve;
    setAsk(next);
  }), []);
  return [confirm, ask ? <ConfirmDialog open {...ask} onConfirm={() => settle(true)} onCancel={() => settle(false)} /> : null];
}
