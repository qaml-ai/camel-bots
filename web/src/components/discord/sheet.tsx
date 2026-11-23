import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Search, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * Discord mobile's select sheet. On a phone, a Select's or a Combobox's list opens from the bottom of the screen instead
 * of under its field, as Discord's app does: the page dims, the sheet slides up with a small grab handle, the field's
 * name on top, its choices in full-width 48px lines, the chosen one marked as the desktop list marks it (the filled
 * blurple circle with a white tick, an empty ring on the others; check boxes for several picks). A swipe down, a tap on
 * the dim, the cross or Escape closes it; the focus stays in it while it's open and goes back to the field after.
 *
 * - `useSheetMode()`: whether lists open as a sheet here (a finger on a narrow screen, `SHEET_MEDIA`).
 * - `Sheet`: the sheet, with a `SheetList` of `SheetOption`s in it (and `SheetGap` between groups of them).
 * - `ChoiceSheet`: a sheet of choices from a list, one or several, with a search box when given one (or when one choice
 *   is to be found among more than `LONG_LIST`).
 * - `SheetPickRoot` and `useSheetPick`: what Select's parts (controls.tsx) share on a phone.
 *
 * Its look is in its classes, not index.css; it reuses the controls' `dc-*` field, check box and tick looks.
 */

/** When a list opens as a sheet: a finger on a narrow screen. A mouse, or a tablet's width, keeps the drop-down. */
export const SHEET_MEDIA = "(pointer: coarse) and (max-width: 640px)";

/** A one-pick sheet with more lines than this gets a search box of its own. */
export const LONG_LIST = 12;

/** Words as people type them: no case, no accents, and "_", "/" and "-" as spaces ("new york" finds America/New_York). */
export const looseText = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/[_/-]+/g, " ").replace(/\s+/g, " ").trim();

let phone: MediaQueryList | null = null;
const media = () => {
  if (!phone && typeof window !== "undefined" && typeof window.matchMedia === "function") phone = window.matchMedia(SHEET_MEDIA);
  return phone;
};
const watch = (change: () => void) => {
  const query = media();
  query?.addEventListener("change", change);
  return () => query?.removeEventListener("change", change);
};

/** Whether a list opens as a sheet here. False on the server and in tests without matchMedia: the drop-down. */
export function useSheetMode(): boolean {
  return useSyncExternalStore(watch, () => media()?.matches ?? false, () => false);
}

/**
 * The last press: a pointer's (a finger, a mouse) or a key's, and what the pointer pressed. A sheet opened by a finger
 * starts with no line lit, one opened from the keyboard on its chosen line; either gives the focus back to what opened it.
 */
let byPointer = true;
let pressed: Element | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", event => { byPointer = true; pressed = event.target instanceof Element ? event.target : null; }, true);
  document.addEventListener("keydown", () => { byPointer = false; }, true);
}
/** What opened a sheet, when its caller doesn't say: the field pressed, or the one with the focus. */
const opener = (): HTMLElement | null => {
  const from = byPointer ? pressed?.closest("button, input, [role='combobox']") : document.activeElement;
  return from instanceof HTMLElement && from !== document.body ? from : null;
};

/** A field's name, as a screen reader says it: its aria-label, the words it's labelled by, or its `<label>`. */
export function nameOf(field: HTMLElement | null | undefined): string {
  if (!field) return "";
  // Words hidden from a screen reader (a required field's star) are not part of its name.
  const words = (element: Element | null | undefined) => {
    if (!element) return "";
    const copy = element.cloneNode(true) as Element;
    copy.querySelectorAll('[aria-hidden="true"]').forEach(hidden => hidden.remove());
    return copy.textContent?.replace(/\s+/g, " ").trim() ?? "";
  };
  const own = field.getAttribute("aria-label")?.trim();
  if (own) return own;
  const by = field.getAttribute("aria-labelledby");
  if (by) return by.split(/\s+/).map(id => words(document.getElementById(id))).filter(Boolean).join(" ");
  const labels = (field as HTMLInputElement).labels;
  return labels ? [...labels].map(words).filter(Boolean).join(" ") : "";
}

