import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { isPageNode, type PageNode } from "@shared/pages";
import type { PageMentions, PagePictureLinks } from "@/api/pages";
import { Dialog, DialogOverlay, DialogPortal } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { PhoneHeader } from "@/pages/settings/phone-header";
import { InWindowContext, WindowFootContext } from "./actions";
import { WindowRowContext, usePageHost } from "./host";
import { isSmall } from "./message";
import { UnsavedBarRoom } from "./unsaved-bar";
import { UnsavedGuarded, UnsavedHeld, useUnsavedGuard } from "./unsaved-guard";

/**
 * A window for one row (docs/design/pages.md, Kit 2; spec 6.4): written once at the top of the page with an id, opened
 * from any Table or List that names it (`opens`). Only a Window that is in the tree this tab got opens: one pruned for
 * this viewer is not there, so its rows are not buttons. A Window nothing opens draws nothing.
 */

export interface Windows {
  /** Whether a Window with this id is in the tree: rows that name it open it. */
  has(id: string): boolean;
  /**
   * Opens it for a row (a copy is kept: the list under it may reload, page or lose the row). `from` gets focus back.
   * `mentions` (kit 3): the names the row's list was answered with, for a Message in the window that reads the row.
   * Kit 5: `over`, it opens over the window the row is in, which stays as it is under it; else it is the only one.
   */
  open(id: string, row: unknown, from: HTMLElement | null, mentions?: PageMentions, over?: boolean, more?: OpenedFrom): void;
  /**
   * Kit 5, round 3 (critic 1): a list's rows as they are now (`source`, the list that opened the window). A window
   * opened from one of them takes the row again when its list has it anew (`windowsAfterRows`), so its head says what
   * its own save just changed ("3 questions").
   */
  follow?(source: unknown, rows: readonly unknown[], pictures?: PagePictureLinks): void;
}
export const WindowsContext = createContext<Windows>({ has: () => false, open: () => {} });
/**
 * Kit 5, round 3: where a window was opened from. `source`: the list (its rows follow it, `follow`). `pictures`: the
 * signed picture links that list was answered with, so an Image or a Message in the window that reads its row shows
 * the server's pictures (code review, round 3), as `mentions` gives it the names.
 */
export interface OpenedFrom { source?: unknown; pictures?: PagePictureLinks }

/** A row's `id`, when it has one that says who it is (a string or a finite number), as its list's keys read it. */
const rowId = (row: unknown): string | number | undefined => {
  const id = row !== null && typeof row === "object" && !Array.isArray(row) ? (row as { id?: unknown }).id : undefined;
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? id : undefined;
};
/**
 * Kit 5, round 3: the open windows after their list answered again. A window opened from `source` whose row has an
 * `id` takes the row of that `id` from `rows` when it differs; the rest stay as they were (the same array when nothing
 * changed), with the links the list's answer signed (`pictures`). A row that left the list leaves its window's copy as it was.
 */
export function windowsAfterRows<T extends { row: unknown; source?: unknown; pictures?: PagePictureLinks }>(open: readonly T[], source: unknown, rows: readonly unknown[], pictures?: PagePictureLinks): readonly T[] {
  let changed = false;
  const next = open.map(window => {
    const id = window.source === source && source !== undefined ? rowId(window.row) : undefined;
    if (id === undefined) return window;
    const fresh = rows.find(row => rowId(row) === id);
    if (fresh === undefined || JSON.stringify(fresh) === JSON.stringify(window.row)) return window;
    changed = true;
    // The list's answer signs its pictures anew: the window takes those links with the row.
    return { ...window, row: fresh, ...(pictures ? { pictures } : {}) };
  });
  return changed ? next : open;
}
export const useWindows = () => useContext(WindowsContext);

/**
 * Kit 5: how deep what is drawn here is: 0 on the page, 1 in a window opened from it, 2 in a window opened over that
 * one. A list's `opensOver` opens its window only at 1: a window opened over another opens none (spec 2).
 */
