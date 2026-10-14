import { lazy, Suspense, useRef, useState } from "react";

// Get help's modal: its code loads when it's about to open (a pointer or the focus on what opens it), not with every page.
const loadGetHelp = () => import("./get-help-dialog");
const GetHelpDialog = lazy(() => loadGetHelp().then((module) => ({ default: module.GetHelpDialog })));

/**
 * Get help, from wherever it opens: the rail, and /new where there's no rail (before the first bot, and on phones).
 * `trigger` goes on the button that opens it (the focus comes back there), `dialog` beside it; `botId` is the bot it
 * starts on.
 */
export function useGetHelp(botId: string | null) {
  // null until it first opens.
  const [open, setOpen] = useState<boolean | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const preload = () => void loadGetHelp();
  return {
    open: !!open,
    trigger: { ref: button, "aria-haspopup": "dialog", "aria-expanded": !!open, onPointerEnter: preload, onFocus: preload, onClick: () => setOpen(true) } as const,
    dialog:
      open === null ? null : (
        <Suspense fallback={null}>
          <GetHelpDialog open={open} onOpenChange={setOpen} botId={botId} returnFocus={button} />
        </Suspense>
      ),
  };
}