/** The list's keyboard: which line is lit, moved by the arrows, Home, End and typed letters; Enter or Space picks it. */
interface Nav {
  listId: string;
  titleId: string;
  list: RefObject<HTMLDivElement | null>;
  /** The lit line's id. */
  active: string | null;
  /** Whether it shows: once a key has moved it, or something is typed in the search box. A finger lights nothing. */
  lit: boolean;
  /** A search box takes the keys (the list is then not a stop for Tab). */
  searching: boolean;
  /** What the sheet's own search box holds (`looseText`): the lines without it hide. Empty for a Combobox's search,
   * which narrows its list itself. */
  filter: string;
  keys: (event: KeyboardEvent<HTMLElement>, typing: boolean) => void;
  /** The list opened: its chosen line (or its first) is the active one, in view. */
  start: () => void;
  /** A line was pressed: the keys go on from it. */
  point: (id: string) => void;
  light: () => void;
}
const NavContext = createContext<Nav | null>(null);
const useNav = () => {
  const nav = useContext(NavContext);
  if (!nav) throw new Error("SheetList and SheetOption go in a Sheet.");
  return nav;
};

export interface SheetSearch {
  value: string;
  onChange: (next: string) => void;
  /** "Search" unless given (a free Combobox's own placeholder: what is typed is its value). */
  placeholder?: string;
  /** The box's name for a screen reader: "Search" unless given. */
  label?: string;
}

export interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Its title: the field's label. Without it, the field's own name (its aria-label, aria-labelledby or `<label>`). */
  title?: ReactNode;
  /** The field it opened from, which gets the focus back. Without it, what was pressed or focused to open it. */
  field?: RefObject<HTMLElement | null>;
  /** "Done" instead of the cross, where closing keeps what was done in it (several picks, a typed value). */
  done?: boolean;
  /** A search box over the list (a Combobox's): its words, which the caller uses to narrow the list. */
  search?: SheetSearch;
  /** A search box of its own instead (a long list): what is typed hides the lines without it, and says when none has. */
  searchable?: boolean;
  /** A grey line under the title about the whole list ("Up to 3.", so lines that can't be picked have a reason). */
  note?: ReactNode;
  /** The sheet's id, for its field's aria-controls. */
  id?: string;
  /** Escape closes it; this hears it first (a free Combobox puts back what it held). */
  onEscapeKeyDown?: () => void;
  children: ReactNode;
}

/** The sheet's colours in each theme: its surface, its lines' fill, a pressed line, the lines between, the handle. */
const COLORS = cn(
  "[--sheet-bg:var(--muted)] [--sheet-card:var(--card)] [--sheet-press:color-mix(in_oklab,var(--foreground)_7%,var(--card))] [--sheet-line:var(--border)]",
  "[--sheet-handle:color-mix(in_oklab,var(--foreground)_18%,transparent)]",
  "dark:[--sheet-bg:var(--popover)] dark:[--sheet-card:color-mix(in_oklab,var(--foreground)_5%,var(--popover))]",
  "dark:[--sheet-press:color-mix(in_oklab,var(--foreground)_11%,var(--popover))] dark:[--sheet-line:color-mix(in_oklab,var(--foreground)_7%,transparent)]",
  "dark:[--sheet-handle:color-mix(in_oklab,var(--foreground)_24%,transparent)]",
  "[.discord_&]:[--sheet-bg:var(--dc-window)] [.discord_&]:[--sheet-card:#232428] [.discord_&]:[--sheet-press:#2e2f34] [.discord_&]:[--sheet-line:#2c2d32]",
  "[.discord_&]:[--sheet-handle:#4e5058]",
);
/** At most 80% of the screen, and of what the on-screen keyboard leaves (16px under the top of that). */
const TALL = "min(80dvh, calc(var(--sheet-room, 100dvh) - 16px))";
/** iOS's sheet curve: quick out, a soft landing. */
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";