export const WindowLevelContext = createContext(0);
/** The most windows open at once: one from the page, and one over it. */
export const MOST_WINDOWS = 2;

/**
 * Which Window a list's rows open, and how (spec 2). `opens` as before kit 5: wherever the list is, that window alone.
 * Kit 5's `opensOver` (written for a list inside a Window): over the window the list is in, and only in a window
 * opened from the page; anywhere else it opens nothing, as a tab from before kit 5 reads it.
 */
export function openerOf(props: Record<string, unknown>, level: number, has: (id: string) => boolean): { id: string; over: boolean } | null {
  if (typeof props.opens === "string" && has(props.opens)) return { id: props.opens, over: false };
  if (level === 1 && typeof props.opensOver === "string" && has(props.opensOver)) return { id: props.opensOver, over: true };
  return null;
}

/**
 * The open windows, bottom first (spec 2): one opened from the page is the only one; one opened over a window goes
 * on top of it (at most 2, so a third is not opened); closing one closes it and any over it.
 */
export function windowsAfterOpen<T>(open: readonly T[], window: T, over: boolean): T[] {
  if (!over) return [window];
  return open.length >= 1 && open.length < MOST_WINDOWS ? [...open, window] : [...open];
}
export const windowsAfterClose = <T,>(open: readonly T[], at: number): T[] => open.slice(0, Math.max(0, at));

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
export interface WindowLayout {
  head?: PageNode; sub: PageNode[]; body: PageNode[]; foot: PageNode[];
  /**
   * Kit 5 (spec 3): the window's one Form (not one in a list's rows). Its buttons are drawn in the footer, on the
   * right, its own last, wherever it is in the content (round 5, the probe: a list or a Section after it doesn't send
   * its Save back into the scroll). Of the footer's own Buttons only a red one goes to the left.
   */
  form?: PageNode;
}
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
  const form = footForm(content);
  return { head, sub, body: rest, foot, ...(form ? { form } : {}) };
}

/** The Forms in a window's content, not in a list's template (a row's own form is the row's). */
function formsIn(node: PageNode | undefined, into: PageNode[] = []): PageNode[] {
  if (!node) return into;
  if (node.t === "Form") into.push(node);
  else for (const kid of kidsOf(node)) formsIn(kid, into);
  return into;
}
/**
 * Spec 3, round 5 (the probe critic): the content's only Form, wherever it is. A window decides its footer the same
 * way however it ends: a list, a titled Section or a part after the Form no longer leaves its Save at the end of the
 * scroll with a red Button alone in the footer. Two Forms, and neither is the footer's.
 */
function footForm(content: PageNode | undefined): PageNode | undefined {
  const forms = formsIn(content);
  return forms.length === 1 ? forms[0] : undefined;
}

/** Where the focus can go as a window closes: the row it was opened from, the list it was in, and what names that list. */
interface Home { row: Element | null; list: Element | null; name: HTMLElement | null }

/** The row a row's button is in, its list, and the list's name. */
function homeOf(from: HTMLElement | null): Home {
  const rows = from?.closest(".dash-list, .dash-table-wrap") ?? null;
  // A list with a search, filters or pages keeps its box when it is empty, loading or failed (render.tsx).
  const list = rows?.parentElement?.classList.contains("dash-listbox") ? rows.parentElement : rows;
  return { row: from?.closest(".dash-item, tr") ?? null, list, name: nameOf(list) };
}

/** What names a list: the tab it is in, the title of the Section it is in, else the page's title. */
function nameOf(list: Element | null): HTMLElement | null {
  for (let at = list?.parentElement ?? null; at; at = at.parentElement) {
    if (at.getAttribute("role") === "tabpanel") {
      const tab = at.getAttribute("aria-labelledby");
      return tab ? document.getElementById(tab) : null;
    }
    // A titled Section is named by its title (render.tsx): in its head, or first in it.
    const title = at.matches("section[aria-label]") ? at.querySelector<HTMLElement>(":scope > h3, :scope > div > h3, :scope > div > div > h3") : null;
    if (title) return title;
    if (at.classList.contains("dash-page")) return at.querySelector<HTMLElement>(":scope > .dash-head > .dash-title");
  }
  return null;
}

