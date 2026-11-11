import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { isPageNode, type PageNode } from "@shared/pages";
import { Dialog, DialogOverlay, DialogPortal } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { PhoneHeader } from "@/pages/settings/phone-header";
import { InWindowContext } from "./actions";
import { WindowRowContext, usePageHost } from "./host";
import { isSmall } from "./message";

/**
 * A window for one row (docs/design/pages.md, Kit 2; spec 6.4): written once at the top of the page with an id, opened
 * from any Table or List that names it (`opens`). Only a Window that is in the tree this tab got opens: one pruned for
 * this viewer is not there, so its rows are not buttons. A Window nothing opens draws nothing.
 */

export interface Windows {
  /** Whether a Window with this id is in the tree: rows that name it open it. */
  has(id: string): boolean;
  /** Opens it for a row (a copy is kept: the list under it may reload, page or lose the row). `from` gets focus back. */
  open(id: string, row: unknown, from: HTMLElement | null): void;
}
export const WindowsContext = createContext<Windows>({ has: () => false, open: () => {} });
export const useWindows = () => useContext(WindowsContext);

const kidsOf = (node: PageNode | undefined) => (node?.c ?? []).filter(isPageNode);
/** A Section with no title is only a holder of parts. */
const bare = (node: PageNode | undefined) => node?.t === "Section" && node.p?.title === undefined && node.p?.tone === undefined && node.p?.fact === undefined;

/** The page's Windows, by id: the Page's own children that are Windows with content. */
export function windowsOf(root: PageNode): Map<string, PageNode> {
  const out = new Map<string, PageNode>();
  for (const kid of kidsOf(root)) {
    const id = kid.t === "Window" ? kid.p?.id : undefined;
    if (id && "lit" in id && typeof id.lit === "string" && kid.row && !out.has(id.lit)) out.set(id.lit, kid);
  }
  return out;
}

/**
 * How a Window's content is laid out (spec 6.1 and 6.4), from the tree as written:
 * - the head: a Person first (its picture, name and line), or a `<Text title>` first (its words), else the title words;
 * - its second line: small Texts written first, or right after the head's part, joined by " · ";
 * - the footer: the Buttons that follow each other at the very end (of the content, or of its last Section when that
 *   has no title);
 * - the body: everything else, in order. A part the head shows is not drawn again in the body.
 */
export interface WindowLayout { head?: PageNode; sub: PageNode[]; body: PageNode[]; foot: PageNode[] }
export function windowLayout(content: PageNode | undefined): WindowLayout {
  const parts = !content ? [] : bare(content) ? kidsOf(content) : [content];
  let at = 0;
  const first = parts[0];
  const head = first && (first.t === "Person" || (first.t === "Text" && first.p?.title !== undefined)) ? first : undefined;
  if (head) at = 1;
  const sub: PageNode[] = [];
  while (parts[at] && parts[at]!.t === "Text" && isSmall(parts[at]!)) sub.push(parts[at++]!);
  let rest = parts.slice(at);
  // The footer: Buttons at the very end, of the content or of its last part when that is a Section with no title.
  let foot: PageNode[] = [];
  const last = rest.at(-1);
  if (last?.t === "Button") {
    let start = rest.length;
    while (start > 0 && rest[start - 1]!.t === "Button") start--;
    foot = rest.slice(start);
    rest = rest.slice(0, start);
  } else if (last && bare(last)) {
    const inner = kidsOf(last);
    let start = inner.length;
    while (start > 0 && inner[start - 1]!.t === "Button") start--;
    if (start < inner.length) {
      foot = inner.slice(start);
      rest = [...rest.slice(0, -1), ...(start ? [{ ...last, c: inner.slice(0, start) }] : [])];
    }
  }
  return { head, sub, body: rest, foot };
}

/**
 * The window itself (spec 6.4, 14.3): the same overlay as the confirm window, 600px wide and at most 85% of the
 * screen's height, its head staying put while the body scrolls (a line shows under the head once the body has
 * scrolled), its footer of buttons at the bottom, packed right. Not a side panel. On a phone it is the whole screen
 * with the app's phone header (a back arrow and the window's name), no cross, the footer above the phone's own bar.
 *
 * Escape, the cross and a press outside close it, but only when nothing is open over it: a confirm opened from it is
 * the top window, and closes first. Focus goes into the window as it opens and back to the row's button as it closes.
 * There is one dim behind it and any confirm over it: on a computer this window is hidden while a confirm is open.
 */
export function RowWindow({ title, row, from, head, body, foot, buttons, onClose }: {
  title: string; row: unknown; from: HTMLElement | null; head: ReactNode; body: ReactNode; foot: ReactNode; buttons: number; onClose: () => void;
}) {
  const { t } = usePageHost();
  const [scrolled, setScrolled] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogPortal>
      <DialogOverlay className="dash-dim bg-black/70" />
      <DialogPrimitive.Content ref={box} aria-describedby={undefined} tabIndex={-1}
        className={cn("dash-window duration-200 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98]", scrolled && "is-scrolled")}
        onOpenAutoFocus={event => { event.preventDefault(); box.current?.focus(); }}
        // Escape is not this window's when it comes from something outside it. A confirm or a drop-down opened over it
        // has the focus as soon as it shows, but the dialog makes it the top window only after the next paint: until then
        // Escape still comes here, and closing this window would close both (the confirm closes itself then, actions.tsx).
        // From the page's body (nothing has the focus, say the button that had it has gone) it is still this window's.
        // Escape in a search box with words in it empties the box (controls.tsx); the window stays.
        onEscapeKeyDown={event => {
          const at = event.target;
          const outside = at instanceof Element && at !== document.body && !box.current?.contains(at);
          if (outside || (at instanceof HTMLInputElement && at.type === "search" && at.value)) event.preventDefault();
        }}
        onCloseAutoFocus={event => {
          if (!from?.isConnected) return;
          event.preventDefault();
          from.focus();
        }}>
        <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
        <PhoneHeader title={title} back={t("Close window")} onBack={onClose} className="dash-window-bar bg-card min-[560px]:hidden" />
        <header className="dash-window-head">{head}</header>
        <div className="dash-window-body" onScroll={event => setScrolled(event.currentTarget.scrollTop > 0)}>
          <WindowRowContext.Provider value={{ row }}>
            <InWindowContext.Provider value={true}>{body}</InWindowContext.Provider>
          </WindowRowContext.Provider>
        </div>
        {buttons ? <footer className={cn("dash-window-foot", buttons >= 5 && "is-many")}>
          <WindowRowContext.Provider value={{ row }}>
            <InWindowContext.Provider value={true}>{foot}</InWindowContext.Provider>
          </WindowRowContext.Provider>
        </footer> : null}
        <DialogPrimitive.Close className="dash-modal-close dash-focus dash-window-x" aria-label={t("Close window")}>
          {/* Discord's cross: thin, 15px across with its round ends, in a 32px place to press (40px on a phone). */}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.25 1.25l13.5 13.5m0-13.5l-13.5 13.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPortal>
  </Dialog>;
}