/**
 * The sheet: a dialog from the bottom of the screen, titled by its field, holding a `SheetList` (or a line saying
 * nothing matches). Rounded top corners, a grab handle, the title with a cross (or "Done") on its right, a grey note
 * under it when given one, then a search box when given one (or `searchable`); the list scrolls inside, a hairline over
 * it once it has scrolled, the sheet 80% of the screen at most (and the whole of that with a search box, so it doesn't
 * jump as the list narrows), lifted above the on-screen keyboard, clear of the phone's home bar.
 */
export function Sheet({ open, onOpenChange, title, field, done = false, search, searchable = false, note, id, onEscapeKeyDown, children }: SheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const listId = useId();
  const box = useRef<HTMLDivElement | null>(null);
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const setBox = useCallback((element: HTMLDivElement | null) => { box.current = element; setNode(element); }, []);
  const dim = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string | null>(null);
  const [lit, setLit] = useState(false);
  // What opened it and its name, kept while it slides away.
  const from = useRef<HTMLElement | null>(null);
  const [named, setNamed] = useState("");
  // Its own search (a long list), empty each time it opens.
  const [own, setOwn] = useState("");
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOwn("");
  }
  // Its search box: the caller's (a Combobox's), or its own (a long list).
  const finder = search ?? (searchable ? { value: own, onChange: setOwn } : undefined);
  const query = finder?.value;
  const lastQuery = useRef(query);
  // Opened by a finger: typing doesn't light the first line (it would look pressed); Enter still picks it.
  const touchOpened = useRef(false);
  // Its own search found nothing.
  const [nothing, setNothing] = useState(false);
  // The list has scrolled: a hairline under the top part.
  const [scrolled, setScrolled] = useState(false);
  const ahead = useRef({ text: "", at: -Infinity });
  // While it slides up, a press on the dim doesn't close it, as iOS's sheets don't: the second tap of a quick double tap
  // on the field lands on the dim.
  const [entering, setEntering] = useState(false);

  useLayoutEffect(() => {
    if (!open) return;
    from.current = field?.current ?? opener();
    if (title === undefined) setNamed(nameOf(from.current));
    lastQuery.current = query;
    touchOpened.current = byPointer;
    setNothing(false);
    setScrolled(false);
    setEntering(true);
    // Its slide's end says when it's in place; this, if the slide never runs (a background tab).
    const settled = setTimeout(() => setEntering(false), 450);
    return () => clearTimeout(settled);
    // Only when it opens: the title and the words typed then are the opening ones.
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useSwipeDown(node, scroller, dim, () => onOpenChange(false));
  useKeyboardRoom(node);

  /** The lines that can be picked, in order. */
  const lines = () => [...(list.current?.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])') ?? [])];
  /** A line into view: the list scrolls, never the page (scrollIntoView would move the page under the sheet). */
  const reveal = (line: HTMLElement, middle = false) => {
    // As the list opens, its own effect runs before the area round it has its ref: the area is the list's parent.
    const area = scroller.current ?? list.current?.parentElement;
    if (!area) return;
    const top = line.getBoundingClientRect().top - area.getBoundingClientRect().top + area.scrollTop;
    const bottom = top + line.offsetHeight;
    if (middle) area.scrollTop = top - (area.clientHeight - line.offsetHeight) / 2;
    else if (top < area.scrollTop) area.scrollTop = top - 8;
    else if (bottom > area.scrollTop + area.clientHeight) area.scrollTop = bottom - area.clientHeight + 8;
  };
  const go = (line: HTMLElement | undefined) => {
    if (!line) return;
    // The keys are in use: what is typed next lights its first match.
    touchOpened.current = false;
    setActive(line.id);
    setLit(true);
    reveal(line);
  };

  // What is typed narrows the list: its first line is the one Enter picks, lit (not after a finger opened it), and the
  // list starts at its top.
  useLayoutEffect(() => {
    if (!open || query === lastQuery.current) return;
    lastQuery.current = query;
    const first = lines()[0];
    setActive(first?.id ?? null);
    setLit(!!first && !!query && !touchOpened.current);
    setNothing(!search && !!query && !list.current?.querySelector('[role="option"]'));
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

  const keys = (event: KeyboardEvent<HTMLElement>, typing: boolean) => {
    if (event.nativeEvent.isComposing) return;
    const all = lines();
    const at = all.findIndex(line => line.id === active);
    const here = all[at];
    // A key's first press lights the line where the list is; the next ones move.
    const step = (by: number) => go(lit && here ? all[Math.min(Math.max(at + by, 0), all.length - 1)] : here ?? all[0]);
    const aheadNow = event.timeStamp - ahead.current.at < 800 && !!ahead.current.text;
    if (event.key === "ArrowDown") step(1);
    else if (event.key === "ArrowUp") step(-1);
    else if (event.key === "Home" && !typing) go(all[0]);
    else if (event.key === "End" && !typing) go(all[all.length - 1]);
    else if (event.key === "Enter" || (event.key === " " && !typing && !aheadNow)) {
      // Enter in the search box with nothing to pick closes the sheet (a free Combobox keeps what was typed).
      if (here) here.click();
      else if (typing && event.key === "Enter") onOpenChange(false);
    } else if (!typing && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // Typed letters go to the next line starting with them, as in any select.
      const text = (aheadNow ? ahead.current.text : "") + event.key.toLowerCase();
      ahead.current = { text, at: event.timeStamp };
      const after = text.length === 1 ? at + 1 : Math.max(at, 0);
      go([...all.slice(after), ...all.slice(0, after)].find(line => (line.dataset.text ?? "").startsWith(text)));
    } else return;
    event.preventDefault();
  };

  const nav: Nav = {
    listId, titleId, list, active, lit, searching: !!finder, filter: search ? "" : looseText(own), keys,
    start: () => {
      const all = lines();
      const chosen = all.find(line => line.getAttribute("aria-selected") === "true") ?? all[0];
      setActive(chosen?.id ?? null);
      setLit(!byPointer);
      if (chosen) reveal(chosen, true);
    },
    point: lineId => { setActive(lineId); setLit(false); },
    light: () => setLit(true),
  };

  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      {/* Discord's dim (index.css, --dc-dim): lighter on the light theme. A tap on it closes the sheet. */}
      <Dialog.Overlay ref={dim} className="fixed inset-0 z-50 bg-(--dc-dim) duration-300 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:duration-200" />
      {/* data-sheet: what a test finds it by (a window under it is a dialog too). Described by its note when it has one
          (Radix's Description), else by nothing. */}
      <Dialog.Content ref={setBox} {...(id ? { id } : {})} {...(note ? {} : { "aria-describedby": undefined })} data-sheet=""
        onAnimationEnd={event => { if (event.target === event.currentTarget) setEntering(false); }}
        style={{ height: finder ? TALL : undefined, maxHeight: TALL }}
        className={cn(COLORS, "fixed inset-x-0 bottom-[var(--sheet-kb,0px)] z-50 flex flex-col rounded-t-2xl bg-(--sheet-bg) text-foreground shadow-[0_-8px_32px_rgb(0_0_0/0.28)] outline-none",
          // It slides up and back down; with reduced motion it fades in and out instead.
          "duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:duration-200",
          "motion-safe:data-[state=open]:slide-in-from-bottom motion-safe:data-[state=closed]:slide-out-to-bottom motion-reduce:data-[state=open]:fade-in-0 motion-reduce:data-[state=closed]:fade-out-0")}
        onOpenAutoFocus={event => {
          // A finger: the sheet itself (no line lit, no keyboard popping up). A key: the search box, or the list.
          event.preventDefault();
          (byPointer ? box.current : searchBox.current ?? list.current ?? box.current)?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={event => {
          const to = field?.current ?? from.current;
          if (!to?.isConnected) return;
          event.preventDefault();
          to.focus({ preventScroll: true });
        }}
        onPointerDownOutside={event => { if (entering) event.preventDefault(); }}
        onEscapeKeyDown={() => onEscapeKeyDown?.()}>
        <NavContext value={nav}>
          {/* The grab handle: the whole top of the sheet takes the swipe, this says so. */}
          <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 flex-none rounded-full bg-(--sheet-handle)" />
          <div className="flex flex-none items-center gap-3 px-4 pt-3 pb-3">
            {/* The words have an id of their own, for the list's name: the title's own id is Radix's. */}
            <Dialog.Title className="line-clamp-2 min-w-0 flex-1 text-lg leading-6 font-bold text-dc-strong [overflow-wrap:anywhere]"><span id={titleId}>{title ?? named}</span></Dialog.Title>
            {done
              ? <Dialog.Close className="relative -mr-1 flex-none rounded-md px-1 text-base leading-8 font-semibold text-dc-blurple-text before:absolute before:-inset-x-2 before:-inset-y-1.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{t("Done")}</Dialog.Close>
              // The app's one close cross (ModalX's): 24px, Discord's softer grey; a 44px place to press.
              : <Dialog.Close className="relative -mr-1 grid size-8 flex-none place-items-center rounded-sm text-dc-subtle before:absolute before:-inset-1.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <X aria-hidden="true" className="size-6" />
                <span className="sr-only">{t("Close")}</span>
              </Dialog.Close>}
          </div>
          {note ? <Dialog.Description className="-mt-2 flex-none px-4 pb-3 text-sm leading-[18px] text-muted-foreground">{note}</Dialog.Description> : null}
          {finder ? <div className="flex-none px-4 pb-3">
            {/* SearchField's look (controls.tsx): the magnifier, a cross once something is typed. It is the list's
                combobox: the arrows move in the list while the words stay here. */}
            <div className="dc-field dc-search" onPointerDown={event => {
              if (event.target === event.currentTarget) { event.preventDefault(); searchBox.current?.focus(); }
            }}>
              <input ref={searchBox} type="search" role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
                aria-activedescendant={lit && active ? active : undefined} aria-label={finder.label ?? t("Search")} placeholder={finder.placeholder ?? t("Search")}
                value={finder.value} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"
                onChange={event => finder.onChange(event.target.value)} onKeyDown={event => keys(event, true)} />
              {finder.value
                // Pressed, the words go and the keyboard stays up.
                ? <button type="button" className="dc-clear" aria-label={t("Clear search")} onPointerDown={event => event.preventDefault()}
                  onClick={() => { finder.onChange(""); searchBox.current?.focus(); }}><X aria-hidden="true" /></button>
                : <Search className="dc-search-icon" aria-hidden="true" />}
            </div>
          </div> : null}
          {/* Once the list scrolls under the top part, a hairline between them, as Discord's sheets have. */}
          <div ref={scroller} data-scrolled={scrolled || undefined} onScroll={event => setScrolled(event.currentTarget.scrollTop > 0)}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-transparent px-4 pb-[max(16px,env(safe-area-inset-bottom))] data-scrolled:border-(--sheet-line)">
            {children}
            {nothing ? <p role="status" className={EMPTY}>{t("Nothing matches.")}</p> : null}
          </div>
        </NavContext>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

/**
 * The sheet's list: its lines as one rounded group, as Discord's app groups a sheet's rows, a thin line between
 * them. `multiple`: several can be chosen (each line has a check box). Named by the sheet's title unless `label`.
 * With no search box it takes the keyboard itself; with one, the box does.
 */
export function SheetList({ multiple = false, label, children }: { multiple?: boolean; label?: string; children: ReactNode }) {
  const nav = useNav();
  useLayoutEffect(() => nav.start(), []); // eslint-disable-line react-hooks/exhaustive-deps
  return <div ref={nav.list} id={nav.listId} role="listbox" aria-multiselectable={multiple || undefined} aria-label={label} aria-labelledby={label ? undefined : nav.titleId}
    aria-activedescendant={nav.lit && nav.active ? nav.active : undefined} tabIndex={nav.searching ? undefined : 0}
    onKeyDown={nav.searching ? undefined : event => nav.keys(event, false)}
    onFocus={event => { if (!byPointer && event.target === event.currentTarget) nav.light(); }}
    className="flex flex-col outline-none">
    {children}
  </div>;
}

/** What a sheet says when nothing in it matches what is typed: in the middle, in the list's own words' size. */
const EMPTY = "px-4 py-10 text-center text-base leading-5 text-muted-foreground [overflow-wrap:anywhere]";

/** Room between two groups of a sheet's lines (Select's separator, "Not about a specific bot"). None while its own search
 * narrows the list: the lines left are one group. */
export function SheetGap() {
  const nav = useNav();
  if (nav.filter) return null;
  return <div aria-hidden="true" data-sheet-gap="" className="h-3 flex-none" />;
}

/** One line: 48px, its label in 16px words, a grey line under it if it has a description, a short grey word at its end
 * if it has a detail; corners rounded where its group starts and ends, a thin line above it inside a group (from its
 * words, when it has an icon, as Discord's and iOS's lists draw it). */
const LINE = cn(
  "relative flex min-h-12 cursor-pointer items-center gap-3 bg-(--sheet-card) px-4 py-3.5 text-base leading-5 font-medium text-dc-strong select-none [-webkit-tap-highlight-color:transparent]",
  "first:rounded-t-xl last:rounded-b-xl [[data-sheet-gap]+&]:rounded-t-xl [&:has(+[data-sheet-gap])]:rounded-b-xl",
  "not-first:before:absolute not-first:before:top-0 not-first:before:right-0 not-first:before:left-4 not-first:before:h-px not-first:before:bg-(--sheet-line) [[data-sheet-gap]+&]:before:hidden",
  // 16px in, a 20px icon and 12px: where the words start.
  "not-first:data-icon:before:left-12",
  // Pressed with a finger, and lit by the keys: a little lighter, as Discord's rows are, the thin lines round it gone.
  "data-active:bg-(--sheet-press) data-active:before:hidden [[data-active]+&]:before:hidden",
  "[&:active:not([aria-disabled])]:bg-(--sheet-press) [&:active:not([aria-disabled])]:before:hidden [:active:not([aria-disabled])+&]:before:hidden",
  "aria-disabled:cursor-not-allowed [&[aria-disabled]>*]:opacity-50",
);

/**
 * A line of a SheetList. `selected`: it is chosen. `mark`: how that shows, `tick` (one choice: an empty ring on every
 * line, the chosen one Discord's filled blurple circle with a white tick) or `check` (several: a check box on every
 * line). A press calls `onSelect`; one choice's sheet closes then (ChoiceSheet does it, or its caller). `textValue`: the
 * words typed letters find it by, when its label isn't plain text. In a sheet with a search box of its own, it hides
 * while its words (as shown) don't have what is typed.
 */
export function SheetOption({ selected, disabled, icon, description, detail, mark = "tick", textValue, onSelect, children }: {
  selected: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  description?: ReactNode;
  detail?: ReactNode;
  mark?: "tick" | "check";
  textValue?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  const nav = useNav();
  const id = useId();
  const text = (textValue ?? (typeof children === "string" ? children : "")).toLowerCase();
  const line = useRef<HTMLDivElement>(null);
  // Its words as shown (its label, description and detail, whatever draws them), kept while it is hidden.
  const words = useRef(looseText([text, description, detail].filter(part => typeof part === "string").join(" ")));
  useLayoutEffect(() => { if (line.current) words.current = looseText(line.current.textContent ?? ""); });
  if (nav.filter && words.current && !words.current.includes(nav.filter)) return null;
  return <div ref={line} id={id} role="option" aria-selected={selected} aria-disabled={disabled || undefined} data-text={text}
    data-active={nav.lit && nav.active === id ? "" : undefined} data-icon={icon ? "" : undefined} className={LINE}
    // The focus stays where it is (the search box, its keyboard up) while lines are picked.
    onPointerDown={event => event.preventDefault()}
    onClick={() => { if (disabled) return; nav.point(id); onSelect(); }}>
    {icon ? <span className="flex w-5 flex-none items-center justify-center">{icon}</span> : null}
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 [overflow-wrap:anywhere]">
      <span>{children}</span>
      {description ? <span className="text-sm leading-[18px] font-normal text-muted-foreground">{description}</span> : null}
    </span>
    {detail ? <span className="max-w-[45%] min-w-0 flex-none truncate text-sm leading-[18px] font-normal text-muted-foreground">{detail}</span> : null}
    {mark === "check"
      // The check box's look, as a mark: the line is what's pressed and what a screen reader hears.
      ? <input type="checkbox" className="dc-checkbox pointer-events-none" checked={selected} readOnly tabIndex={-1} aria-hidden="true" />
      : selected ? <SheetTick /> : <span aria-hidden="true" className="size-6 flex-none rounded-full border-2 border-(--dc-check-edge)" />}
  </div>;
}

/** The chosen line's mark (controls.tsx's ChosenMark, `dc-tick`), 24px as a phone's other marks are. */
function SheetTick() {
  return <svg viewBox="0 0 20 20" aria-hidden="true" className="dc-tick static size-6 flex-none translate-none">
    <circle cx="10" cy="10" r="10" />
    <path d="M5.8 10.4l2.8 2.8 5.6-6" />
  </svg>;
}

/** A choice in a ChoiceSheet: what Select's choices and Combobox's options both have. */
export interface SheetChoice {
  value: string;
  label: string;
  description?: string;
  detail?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

/**
 * A sheet of choices: Select's list (one, or `multiple`), or Combobox's (with `search`, the choices then being what
 * matches). `chosen`: the chosen values. A press calls `onPick` with the choice; one choice's sheet then closes, a
 * sheet of several stays open with "Done" on top. `emptyText`: what it says when no choice matches ("Nothing matches.").
 * One choice among more than `LONG_LIST`, without a `search`, gets a search box of its own.
 */
export function ChoiceSheet({ choices, chosen, multiple = false, onPick, emptyText, listLabel, done, ...sheet }: Omit<SheetProps, "children"> & {
  choices: readonly SheetChoice[];
  chosen: readonly string[];
  multiple?: boolean;
  onPick: (choice: SheetChoice) => void;
  emptyText?: ReactNode;
  /** The list's name, when it isn't the title ("Choices for Watched channels"). */
  listLabel?: string;
}) {
  const { t } = useI18n();
  return <Sheet {...sheet} done={done ?? multiple} searchable={sheet.searchable ?? (!sheet.search && !multiple && choices.length > LONG_LIST)}>
    {choices.length
      ? <SheetList multiple={multiple} label={listLabel}>
        {choices.map(choice => <SheetOption key={choice.value} selected={chosen.includes(choice.value)} disabled={choice.disabled} icon={choice.icon}
          description={choice.description} detail={choice.detail} mark={multiple ? "check" : "tick"}
          onSelect={() => { onPick(choice); if (!multiple) sheet.onOpenChange(false); }}>{choice.label}</SheetOption>)}
      </SheetList>
      : <p role="status" className={EMPTY}>{emptyText ?? t("Nothing matches.")}</p>}
  </Sheet>;
}

/**
 * What Select's parts share on a phone (controls.tsx): SelectRoot holds the value and whether the sheet is open, its
 * field registers itself (to get the focus back and give the sheet its name), SelectList is the sheet, each SelectOption
 * one of its lines.
 */
export interface SheetPick {
  value: string;
  pick: (value: string) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  field: RefObject<HTMLElement | null>;
}
const PickContext = createContext<SheetPick | null>(null);

export function SheetPickRoot({ value, onChange, open, onOpenChange, children }: {
  value: string; onChange: (next: string) => void; open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode;
}) {
  const field = useRef<HTMLElement | null>(null);
  // As Radix's select: picking what is already chosen changes nothing.
  return <PickContext value={{ value, pick: next => { if (next !== value) onChange(next); }, open, setOpen: onOpenChange, field }}>{children}</PickContext>;
}

/** Inside a SelectRoot on a phone: its value, sheet and field. Null elsewhere (the drop-down). */
export const useSheetPick = () => useContext(PickContext);

/**
 * A finger drags the sheet down: from its top part, or from its list once that is at its top (else the list scrolls).
 * Let go past a third of the way (160px at most), or with a flick, and it closes from where it is; otherwise it springs
 * back. The dim fades as it goes. Touch events, not pointer ones: only a touchmove can stop the list scrolling.
 */
function useSwipeDown(node: HTMLElement | null, scroller: RefObject<HTMLElement | null>, dim: RefObject<HTMLElement | null>, close: () => void) {
  const closing = useRef(close);
  useEffect(() => { closing.current = close; });
  useEffect(() => {
    if (!node) return;
    let state: "idle" | "wait" | "drag" | "pass" = "idle";
    let startX = 0, startY = 0, inList = false, offset = 0, lastY = 0, lastAt = 0, speed = 0;
    // The sheet's `translate`, apart from the `transform` its slide uses: closing slides on from where the finger left it.
    const place = (y: number, ease: boolean) => {
      const timing = ease ? `0.3s ${EASE}` : "0s";
      node.style.transition = `translate ${timing}`;
      node.style.translate = y ? `0 ${y}px` : "";
      const shade = dim.current;
      if (!shade) return;
      shade.style.transition = `opacity ${timing}`;
      shade.style.opacity = y ? String(Math.max(0, 1 - y / node.offsetHeight)) : "";
    };
    const down = (event: TouchEvent) => {
      if (event.touches.length !== 1) { state = "pass"; return; }
      const touch = event.touches[0];
      startX = touch.clientX;
      startY = lastY = touch.clientY;
      lastAt = event.timeStamp;
      speed = offset = 0;
      inList = event.target instanceof Node && !!scroller.current?.contains(event.target);
      state = "wait";
    };
    const move = (event: TouchEvent) => {
      if (state === "idle" || state === "pass" || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const dy = touch.clientY - startY;
      if (state === "wait") {
        // The first move decides: down (and the list at its top) drags the sheet, anything else is the page's.
        const atTop = !inList || (scroller.current?.scrollTop ?? 0) <= 0;
        state = dy > 0 && dy >= Math.abs(touch.clientX - startX) && atTop && event.cancelable ? "drag" : "pass";
        if (state === "pass") return;
      }
      event.preventDefault();
      offset = Math.max(0, dy);
      speed = (touch.clientY - lastY) / Math.max(1, event.timeStamp - lastAt);
      lastY = touch.clientY;
      lastAt = event.timeStamp;
      place(offset, false);
    };
    const up = () => {
      if (state === "drag") {
        if (offset > Math.min(160, node.offsetHeight / 3) || (speed > 0.45 && offset > 24)) closing.current();
        else place(0, true);
      }
      state = "idle";
    };
    node.addEventListener("touchstart", down, { passive: true });
    node.addEventListener("touchmove", move, { passive: false });
    node.addEventListener("touchend", up);
    node.addEventListener("touchcancel", up);
    return () => {
      node.removeEventListener("touchstart", down);
      node.removeEventListener("touchmove", move);
      node.removeEventListener("touchend", up);
      node.removeEventListener("touchcancel", up);
    };
  }, [node, scroller, dim]);
}

/**
 * The on-screen keyboard covers the bottom of the page without making it shorter (iOS, and Chrome on Android): the
 * sheet sits above it (`--sheet-kb`), no taller than what it leaves (`--sheet-room`). Not while the page is zoomed in.
 */
function useKeyboardRoom(node: HTMLElement | null) {
  useEffect(() => {
    const view = typeof window === "undefined" ? undefined : window.visualViewport;
    if (!node || !view) return;
    const fit = () => {
      const zoomed = Math.abs(view.scale - 1) > 0.01;
      const under = zoomed ? 0 : Math.max(0, window.innerHeight - view.height - view.offsetTop);
      node.style.setProperty("--sheet-kb", `${Math.round(under)}px`);
      if (zoomed) node.style.removeProperty("--sheet-room");
      else node.style.setProperty("--sheet-room", `${Math.round(view.height)}px`);
    };
    fit();
    view.addEventListener("resize", fit);
    view.addEventListener("scroll", fit);
    return () => {
      view.removeEventListener("resize", fit);
      view.removeEventListener("scroll", fit);
    };
  }, [node]);
}