/**
 * Where the focus goes back to as a window closes (decisions critic 1, item 8). Rows are keyed by who they are
 * (render.tsx, `rowKeys`), so the button the window was opened from, while it is on the page, is still its row's. When
 * that row has left the list meanwhile (the bot's action took it out), the list's first row's button, or what names
 * the list when it has no row left: never another row's name in its place.
 */
function backTo(from: HTMLElement | null, home: Home): HTMLElement | null {
  if (from?.isConnected) return from;
  // The row is there, drawn another way (its first part is another kind now): its button now.
  const own = home.row?.isConnected ? home.row.querySelector<HTMLElement>(".dash-open") : null;
  if (own) return own;
  const first = home.list?.isConnected ? home.list.querySelector<HTMLElement>(".dash-open") : null;
  return first ?? (home.name?.isConnected ? home.name : null);
}

/**
 * A title is not a control: it takes the focus this once, from here only, with the app's ring for the keyboard (a
 * focus from code after a press of the mouse draws none), and both go as the focus leaves it.
 */
function focusOn(target: HTMLElement) {
  if (!target.hasAttribute("tabindex") && target.tabIndex < 0) {
    target.setAttribute("tabindex", "-1");
    target.classList.add("dash-focus");
    target.addEventListener("blur", () => { target.removeAttribute("tabindex"); target.classList.remove("dash-focus"); }, { once: true });
  }
  target.focus();
}

/**
 * Keeps a row's window where it opened. It is centred by its margins at the height it has as it opens, and its data
 * lands after that: centred, it would grow from its middle and its head would jump up under the pointer (169px for a
 * member's record at 1440, round 1 critic R3). So once it is open its top stays where centring put it, and what lands
 * grows it downward, as far as the screen's margin under it (index.css, `data-held`); past that its body scrolls. A
 * window whose data is still coming opens at least 640px tall (`is-loading`, index.css), so that top is about where a
 * window with its data in would have it, and one that turns out shorter shrinks from the bottom. A new size of the
 * screen centres it again. Returns what stops it.
 */
export function holdHead(box: Pick<HTMLElement, "dataset" | "style" | "offsetTop">, view: Pick<Window, "getComputedStyle" | "addEventListener" | "removeEventListener"> = window): () => void {
  const place = () => {
    // Centred again, for the screen as it is now: where its top is then is where it stays. The margin as laid out, to
    // the fraction of a pixel; a browser that answers it otherwise ("auto") has its top in whole pixels.
    delete box.dataset.held;
    box.style.removeProperty("--dash-window-top");
    const margin = view.getComputedStyle(box as HTMLElement).marginTop;
    box.style.setProperty("--dash-window-top", /^\d+(\.\d+)?px$/.test(margin) ? margin : `${box.offsetTop}px`);
    box.dataset.held = "";
  };
  place();
  view.addEventListener("resize", place);
  return () => view.removeEventListener("resize", place);
}

/** The most a held window is lifted once its data is in (`liftToFit`): a move too small to see. */
export const LIFT_MOST = 24;

/**
 * Once a held window's data is all in, it is lifted by what it lacks of the height it wants (all its content, at most
 * 85% of the screen), when that is `LIFT_MOST` or less: "almost fits" becomes "fits" (a case window 7px short, a
 * record on a 768px screen). More than that and its body scrolls, its head where it was (polish critic). Returns the
 * pixels it was lifted by.
 */
export function liftToFit(box: Pick<HTMLElement, "dataset" | "style" | "offsetHeight" | "querySelector">, view: Pick<Window, "innerHeight"> = window): number {
  const body = box.querySelector<HTMLElement>(".dash-window-body");
  const top = parseFloat(box.style.getPropertyValue("--dash-window-top"));
  if (!body || box.dataset.held === undefined || !Number.isFinite(top)) return 0;
  const lacks = Math.min(body.scrollHeight - body.clientHeight, view.innerHeight * 0.85 - box.offsetHeight);
  if (!(lacks > 0 && lacks <= LIFT_MOST)) return 0;
  box.style.setProperty("--dash-window-top", `${top - lacks}px`);
  return lacks;
}

/** A phone's width: a window is the whole screen, its footer at the bottom (index.css). */
const PHONE = "(max-width: 559.98px)";
/**
 * A button's words (and mark) as wide as they are, whatever the button's own width: not its dots, which lie over the
 * whole button while it waits (actions.tsx, `Words`).
 */
function wordsWidth(button: HTMLElement): number {
  const parts = [...button.childNodes].filter(node => !(node instanceof HTMLElement && getComputedStyle(node).position === "absolute"));
  if (!parts.length) return 0;
  const range = document.createRange();
  range.setStartBefore(parts[0]!);
  range.setEndAfter(parts.at(-1)!);
  return range.getBoundingClientRect().width;
}
/**
 * Kit 5, round 3 (critic 1, item 4), round 5 (critic 2, item 3): whether a phone's footer leaves its one line. On one
 * line its buttons share the width in equal parts (8px between them); they leave it when a part can't hold the longest
 * words with Discord's 16px at their sides. Off the line the footer stays compact, as Discord's phone windows are: the
 * main button on its own line, the footer's width, and every other button on one line under it, sharing it, or at
 * their own widths scrolling sideways when they don't fit; a red one last (index.css, `data-stack`). Never a stack of
 * full-width buttons. Measured as it is drawn, as its buttons come (a Form's are drawn into it a moment later) and as
 * it changes size.
 */
export function stacks(words: readonly number[], room: number): boolean {
  if (words.length < 2) return false;
  return Math.max(...words) + 2 * 16 + 2 > (room - (words.length - 1) * 8) / words.length;
}
function useFootStack(foot: HTMLElement | null, count: number) {
  useLayoutEffect(() => {
    if (!foot || typeof window.matchMedia !== "function") return;
    const check = () => {
      const buttons = [...foot.querySelectorAll<HTMLElement>("button")].filter(button => button.getClientRects().length > 0);
      const style = getComputedStyle(foot);
      const room = foot.clientWidth - parseFloat(style.paddingLeft || "0") - parseFloat(style.paddingRight || "0");
      const phone = window.matchMedia(PHONE).matches;
      const stack = phone && stacks(buttons.map(wordsWidth), room);
      if (stack !== ("stack" in foot.dataset)) { if (stack) foot.dataset.stack = ""; else delete foot.dataset.stack; }
      // Round 5 (the probe): on a computer, buttons that don't fit one line break before the Form's, which stay
      // together on the second line, its own last (index.css, `data-wrap`): never the main button alone.
      const wrap = !phone && buttons.reduce((sum, button) => sum + button.offsetWidth, 0) + 8 * (buttons.length - 1) > room + 0.5;
      if (wrap !== ("wrap" in foot.dataset)) { if (wrap) foot.dataset.wrap = ""; else delete foot.dataset.wrap; }
      more();
    };
    // On a phone, a line of buttons wider than the footer scrolls sideways and fades at its right edge while there is
    // more to scroll to, as a table does (index.css).
    const row = foot.querySelector<HTMLElement>(":scope > .dash-window-foot-row");
    const more = () => {
      if (!row) return;
      const on = "stack" in foot.dataset && row.scrollLeft + row.clientWidth < row.scrollWidth - 1;
      if (on !== ("more" in row.dataset)) { if (on) row.dataset.more = ""; else delete row.dataset.more; }
    };
    check();
    row?.addEventListener("scroll", more, { passive: true });
    const changes = typeof MutationObserver === "undefined" ? null : new MutationObserver(check);
    changes?.observe(foot, { childList: true, subtree: true, characterData: true });
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    sizes?.observe(foot);
    return () => { changes?.disconnect(); sizes?.disconnect(); row?.removeEventListener("scroll", more); };
  }, [foot, count]);
}

/**
 * The window itself (spec 6.4, 14.3): the same overlay as the confirm window, 600px wide and at most 85% of the
 * screen's height, its head staying put while the body scrolls (a line shows under the head once the body has
 * scrolled), its footer of buttons at the bottom, packed right. Not a side panel. It opens centred, and its top stays
 * there while it is open (`holdHead`). On a phone it is the whole screen with the app's phone header (a back arrow and
 * the window's name), no cross, the footer above the phone's own bar.
 *
 * Escape, the cross and a press outside close it, but only when nothing is open over it: a confirm opened from it is
 * the top window, and closes first. Focus goes into the window as it opens and back to the row's button as it closes
 * (`backTo`: the list's first row, or its title, when the row has left the list).
 * There is one dim behind it and any confirm over it: on a computer this window is hidden while a confirm is open.
 *
 * Kit 4 (probe critic, "the save trap"): while a Form in it has unsaved changes, the unsaved changes bar shows at the
 * bottom of its body, over its footer (round 5: docked there, the body scrolling above it), and its other Buttons and
 * Switches and its close (Escape, the cross, a press outside, a phone's back arrow) are held back (unsaved-guard.tsx,
 * `UnsavedHeld`): the bar turns red and shakes. After Save or Reset everything works again.
 *
 * Kit 5: a window that ends in its one Form has that Form's buttons in its footer, on the right, its own last (spec
 * 3). A window opened over another (spec 2) has an arrow back to it before its title (on a phone, the header's arrow
 * says so too); Escape, the cross, a press outside and the arrow close it alone, the one under it as it was. Its own
 * unsaved changes hold its own presses and close; the one under it keeps its edits. Focus goes back to the row it was
 * opened from, in the window under it.
 */
export function RowWindow({ title, row, from, head, body, foot, buttons, form, formButtons = 0, back, under = false, loading = false, onClose }: {
  title: string; row: unknown; from: HTMLElement | null; head: ReactNode; body: ReactNode; foot: ReactNode; buttons: number;
  /** Kit 5 (spec 3): the Form whose buttons are the footer's, on the right, and how many it has. */
  form?: PageNode; formButtons?: number;
  /** Kit 5: the title of the window this one is open over: its head and a phone's header have a back arrow to it. */
  back?: string;
  /** Kit 5: a window is open over this one. On a computer it is not seen meanwhile, as under a confirm (index.css). */
  under?: boolean;
  /** Some of what it shows is still coming: while its first data loads it is at least 640px tall (index.css). */
  loading?: boolean; onClose: () => void;
}) {
  const { t } = usePageHost();
  const [scrolled, setScrolled] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  // What is unsaved in it holds its presses and its close back (under the surface's guard, so its presses are too).
  const guard = useUnsavedGuard();
  const close = () => guard.leave(onClose);
  // Where it opened, it stays while its data lands (`holdHead`). The dialog draws it in its portal a moment after this
  // component, so it is held from its own ref.
  const unhold = useRef<(() => void) | null>(null);
  const held = useCallback((element: HTMLDivElement | null) => {
    box.current = element;
    unhold.current?.();
    unhold.current = element ? holdHead(element) : null;
  }, []);
  useEffect(() => () => unhold.current?.(), []);
  // Its first load only: data fetched again later (after an action) keeps the size it has.
  const [firstLoad, setFirstLoad] = useState(loading);
  if (firstLoad && !loading) setFirstLoad(false);
  // As its first data lands, a few pixels short are made up (`liftToFit`). A window whose data was in as it opened was
  // centred whole.
  const fitted = useRef(!loading);
  useLayoutEffect(() => {
    if (firstLoad || fitted.current || !box.current) return;
    fitted.current = true;
    liftToFit(box.current);
  }, [firstLoad]);
  // Where the focus can go back to, found as the window opens, while its row is still in its list.
  const home = useRef<Home>({ row: null, list: null, name: null });
  useLayoutEffect(() => { home.current = homeOf(from); }, [from]);
  // Kit 5 (spec 3): the footer's places for its Form's buttons, on the right: its Submits, and its own button.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [main, setMain] = useState<HTMLElement | null>(null);
  // Round 5: where a Form's unsaved changes bar is docked, between the body and the footer.
  const [dock, setDock] = useState<HTMLElement | null>(null);
  const shown = buttons + (form ? formButtons : 0);
  // Kit 5, round 3 (critic 1, item 4): on a phone, buttons that don't fit one line with their 16px sides stack.
  // The dialog draws its content a moment after this component, so the footer is followed from its own ref.
  const [footer, setFooter] = useState<HTMLElement | null>(null);
  useFootStack(footer, shown);
  const backWords = back !== undefined ? t("Back to {title}", { title: back }) : undefined;
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogPortal>
      {/* Over another window there is still one dim: on a computer the one under it is not seen (index.css). */}
      <DialogOverlay className={cn("dash-dim bg-black/85", back !== undefined && "is-stacked")} />
      <DialogPrimitive.Content ref={held} aria-describedby={undefined} tabIndex={-1}
        className={cn("dash-window duration-200 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98]", scrolled && "is-scrolled", firstLoad && "is-loading", under && "is-under")}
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
          // Kit 4: Escape on a row that is held to be moved (reorder.tsx) puts the row back; the window stays.
          if (at instanceof Element && at.closest('.dash-grip[aria-pressed="true"]')) event.preventDefault();
        }}
        onCloseAutoFocus={event => {
          const to = backTo(from, home.current);
          if (!to) return;
          event.preventDefault();
          focusOn(to);
        }}>
        <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
        <PhoneHeader title={title} back={backWords ?? t("Close window")} onBack={close} className="dash-window-bar bg-card min-[560px]:hidden" />
        <header className={cn("dash-window-head", backWords && "has-back")}>
          {/* Kit 5: over another window, an arrow back to it before the title (a phone's is in its header). */}
          {backWords ? <button type="button" className="dash-window-back dash-focus" aria-label={backWords} onClick={close}><ArrowLeft aria-hidden="true" /></button> : null}
          {head}
        </header>
        <UnsavedGuarded guard={guard}><UnsavedHeld><WindowFootContext.Provider value={{ form, slot, main }}>
          {/* The unsaved changes bar of a Form in it is docked under the body, over the footer (round 5, critic 2):
              the body scrolls above it, so it never lies over a field. */}
          <UnsavedBarRoom room={dock}>
            <div className="dash-window-body" onScroll={event => setScrolled(event.currentTarget.scrollTop > 0)}>
              <WindowRowContext.Provider value={{ row }}>
                <InWindowContext.Provider value={true}>{body}</InWindowContext.Provider>
              </WindowRowContext.Provider>
            </div>
          </UnsavedBarRoom>
          <div ref={setDock} className="dash-save-slot dash-window-dock" />
          {shown ? <footer ref={setFooter} className={cn("dash-window-foot", form && "has-form", form && !buttons && "is-form-only")}>
            {/* The other buttons' line: the window's own Buttons, then the Form's Submits (on a phone with no room for
                one line, under the main button, scrolling sideways when they don't fit; index.css). */}
            <div className="dash-window-foot-row">
              <WindowRowContext.Provider value={{ row }}>
                <InWindowContext.Provider value={true}>{foot}</InWindowContext.Provider>
              </WindowRowContext.Provider>
              {/* The Form's Submits, drawn here by the Form (actions.tsx, FormBlock). */}
              {form ? <div ref={setSlot} className="dash-window-form-acts" /> : null}
            </div>
            {/* The Form's own button, last, and the bot's no over the footer (actions.tsx, FormBlock). */}
            {form ? <div ref={setMain} className="dash-window-form-main" /> : null}
          </footer> : null}
        </WindowFootContext.Provider></UnsavedHeld></UnsavedGuarded>
        <DialogPrimitive.Close className="dash-modal-close dash-focus dash-window-x" aria-label={t("Close window")}>
          {/* Discord's cross: thin, 15px across with its round ends, in a 32px place to press (40px on a phone). */}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.25 1.25l13.5 13.5m0-13.5l-13.5 13.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPortal>
  </Dialog>;
}
