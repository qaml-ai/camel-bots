import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, CircleAlert } from "lucide-react";
import { AlertDialog as AlertDialogPrimitive, Popover as PopoverPrimitive } from "radix-ui";
import { toast } from "sonner";
import { formPreviewArgs, isPageNode, resolveProps, resolveValue, type PageFormat, type PageNode, type PageResolver } from "@shared/pages";
import { showIfMatches } from "@shared/pages/field-values";
import { parseDuration } from "@shared/bot-config";
import { Dots } from "@/components/discord/dots";
import { AlertDialog, AlertDialogOverlay, AlertDialogPortal } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PersonView } from "./cells";
import { DashSelect } from "./dash-select";
import { clockLabel, dayFrom, durationMs, durationOf, durationValue, durationWords, localZone, parseClock, parseDay, readDuration, splitWall, utcIso, wallFrom } from "./dates";
import { DateField, DateTimeField, DurationField, TimeField } from "./field-date";
import { ChipsField } from "./field-chips";
import { ColorField, colourText } from "./field-color";
import { EmojiField } from "./field-emoji";
import { PICTURE_PENDING, PictureField } from "./field-picture";
import { toastPlace } from "./toast-room";
import { isPictureId } from "./pictures";
import { cellFlex, FieldListBlock } from "./field-list";
import { ChoicesField, PickerField, type PickSpec } from "./field-pick";
import { isLiveLine, LiveArgsContext, LivePreview, livePreviewsOf, PREVIEW_WAIT_MS, useSettled } from "./form-preview";
import { isSomething, knownZone, plain } from "./format";
import { dataIndexes, errorHeadline, useFetchRow, usePageHost, type CallResult, type DataState, type PageHost, InWindowContext } from "./host";
import { Spoiler } from "./markdown-view";
import { isSpoiler, textParts } from "./message";
import { useWidthMarks } from "./own-width";
import { fieldFirst } from "./room";
import { UnsavedBar } from "./unsaved-bar";
import { useHeldPress, useUnsavedReport, useWatchSave } from "./unsaved-guard";

/**
 * Button and Form (docs/design/pages.md §1, and Kit 2's "Button children"): they call a method; every click carries a
 * call id made here. Their look is the dashboard block in index.css (`dash-*`), sized by the page's own width.
 */

export const newCallId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `call-${Date.now()}-${Math.random().toString(36).slice(2)}`);

/**
 * The calls of one control, or of one Form and its Submits (kit 5): one at a time for all of them, the next press
 * doing nothing (null) while one runs. Each button (`key`) keeps its own call id: made for a press, and kept for that
 * button's next press only when the answer was lost, so the server answers once for both (a write is never retried by
 * itself). The server ties an id to its method and args, so two buttons never share one. `busy` hears which button's
 * call runs, and null when none does.
 */
export function callQueue(call: (method: string, args: Record<string, unknown>, id: string) => Promise<CallResult>, busy: (key: string | null) => void = () => {}) {
  let running: string | null = null;
  const ids = new Map<string, string>();
  return {
    running: () => running,
    async run(key: string, method: string, args: Record<string, unknown>): Promise<CallResult | null> {
      if (running !== null) return null;
      running = key;
      busy(key);
      const id = ids.get(key) ?? newCallId();
      ids.set(key, id);
      try {
        const result = await call(method, args, id);
        if (result.outcome !== "unknown") ids.delete(key);
        return result;
      } finally {
        running = null;
        busy(null);
      }
    },
  };
}

/** A `callQueue` for a component: the host's call as it is now, and which button's call runs, as state. */
function useCalls() {
  const host = usePageHost();
  const now = useRef(host);
  now.current = host;
  const [running, setRunning] = useState<string | null>(null);
  const [queue] = useState(() => callQueue((method, args, id) => now.current.call(method, args, id), setRunning));
  return { running, queue };
}

/**
 * One method call at a time from one control. A call whose answer was lost keeps its id for the next click, so the
 * server answers once for both (a write is never retried by itself). It says how the call went; the control shows it.
 */
function useAction(method: string) {
  const { running, queue } = useCalls();
  return { busy: running !== null, run: (args: Record<string, unknown>) => queue.run("one", method, args) };
}

/** What a press that did not work says, in place: the bot's own words, or ours with the owner's detail a layer down. */
export interface Problem { words: string; details?: string }
export function problemOf(result: CallResult | null, host: Pick<PageHost, "t" | "isOwner">): Problem | null {
  if (!result || result.outcome === "ok") return null;
  if (result.outcome === "refused" || result.outcome === "invalid") return { words: result.words };
  if (result.outcome === "unknown") return { words: host.t("Couldn't tell if that worked. Try again.") };
  const { error } = result;
  return { words: errorHeadline(error, host.t, "do"), ...(host.isOwner && error.message ? { details: `${error.message}${error.runId ? ` · ${host.t("Run {runId}", { runId: error.runId })}` : ""}` } : {}) };
}
/** The same as a toast, where a control has nowhere of its own to say it (a form's crash, as before kit 2). */
function toastProblem(problem: Problem | null, near?: Element | null) {
  if (problem) toast.error(problem.words, { description: problem.details, ...toastPlace(near) });
}

/**
 * A method's done words (kit 3, docs/design/pages.md "Done words"): in the page's toast, where a failed method's words
 * go, in the success look, at the bottom in the middle as Discord's are. Titled "{bot} says" with the words under it,
 * as the bot's no is in a toast, so they never read as the app's own (spec 9.2). Plain text; the toaster tells a screen
 * reader politely (its list is `aria-live="polite"`, what `role="status"` is). Nothing is drawn over the page.
 */
/** A Form's row of buttons (or its one button), which its toast keeps clear of; in a window's footer, the footer is. */
const buttonsOf = (form: HTMLFormElement | null) => form?.querySelector(":scope > .dash-form-acts, :scope > .dash-form-foot, :scope > .dash-btn") ?? null;
/** The toast's check in Discord's green: the app's toasts are otherwise one colour. */
const DONE_TOAST = { icon: "text-dc-green-text" };
export function doneToast(words: string, host: Pick<PageHost, "t" | "botName">, near?: Element | null) {
  // Kit 5, round 3: above the buttons pressed and a window's footer, never over them (toast-room.ts).
  toast.success(host.t("{bot} says", { bot: host.botName }), { description: words, position: "bottom-center", classNames: DONE_TOAST, ...toastPlace(near) });
}

/**
 * A button's check for a moment after a press whose method said what it did, as Discord's "Copied" is: 2 seconds.
 * Marked again, it starts its 2 seconds over.
 */
function useDoneMark() {
  const [mark, setMark] = useState(0);
  useEffect(() => {
    if (mark === 0) return;
    const timer = setTimeout(() => setMark(0), 2000);
    return () => clearTimeout(timer);
  }, [mark]);
  return { on: mark !== 0, show: () => setMark(old => old + 1), clear: () => setMark(0) };
}

/**
 * How a press of a button with no window ends: nothing when it worked; the bot's no in a note by the button
 * (`note`); a failure, ours, as a toast. A no whose button has gone meanwhile (`here` false: its row left the list,
 * its window or tab closed) is the one toast the bot gets, titled "{bot} says" with the bot's words under it, so they
 * never read as the app's own (spec 9.2), not even from a bot named like us (security round two, item 3).
 */
export function pressEnded(result: CallResult | null, here: boolean, host: Pick<PageHost, "t" | "isOwner" | "botName">, note: (words: string) => void, done?: () => void) {
  if (!result) return;
  // Kit 3: the method's done words in the toast, to whoever pressed, and a check on the button while it is there.
  if (result.outcome === "ok") { if (result.done) { doneToast(result.done, host); if (here) done?.(); } return; }
  if (result.outcome === "invalid") { if (here) note(result.words); else toastProblem(problemOf(result, host)); return; }
  if (result.outcome !== "refused") toastProblem(problemOf(result, host));
  else if (here) note(result.words);
  else toast.error(host.t("{bot} says", { bot: host.botName }), { description: result.words, ...toastPlace() });
}

/**
 * What the bot said about something that didn't work, and the run it was: for the bot's owner, one layer down. Closed,
 * it is the word "Details" under the sentence. Open, the line shows whole, to read and to copy.
 */
export function ErrorDetails({ text }: { text: string }) {
  const { t } = usePageHost();
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className="dash-details">
    <button type="button" className="dash-details-toggle dash-focus" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      {t("Details")}<ChevronDown aria-hidden="true" className={cn("size-3.5 transition-transform", open && "rotate-180")} />
    </button>
    <p id={id} hidden={!open} className="dash-details-text">{text}</p>
  </div>;
}

/**
 * What takes the focus for a field's id: the element itself when it can, else the first thing in it that can (kit 4: a
 * colour's chosen swatch, a FieldList's first cell).
 */
export const focusable = (element: HTMLElement | null): HTMLElement | null =>
  !element ? null : element.matches("input, textarea, button, select, [tabindex]:not([tabindex='-1'])") ? element : element.querySelector<HTMLElement>("[tabindex='0'], input, textarea, button");

/** A problem in place, in red: in a window over its buttons, under a form's button. */
function ProblemLine({ problem, className }: { problem: Problem; className?: string }) {
  return <div role="alert" className={cn("dash-refuse", className)}>
    <CircleAlert aria-hidden="true" />
    <div className="dash-refuse-text">
      <p>{problem.words}</p>
      {problem.details ? <ErrorDetails text={problem.details} /> : null}
    </div>
  </div>;
}

/** Whether what is drawn sits in a row's window (host.ts). */
export { InWindowContext };

/**
 * The dashboard's one confirm window, to the measure of Discord's own (index.css): a title, a cross at the top right,
 * a line of text under the title, then the window's body (more lines, a person, fields), and under that two buttons of
 * one width, the one that acts on the right. When the action's words need more than half the line, nothing shrinks:
 * the two stack at full width, the action on top. With no `text`, `hidden` is what a screen reader hears under the
 * title. The words are the caller's, already translated. It grows a little and fades in. On a phone its buttons stack
 * at full width (index.css, by the screen's width, because the window opens outside the page).
 *
 * The cross does what Cancel does and is always named `close` ("Close window"), never the action's word. It is the
 * last thing in the window, so the keyboard still starts on Cancel, or with a mouse on the first field when there is
 * one (`fieldFirst`: on a touch screen a field with the focus brings up the keyboard over the window).
 *
 * The window stays open while its action's call runs (`busy`): the button that acts shows the dots at its own width
 * and fill, and nothing in the window takes a press (Cancel, the cross and Escape included) until the caller closes
 * it. A press that did not work says so in place (`problem`), over the buttons, and the window stays. `off`: the
 * button that acts can't be pressed yet (nothing chosen), and is grey, as a disabled button is. `tone="green"`: the
 * button that acts publishes, green as the app's Publish buttons are. `wideAction`: its words change as things are
 * chosen ("Use 1 setting"), so it keeps a width that holds them and Cancel stays put. `from`: where the focus goes
 * back to, when what asked was disabled as the window opened (it took a moment to know it would ask).
 *
 * Over a row's window (`InWindowContext`) there is one dim behind both: on a computer the window under it is hidden,
 * so this one adds none (index.css); on a phone the window under it fills the screen and this one dims it.
 *
 * When it closes, focus goes back to what had it when the window opened (the button that asked), while that is still
 * in the page. The dialog gives focus back to its own trigger, and this window has none.
 */
export function ConfirmWindow({ title, text, hidden, body, problem, action, cancel, close, tone, busy = false, off = false, wideAction = false, from, first, onConfirm, onCancel }: {
  title: ReactNode; text?: string; hidden?: string; body?: ReactNode; problem?: Problem | null; action: string; cancel: string; close: string; tone: "default" | "danger" | "green";
  busy?: boolean; off?: boolean; wideAction?: boolean; from?: Element | null; first?: () => HTMLElement | null; onConfirm: () => void; onCancel: () => void;
}) {
  const stacked = useContext(InWindowContext);
  const leave = () => { if (!busy) onCancel(); };
  const opener = useRef<Element | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // The last Escape the dialog gave this window. It gives Escape to the top window, but makes a new one the top only
  // after the next paint: until then Escape goes to what was open under it (a row's window, which leaves it alone,
  // window.tsx), or nowhere. An Escape from inside this window that the dialog did not give it closes it here.
  const given = useRef<Event | null>(null);
  const hold = useHeldTop();
  // One ref for the life of the window: a new one each render would watch it afresh and miss a change of its height.
  const setBox = useCallback((element: HTMLDivElement | null) => { box.current = element; hold(element); }, [hold]);
  return <AlertDialog open onOpenChange={open => { if (!open) leave(); }}>
    <AlertDialogPortal>
      <AlertDialogOverlay className={cn("dash-dim bg-black/85", stacked && "is-stacked")} />
      <AlertDialogPrimitive.Content ref={setBox} className="dash-modal duration-200 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
        // Read before the dialog moves focus to Cancel (ours runs first). With fields and a mouse, the first one has it.
        onOpenAutoFocus={event => {
          opener.current = from ?? document.activeElement;
          const field = fieldFirst() ? first?.() : null;
          if (field) { event.preventDefault(); field.focus(); }
        }}
        onEscapeKeyDown={event => { given.current = event; if (busy) event.preventDefault(); }}
        onKeyDown={event => { if (event.key === "Escape" && given.current !== event.nativeEvent && event.target instanceof Node && box.current?.contains(event.target)) leave(); }}
        onCloseAutoFocus={event => {
          const from = opener.current;
          if (!(from instanceof HTMLElement) || from === document.body || !from.isConnected) return;
          event.preventDefault();
          from.focus();
        }}>
        <AlertDialogPrimitive.Title className="dash-modal-title">{title}</AlertDialogPrimitive.Title>
        {/* Kit 4: a window of many fields scrolls inside, between its title and its buttons, which stay put. */}
        <ModalScroll>
          {text
            ? <AlertDialogPrimitive.Description className="dash-modal-text">{text}</AlertDialogPrimitive.Description>
            : <AlertDialogPrimitive.Description className="sr-only">{hidden}</AlertDialogPrimitive.Description>}
          {body}
          {problem ? <ProblemLine problem={problem} className="dash-modal-problem" /> : null}
        </ModalScroll>
        {/* The buttons' look is the window's own (index.css), not the app's Button: its sizes are other ones. */}
        <div className="dash-modal-foot">
          <AlertDialogPrimitive.Cancel className="dash-modal-btn dash-focus" aria-disabled={busy || undefined}>{cancel}</AlertDialogPrimitive.Cancel>
          {/* The press is ours alone: the caller closes the window, when the call has ended. */}
          <AlertDialogPrimitive.Action className={cn("dash-modal-btn dash-focus", tone === "danger" ? "is-danger" : tone === "green" ? "is-green" : "is-action", wideAction && "is-wide")} disabled={off && !busy} aria-disabled={busy || undefined} aria-busy={busy || undefined}
            onClick={event => { event.preventDefault(); if (!busy && !off) onConfirm(); }}>
            <Words busy={busy}>{action}</Words>
          </AlertDialogPrimitive.Action>
        </div>
        {/* A plain button: a second Cancel of the dialog's would take the keyboard's first place from the real one. */}
        <button type="button" className="dash-modal-close dash-focus" aria-label={close} aria-disabled={busy || undefined} onClick={leave}>
          {/* Discord's cross: thin, 15px across with its round ends. */}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.25 1.25l13.5 13.5m0-13.5l-13.5 13.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
      </AlertDialogPrimitive.Content>
    </AlertDialogPortal>
  </AlertDialog>;
}

/**
 * Kit 4: a window whose fields come and go (`showIf`) keeps its top where it opened and grows or shrinks at its foot,
 * so its title never moves under the pointer (a centred window would move both ways). Held at the first change of its
 * height, before that change paints; past the screen's foot its middle scrolls (`ModalScroll`). Written on the window
 * directly, so nothing is drawn again.
 */
function useHeldTop(): (element: HTMLElement | null) => void {
  const watching = useRef<{ element: HTMLElement; observer: ResizeObserver } | null>(null);
  useEffect(() => () => watching.current?.observer.disconnect(), []);
  // The window is drawn in a portal a moment after this component: it is watched from when it is there.
  return useCallback((element: HTMLElement | null) => {
    if (watching.current?.element === element) return;
    watching.current?.observer.disconnect();
    watching.current = null;
    if (!element || typeof ResizeObserver === "undefined") return;
    let height: number | null = null, top = 0, held = false;
    const observer = new ResizeObserver(() => {
      const now = element.offsetHeight;
      if (!held && height !== null && now !== height && top > 16) {
        held = true;
        element.style.marginTop = `${top}px`;
        element.style.marginBottom = "auto";
        element.style.maxHeight = `calc(100% - ${top + 16}px)`;
      }
      height = now;
      top = element.offsetTop;
    });
    observer.observe(element);
    watching.current = { element, observer };
  }, []);
}

/**
 * The middle of a confirm window (kit 4: Button windows hold 8 fields and 12 parts): what scrolls when the window is
 * taller than the screen allows, while its title and its buttons stay where they are. A hairline the window's width
 * shows at its top once it has scrolled down, and at its foot while there is more under it, as Discord's windows do.
 * The marks are written on it directly (`data-top`, `data-more`), so a scroll draws nothing again.
 */
function ModalScroll({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  // Watched once for the window's life: its own size (the screen's), and its content's, whatever the fields do.
  useLayoutEffect(() => {
    const element = box.current, content = inner.current;
    if (!element) return;
    const mark = () => {
      const top = element.scrollTop > 0, more = element.scrollTop + element.clientHeight < element.scrollHeight - 1;
      if (top) element.dataset.top = ""; else delete element.dataset.top;
      if (more) element.dataset.more = ""; else delete element.dataset.more;
    };
    mark();
    element.addEventListener("scroll", mark, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(mark);
    observer?.observe(element);
    if (content) observer?.observe(content);
    return () => { element.removeEventListener("scroll", mark); observer?.disconnect(); };
  }, []);
  return <div ref={box} className="dash-modal-scroll"><div ref={inner} className="dash-modal-scroll-in">{children}</div></div>;
}

/**
 * A Form's confirm (`confirm="…"`): what the button does as the title, the bot's question as text under it, and our
 * buttons. A control with no words of its own gets the question as the title.
 */
function Confirm({ question, action, tone, busy, onConfirm, onCancel }: { question: string; action: string; tone: "default" | "danger"; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  const { t } = usePageHost();
  return <ConfirmWindow title={action || question} text={action ? question : undefined} hidden={t("Confirm")} action={action || t("Continue")} cancel={t("Go back")} close={t("Close window")}
    tone={tone} busy={busy} onConfirm={onConfirm} onCancel={onCancel} />;
}

/**
 * Where a control sits (render.tsx): by itself on the page, in a section's card, in a list row or table cell, in a row's
 * window or its footer, in an info box, or as a fact's value.
 */
export type Place = "page" | "card" | "row" | "window" | "foot" | "info" | "fact";

/** On every dashboard button. A small one gets a phone's 16px sides under 560px of page room. */
export const BTN = "dash-btn relative @max-[559.98px]/dash:px-4";

/**
 * The one grey button of a dashboard, over the app's `Button variant="grey"`: the look of the confirm window's
 * Cancel. Every grey button a page draws takes it (page, row, form); the app's own grey stays as it is elsewhere.
 */
export const GREY = "border border-secondary bg-dc-tile text-dc-strong hover:bg-secondary";
/** A filled button (blurple, red): a 1px edge of white at 8% inside it, as Discord's has, so it is as big as a grey one. */
export const FILLED = "border border-white/8";
/**
 * A red button that repeats (in a row of a List or a Table) or sits among others (a Window's footer): the grey button
 * with red words. Its window's action is the solid red one. Anywhere else a red button is solid red.
 */
const RED_WORDS = `${GREY} text-dc-red-soft`;

/**
 * A button's words. While its call runs they give way to Discord's three dots: the button keeps its fill, its width
 * and its name, so nothing beside it moves. The button is marked busy, not disabled, so it does not turn grey. The
 * button itself has to be `relative`. Kit 3: `done`, for a moment the button turns green with DONE_FILL and a check
 * comes before its words. Round 5 (critic 2, item 2): the words stay, as Discord's "Copied!" keeps its word, so which
 * button finished never depends on remembering where the press was; the check is drawn, the name is the same.
 */
export function Words({ busy, done = false, children }: { busy: boolean; done?: boolean; children: string }) {
  return <>
    {done && !busy ? <Check aria-hidden="true" className="dash-btn-done" /> : null}
    <span className={busy ? "opacity-0" : undefined}>{children}</span>
    {busy ? <span className="absolute inset-0 grid place-items-center"><Dots /></span> : null}
  </>;
}
/** A button's fill while it shows its check (kit 3): Discord's green, white words, a filled button's edge, at any tone. */
export const DONE_FILL = "border border-white/8 bg-dc-green text-white hover:bg-dc-green";

const kidsOf = (node: PageNode | undefined): PageNode[] => (node?.c ?? []).filter(isPageNode);

/**
 * A button's size goes by where it sits, never by its colour: 36px on a page or in a card, 32px in a row and in a
 * window's body, 40px in a window's footer (index.css gives them a phone's sizes).
 *
 * With `confirm`, or with children (kit 2), it asks first in a window (ButtonWindow). With neither it calls at once,
 * and a no from the bot opens a small note from the button itself.
 *
 * The window keeps a copy of its row as it opened (what it reads, its args, its words), as a row's Window does: a
 * refetch under it can change the row this button is drawn for, and what the window says and sends must not change
 * with it (security round two, item 1).
 *
 * `disabled` (kit 3, a value: `disabled={row.full}`): the button in its place, faded, that can't be pressed, as Discord
 * draws one (a card's "Sign up" when the night is full keeps the card's foot the same as its neighbours').
 */
export function ActionButton({ node, at, method, label, args, confirm, tone, place = "page", disabled = false }: {
  node?: PageNode; at?: PageResolver; method: string; label: string; args: Record<string, unknown>; confirm?: string; tone: "default" | "danger"; place?: Place; disabled?: boolean;
}) {
  const host = usePageHost();
  const action = useAction(method);
  const [asking, setAsking] = useState<{ at: PageResolver; args: Record<string, unknown>; label: string; confirm: string; tone: "default" | "danger" } | null>(null);
  // What the last press said by the button: the bot's no. The next press takes it away.
  const [note, setNote] = useState<string | null>(null);
  const mark = useDoneMark();
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const asks = Boolean(confirm) || kidsOf(node).length > 0;
  // In a row's window, held back while a Form there has unsaved changes: "Update" would send what is saved (unsaved-guard.tsx).
  const held = useHeldPress();
  const click = () => {
    setNote(null);
    if (action.busy) return;
    held(() => {
      mark.clear();
      if (asks) { setAsking({ at: at ?? {}, args, label, confirm: confirm ?? "", tone }); return; }
      void action.run(args).then(result => pressEnded(result, here.current, host, setNote, mark.show));
    });
  };
  // A window that worked closes; its done words go in the toast, and the button it gives the focus back to shows the check.
  const closed = (result?: CallResult) => {
    setAsking(null);
    if (result?.outcome === "ok" && result.done) { doneToast(result.done, host); if (here.current) mark.show(); }
  };
  const red = tone === "danger", calm = place === "row" || place === "foot";
  const button = <Button type="button" size={place === "page" || place === "card" ? "default" : "sm"} variant={red && !calm ? "danger" : "grey"}
    className={cn(BTN, red ? (calm ? RED_WORDS : FILLED) : GREY, place === "foot" && "dash-foot-btn", place === "foot" && red && "is-danger", place === "window" && "dash-window-btn", "self-start justify-self-start", action.busy && "pointer-events-none", mark.on && !action.busy && DONE_FILL)}
    disabled={disabled} aria-disabled={action.busy || undefined} aria-busy={action.busy || undefined} onClick={disabled ? undefined : click}>
    <Words busy={action.busy} done={mark.on}>{label}</Words>
  </Button>;
  return <>
    <PressNote note={note} onClose={() => setNote(null)}>{button}</PressNote>
    {asking ? <ButtonWindow node={node} at={asking.at} label={asking.label} args={asking.args} confirm={asking.confirm} tone={asking.tone} action={action} onClose={closed} /> : null}
  </>;
}

/**
 * A note that opens from a button after a press, in the look of the app's tips: the bot's no for a button with no
 * window, in red words. It closes on the next press, a press anywhere else, or after 8 seconds. It never takes the
 * focus.
 */
function PressNote({ note, onClose, children }: { note: string | null; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    if (note === null) return;
    const timer = setTimeout(onClose, 8000);
    return () => clearTimeout(timer);
  }, [note, onClose]);
  return <PopoverPrimitive.Root open={note !== null} onOpenChange={open => { if (!open) onClose(); }}>
    <PopoverPrimitive.Anchor asChild>{children}</PopoverPrimitive.Anchor>
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content side="bottom" align="start" sideOffset={6} collisionPadding={8} className="dash-note-tip" role="alert"
        onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}>
        {note}
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  </PopoverPrimitive.Root>;
}

/**
 * A Field's kind. Kit 3 adds the pickers (`channel`, `role`, `member`), `date`, `datetime` and `duration`; kit 4
 * `color`, `emoji` and `time`. A kind this tab doesn't know is a text box, and the server still checks what is sent.
 */
export type FieldType = "text" | "number" | "boolean" | "select" | "channel" | "role" | "member" | "date" | "datetime" | "duration" | "color" | "emoji" | "time" | "picture";
/** Kit 5 adds `picture` (field-picture.tsx): a picture's id, uploaded or picked from the server's. */
const FIELD_TYPES: readonly FieldType[] = ["text", "number", "boolean", "select", "channel", "role", "member", "date", "datetime", "duration", "color", "emoji", "time", "picture"];
/**
 * What a field holds while it is filled in: text as typed, a switch, or (`multiple`) a list of ids, choices or words.
 * Kit 4: a colour is "#rrggbb" ("" for none), an emoji its text, a time "HH:MM" ("?" when what was typed isn't one).
 */
export type FieldValue = string | boolean | string[];
/** The kit 3 kinds that list a server's channels, roles or people. */
const PICKS: ReadonlySet<FieldType> = new Set(["channel", "role", "member"]);
/** The most a `multiple` field may hold, and what it holds with no `max` of its own. */
export const MOST_PICKS = 25;
/** Kit 4: the most words a `text multiple` may hold (500, so the list fits a 32 KiB save), and the most characters of one. */
export const MOST_WORDS = 500, WORD_CHARS = 100;

/**
 * Kit 4 (`showIf={{ key, equals }}`): the field shows only while the earlier field `key` holds one of `equals` (for a
 * `select multiple`, while one of them is picked). Settings' own `showIf`, with a list of values allowed.
 */
export interface ShowIf { key: string; equals: readonly unknown[] }

export interface FieldSpec {
  name: string; label: string; type: FieldType; initial: FieldValue;
  choices: Array<{ label: string; value: unknown }>; min?: number; max?: number; multiline: boolean; required: boolean;
  /** Kit 3: several picks (a select, channel, role or member field). Kit 4: words as chips (`text`). The value is a list, and `max` is how many. */
  multiple: boolean;
  /** Kit 3, a channel field: the kinds of channel it lists. */
  channelTypes?: string[];
  /** Kit 4: words under the label, as Settings draws a setting's description. */
  hint?: string;
  /** Kit 4: shown only while an earlier field holds one of these. */
  showIf?: ShowIf;
  /** Kit 4: the clock a date, datetime or time is on (an IANA name the browser knows), when the page names one. */
  zone?: string;
}

/** How many a `multiple` field may hold. */
export const pickLimit = (field: FieldSpec) => (field.multiple ? field.max ?? MOST_PICKS : 1);
/**
 * A field with a control of its own (field-pick.tsx, field-date.tsx, kit 4's field-chips.tsx, field-color.tsx and
 * field-emoji.tsx), the same in a page's Form, a FieldList's row and a Button's window.
 */
export const hasOwnControl = (field: FieldSpec) => field.multiple || PICKS.has(field.type) || ["date", "datetime", "duration", "color", "emoji", "time", "picture"].includes(field.type);

/** A zone the browser can show a clock in, or nothing (format.ts; kit 5's shown times read it too). */
export { knownZone };

/** A field's first value, from its `default` (kit 3: ids, lists, ISO times or epoch ms, ms for a duration). */
export function initialOf(type: FieldType, multiple: boolean, given: unknown, choices: FieldSpec["choices"], max: number | undefined, zone: string): FieldValue {
  if (type === "boolean") return given === true;
  if (multiple) {
    const listed = (Array.isArray(given) ? given : given === undefined || given === null || given === "" ? [] : [given]).filter(one => typeof one === "string" || typeof one === "number").map(String);
    // Kit 4: words as written, each 1 to 100 characters.
    const known = type === "select" ? listed.filter(one => choices.some(choice => String(choice.value) === one))
      : type === "text" ? listed.map(one => one.trim()).filter(one => one && [...one].length <= WORD_CHARS) : listed;
    return [...new Set(known)].slice(0, max ?? MOST_PICKS);
  }
  if (PICKS.has(type)) return typeof given === "string" ? given : Array.isArray(given) && typeof given[0] === "string" ? given[0] : "";
  if (type === "date") return dayFrom(given, zone);
  if (type === "datetime") return wallFrom(given, zone);
  if (type === "duration") {
    // Whole ms, or a length as Settings writes one ("10m"): shown in its largest whole unit ("3 days").
    const ms = typeof given === "number" ? given : typeof given === "string" ? parseDuration(given) : null;
    return ms !== null && Number.isFinite(ms) && ms >= 0 ? durationOf(ms) : durationValue("", "minute");
  }
  if (type === "color") return colourText(given);
  if (type === "time") return typeof given === "string" && parseClock(given.trim()) ? given.trim() : "";
  if (type === "emoji") return typeof given === "string" ? given.trim() : "";
  // Kit 5: a picture's id; anything else (an old link to a picture) is an empty field.
  if (type === "picture") return isPictureId(given) ? given : "";
  return given === undefined || given === null ? (type === "select" && choices[0] ? String(choices[0].value) : "") : String(given);
}

/** `showIf`'s literal, as the tree holds it: a field's name and 1 to 25 values. Anything else shows the field always. */
function showIfOf(raw: unknown): ShowIf | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { key, equals } = raw as { key?: unknown; equals?: unknown };
  if (typeof key !== "string" || !key) return undefined;
  const list = (Array.isArray(equals) ? equals : [equals]).filter(one => one !== undefined).slice(0, 25);
  return list.length ? { key, equals: list } : undefined;
}

/**
 * Whether a field shows for what the fields hold now (kit 4, spec 2): a field with no `showIf` always does. The field
 * it names must be one of `fields` (a sibling; one hidden by `when` hides it too). There are no chains (the compiler
 * refuses them), so the named field's own `showIf` is not followed. Compared as text, so a choice `1` matches 1.
 */
export function fieldShows(field: FieldSpec, fields: readonly FieldSpec[], values: Readonly<Record<string, FieldValue>>, zone = localZone()): boolean {
  return conditionShows(field.showIf, fields.filter(one => one !== field), values, zone);
}
/** Whether a `showIf` holds for what `fields` hold now: none always does; one naming no field of them never. */
function conditionShows(showIf: ShowIf | undefined, fields: readonly FieldSpec[], values: Readonly<Record<string, FieldValue>>, zone = localZone()): boolean {
  if (!showIf) return true;
  const controller = fields.find(one => one.name === showIf.key);
  // What the named field would send (a choice's own value, untrimmed words, nothing for an empty one), read by the
  // matcher the server reads it with (`pageVisibleArgs`), so the two never disagree on what shows.
  return controller ? showIfMatches(sentValue(controller, values[showIf.key] ?? controller.initial, zone).value, showIf.equals) : false;
}
/**
 * Kit 5: whether a Form's part that isn't a field (a Text, a live Tag, a live Message or Modal) shows for what the
 * form's fields hold now: its `showIf` names one of them, as a Field's does. Display only: the server drops nothing.
 */
export function partShows(node: PageNode, fields: readonly FieldSpec[], values: Readonly<Record<string, FieldValue>>, zone = localZone()): boolean {
  const showIf = node.p?.showIf;
  return showIf === undefined || ("lit" in showIf && conditionShows(showIfOf(showIf.lit), fields, values, zone));
}
/** The fields that show now, in their order. */
export const shownFields = (fields: readonly FieldSpec[], values: Readonly<Record<string, FieldValue>>, zone = localZone()) => fields.filter(field => fieldShows(field, fields, values, zone));

/**
 * A Form's or a Button's fields. A Field whose `when` is nothing is left out here (kit 2): it is not drawn, not
 * checked and not sent, not even its default. `zone`: the clock a date's default is read on (the person's own,
 * unless the Field names one: kit 4's `zone`). A FieldList's fields are its own (`listsOf`).
 */
export function fieldsOf(node: PageNode, at: PageResolver, zone = localZone()): FieldSpec[] {
  const fields: FieldSpec[] = [];
  for (const child of node.c ?? []) {
    if (!isPageNode(child) || child.t !== "Field") continue;
    const p = resolveProps(child, at);
    if (typeof p.name !== "string") continue;
    if ((child.p?.when !== undefined && !isSomething(p.when)) || (child.p?.unless !== undefined && isSomething(p.unless))) continue;
    const type = FIELD_TYPES.find(known => known === p.type) ?? "text";
    // Kit 3: `multiple` on a select or a picker only; kit 4 on text (chips); elsewhere it means nothing (as an older tab reads it).
    const multiple = p.multiple === true && (type === "select" || type === "text" || PICKS.has(type));
    const choices = Array.isArray(p.choices) ? p.choices.flatMap((choice: unknown) => choice && typeof choice === "object" && "value" in choice ? [{ label: plain((choice as { label?: unknown }).label ?? (choice as { value: unknown }).value), value: (choice as { value: unknown }).value }] : []) : [];
    // With `multiple`, `max` is how many may be picked: 1 to 25 (words: 1 to 500). Its old meaning stays for text and number.
    const most = type === "text" ? MOST_WORDS : MOST_PICKS;
    const max = typeof p.max === "number" && Number.isFinite(p.max) ? (multiple ? Math.min(most, Math.max(1, Math.floor(p.max))) : p.max) : undefined;
    const channelTypes = type === "channel" && Array.isArray(p.channelTypes) ? p.channelTypes.filter((kind: unknown): kind is string => typeof kind === "string") : undefined;
    // Kit 4: a date's, a datetime's or a time's own clock (a literal or a setting); one the browser doesn't know is the person's own.
    const own = type === "date" || type === "datetime" || type === "time" ? knownZone(p.zone) : undefined;
    const initial = initialOf(type, multiple, p.default, choices, max, own ?? zone);
    const hint = typeof p.hint === "string" || typeof p.hint === "number" ? plain(p.hint).trim() : "";
    const showIf = showIfOf(p.showIf);
    fields.push({ name: p.name, label: plain(p.label ?? p.name), type, initial, choices, min: typeof p.min === "number" ? p.min : undefined, max, multiline: p.multiline === true, required: p.required === true,
      multiple, ...(channelTypes ? { channelTypes } : {}), ...(hint ? { hint } : {}), ...(showIf ? { showIf } : {}), ...(own ? { zone: own } : {}) });
  }
  return fields;
}

/**
 * What a Form sends: its `args`, with the shown fields' values over them (kit 4: a field `showIf` hides is not
 * sent). An empty text or number is left out. Kit 3: a picker sends its id; `multiple` a list with no repeats (a
 * select's in its choices' order), empty or not; a date "YYYY-MM-DD"; a datetime the moment in UTC as ISO (picked on
 * the field's clock, else `zone`'s); a duration whole milliseconds. Kit 4: a colour its integer, a time "HH:MM", an
 * emoji its text, words (`text multiple`) a list. What isn't whole yet (a datetime with no time) is left out, and
 * `fieldProblem` says so first.
 */
export function formArgs(fields: readonly FieldSpec[], values: Readonly<Record<string, FieldValue>>, base: unknown, zone = localZone()): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(base && typeof base === "object" ? base as Record<string, unknown> : {}) };
  for (const field of shownFields(fields, values, zone)) {
    const sent = sentValue(field, values[field.name] ?? field.initial, zone);
    if (sent.has) out[field.name] = sent.value;
  }
  return out;
}

/**
 * What one field sends for what it holds (`formArgs`), and whether it sends anything: a switch true or false, a list
 * (no repeats; a select's in its choices' order), a number, a choice's own value, a day, a moment in UTC, whole ms, a
 * colour's integer, a time, an emoji, words as typed. An empty text or number, and what isn't whole yet, send nothing.
 */
export function sentValue(field: FieldSpec, raw: FieldValue | undefined, zone = localZone()): { has: boolean; value?: unknown } {
  const none = { has: false } as const;
  const some = (value: unknown) => ({ has: true, value });
  if (field.type === "boolean") return some(raw === true);
  if (field.multiple) {
    const picked = [...new Set(Array.isArray(raw) ? raw : [])];
    return some(field.type === "select" ? field.choices.filter(choice => picked.includes(String(choice.value))).map(choice => choice.value) : picked);
  }
  if (raw === "" || raw === undefined || typeof raw !== "string") return none;
  if (field.type === "number") return some(Number(raw));
  if (field.type === "select") return some(field.choices.find(choice => String(choice.value) === raw)?.value ?? raw);
  if (field.type === "date") return parseDay(raw) ? some(raw.trim()) : none;
  if (field.type === "datetime") {
    const { day, time } = splitWall(raw);
    const picked = parseDay(day), clock = parseClock(time);
    return picked && clock ? some(utcIso(picked, clock, field.zone ?? zone)) : none;
  }
  if (field.type === "duration") {
    const ms = durationMs(raw);
    return ms !== null ? some(ms) : none;
  }
  if (field.type === "color") {
    const hex = colourText(raw);
    return hex ? some(Number.parseInt(hex.slice(1), 16)) : none;
  }
  if (field.type === "time") return parseClock(raw) ? some(raw) : none;
  // Kit 5: a picture's id, once it is one (not while it uploads).
  if (field.type === "picture") return isPictureId(raw) ? some(raw) : none;
  return some(field.type === "emoji" ? raw.trim() : raw);
}

/**
 * Kit 4: a FieldList (spec 1), rows of a few fields inside a Form. `fields` are a new row's, at their defaults;
 * `initial` the rows it starts with (its `default`, each row's fields filled in from it). `min` 0 to 25, `max` 1 to 25.
 */
export interface ListSpec {
  name: string; label: string; add?: string; hint?: string; min: number; max: number;
  fields: FieldSpec[];
  initial: ListRow[];
}
/** A row while it is filled in: a key of its own (for its place on screen and its ids), and its fields' values. */
export interface ListRow { key: string; values: Record<string, FieldValue> }
/** The most rows a FieldList holds. */
export const MOST_ROWS = 25;

/** A Form's FieldLists, in their order (kit 4). A FieldList hidden by `when` is left out, as a Field is. */
export function listsOf(node: PageNode, at: PageResolver, zone = localZone()): ListSpec[] {
  const lists: ListSpec[] = [];
  for (const child of node.c ?? []) {
    if (!isPageNode(child) || child.t !== "FieldList") continue;
    const p = resolveProps(child, at);
    if (typeof p.name !== "string") continue;
    if ((child.p?.when !== undefined && !isSomething(p.when)) || (child.p?.unless !== undefined && isSomething(p.unless))) continue;
    const fields = fieldsOf(child, at, zone).slice(0, 5);
    if (!fields.length) continue;
    const whole = (value: unknown, least: number, most: number, none: number) => (typeof value === "number" && Number.isFinite(value) ? Math.min(most, Math.max(least, Math.floor(value))) : none);
    const max = whole(p.max, 1, MOST_ROWS, MOST_ROWS);
    const min = Math.min(max, whole(p.min, 0, MOST_ROWS, 0));
    const rows = Array.isArray(p.default) ? p.default.filter((row: unknown): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row)).slice(0, max) : [];
    const add = typeof p.add === "string" && p.add.trim() ? p.add.trim() : undefined;
    const hint = typeof p.hint === "string" && p.hint.trim() ? p.hint.trim() : undefined;
    const initial: ListRow[] = rows.map((row, index) => ({ key: `d${index}`, values: rowValues(fields, row, zone) }));
    // A list that needs rows (`min`) starts with that many, empty, as Carl-bot shows one empty reply box (probe critic).
    while (initial.length < min) initial.push({ key: `m${initial.length}`, values: rowValues(fields, {}, zone) });
    lists.push({ name: p.name, label: plain(p.label ?? p.name), min, max, fields, ...(add ? { add } : {}), ...(hint ? { hint } : {}), initial });
  }
  return lists;
}
/** A row's values from its object in the list's `default`; a field it doesn't name starts at its own default. */
export function rowValues(fields: readonly FieldSpec[], row: Record<string, unknown> = {}, zone = localZone()): Record<string, FieldValue> {
  return Object.fromEntries(fields.map(field => [field.name, Object.hasOwn(row, field.name)
    ? initialOf(field.type, field.multiple, row[field.name], field.choices, field.max, field.zone ?? zone) : field.initial]));
}
/** What a FieldList sends: one object per row, in the order shown, each its shown fields' values. `[]` when empty. */
export const listArgs = (list: ListSpec, rows: readonly ListRow[], zone = localZone()) => rows.map(row => formArgs(list.fields, row.values, {}, zone));

/**
 * What a Button's window sends: its fields' values and its `args` in one object, and `args` wins where a name is in
 * both, so nothing typed can take the place of the row's id.
 */
export function windowArgs(fields: readonly FieldSpec[], values: Readonly<Record<string, FieldValue>>, args: Readonly<Record<string, unknown>>, zone = localZone()): Record<string, unknown> {
  return { ...formArgs(fields, values, {}, zone), ...args };
}

/**
 * What stops a field from being sent, in words for the person filling it in. Nothing: it can go. We say it under
 * the field ourselves, so the browser's own bubble never shows. `unreadable`: the browser could not read what was
 * typed into a number field as a number (it hands us an empty value then). A text field's `max` is its most
 * characters (kit 2).
 */
export function fieldProblem(field: FieldSpec, raw: FieldValue | undefined, t: (source: string, values?: Record<string, string | number>) => string, unreadable = false, locale = "en"): string | undefined {
  if (field.type === "boolean") return undefined;
  // Kit 3: a list must have one when it is a must, and no more than its most.
  if (field.multiple) {
    const picked = Array.isArray(raw) ? raw : [];
    if (!picked.length) return field.required ? t("This field is required.") : undefined;
    if (field.type === "text" && picked.some(word => [...word].length > WORD_CHARS)) return t("Use {count} characters or fewer for each.", { count: WORD_CHARS });
    return picked.length > pickLimit(field) ? field.type === "text" ? t("Up to {count}.", { count: pickLimit(field) }) : t("Pick {count} or fewer.", { count: pickLimit(field) }) : undefined;
  }
  const text = typeof raw === "string" ? raw.trim() : "";
  // Kit 5: a picture still on its way can't be sent yet.
  if (field.type === "picture") return raw === PICTURE_PENDING ? t("Wait for the picture to upload.") : !isPictureId(raw) && field.required ? t("This field is required.") : undefined;
  // Kit 4: a time that was typed but can't be read, as a datetime's.
  if (field.type === "time") {
    if (text === "?") return t("Enter a time like {time}.", { time: clockLabel({ h: 15, min: 0 }, locale) });
    if (!text) return field.required ? t("This field is required.") : undefined;
    return parseClock(text) ? undefined : t("Pick a time.");
  }
  if (field.type === "color" && text && !colourText(text)) return t("Pick a colour.");
  if (field.type === "datetime") {
    const { day, time } = splitWall(text);
    if (!day && !time) return field.required ? t("This field is required.") : undefined;
    if (!parseDay(day)) return t("Pick a date.");
    if (time === "?") return t("Enter a time like {time}.", { time: clockLabel({ h: 15, min: 0 }, locale) });
    return parseClock(time) ? undefined : t("Pick a time.");
  }
  // A length of time: an amount that is a number, held to the Field's min and max, said in words ("1 hour").
  if (field.type === "duration") {
    if (!readDuration(text).amount.trim()) return field.required ? t("This field is required.") : undefined;
    const ms = durationMs(text);
    if (ms === null) return t("Enter a number.");
    if (field.min !== undefined && ms < field.min) return t("Enter {min} or more.", { min: durationWords(field.min, locale) });
    if (field.max !== undefined && ms > field.max) return t("Enter {max} or less.", { max: durationWords(field.max, locale) });
    return undefined;
  }
  if (field.type === "number" && (unreadable || (text !== "" && !Number.isFinite(Number(text))))) return t("Enter a number.");
  if (text === "") return field.required ? t("This field is required.") : undefined;
  if (field.type === "date") return parseDay(text) ? undefined : t("Pick a date.");
  if (field.type !== "number") {
    if (field.type === "text" && field.max !== undefined && [...String(raw)].length > field.max) return t("Use {count} characters or fewer.", { count: field.max });
    return undefined;
  }
  const number = Number(text);
  if (field.min !== undefined && number < field.min) return t("Enter {min} or more.", { min: field.min });
  if (field.max !== undefined && number > field.max) return t("Enter {max} or less.", { max: field.max });
  return undefined;
}

/** Whether a line of pick-one cells fits its field (spec 2.4): measured, and never when it could not be measured. */
export const cellsFit = (scrollWidth: number, clientWidth: number): boolean => clientWidth > 0 && scrollWidth <= clientWidth;
/** A select of 2 to 5 choices in a window may be a line of cells; any other is the drop-down. */
export const mayBeCells = (field: FieldSpec): boolean => field.type === "select" && !field.multiple && field.choices.length >= 2 && field.choices.length <= 5;

/**
 * A field's own control (kit 3 and 4), the same in a page's Form, a FieldList's row and a Button's window: a picker,
 * several choices, a date, a date and a time, a length of time; kit 4's words as chips, a colour, an emoji, a time.
 * `labelId`: its label's, which a date's field is named by with its value. A chips field says its problem itself, with
 * its count (`problemId`).
 */
function FieldControl({ field, id, labelId, value, busy, problem, problemId, describedBy, set, onEnter, inWindow }: {
  field: FieldSpec; id: string; labelId: string; value: FieldValue; busy: boolean; problem?: string; problemId?: string; describedBy?: string; set: (next: FieldValue) => void; onEnter?: () => void; inWindow?: boolean;
}) {
  const invalid = Boolean(problem);
  const spec: PickSpec = { label: field.label, type: field.type as PickSpec["type"], multiple: field.multiple, required: field.required, limit: pickLimit(field), limited: field.multiple && field.max !== undefined, channelTypes: field.channelTypes, choices: field.choices };
  const list = Array.isArray(value) ? value : typeof value === "string" && value ? [value] : [];
  const text = typeof value === "string" ? value : "";
  if (field.type === "text" && field.multiple) return <ChipsField id={id} label={field.label} value={list} max={pickLimit(field)} chars={WORD_CHARS} busy={busy} invalid={invalid} describedBy={describedBy}
    problem={problem} problemId={problemId} onChange={set} onEnter={onEnter} />;
  if (field.type === "select") return <ChoicesField spec={spec} id={id} value={list} busy={busy} invalid={invalid} describedBy={describedBy} onChange={set} />;
  if (PICKS.has(field.type)) return <PickerField spec={spec} id={id} value={list} busy={busy} invalid={invalid} describedBy={describedBy} onChange={next => set(field.multiple ? next : next[0] ?? "")} />;
  if (field.type === "date") return <DateField id={id} labelId={labelId} value={text} busy={busy} invalid={invalid} describedBy={describedBy} required={field.required} zone={field.zone} onChange={set} />;
  if (field.type === "datetime") return <DateTimeField id={id} labelId={labelId} label={field.label} value={text} busy={busy} invalid={invalid} describedBy={describedBy} required={field.required} zone={field.zone} onChange={set} />;
  if (field.type === "time") return <TimeField id={id} label={field.label} value={text} busy={busy} invalid={invalid} describedBy={describedBy} zone={field.zone} onChange={set} />;
  if (field.type === "color") return <ColorField id={id} labelId={labelId} value={text} initial={typeof field.initial === "string" ? field.initial : ""} busy={busy} invalid={invalid} describedBy={describedBy} onChange={set} />;
  if (field.type === "emoji") return <EmojiField id={id} labelId={labelId} value={text} busy={busy} invalid={invalid} describedBy={describedBy} required={field.required} onChange={set} />;
  if (field.type === "picture") return <PictureField id={id} labelId={labelId} value={text} busy={busy} invalid={invalid} describedBy={describedBy} onChange={set} />;
  return <DurationField id={id} label={field.label} value={text} busy={busy} invalid={invalid} describedBy={describedBy} onChange={set} onEnter={onEnter} inWindow={inWindow} />;
}
/** A field whose control says its own problem under it (kit 4's chips, with their count). */
const saysOwnProblem = (field: FieldSpec) => field.type === "text" && field.multiple;

/**
 * Where the server's words about a field go (kit 3, 400 `field_invalid`): that field, when the form has it. Kit 4: a
 * FieldList's cell (`questions.2.label`, the third row as it was sent) or the list itself (`questions`), by the key it
 * has here (`problemKey`). null: the form has no such field, so the words go over its button.
 */
export function invalidKey(result: CallResult | null, fields: readonly FieldSpec[], lists: readonly ListSpec[] = [], sent: Readonly<Record<string, readonly ListRow[]>> = {}): string | null {
  if (result?.outcome !== "invalid" || !result.field) return null;
  const path = result.field;
  if (fields.some(field => field.name === path) || lists.some(list => list.name === path)) return path;
  const cell = /^(.+)\.(\d+)\.([^.]+)$/.exec(path);
  if (!cell) return null;
  const list = lists.find(one => one.name === cell[1]);
  const row = list ? sent[list.name]?.[Number(cell[2])] : undefined;
  return list && row && list.fields.some(field => field.name === cell[3]) ? problemKey(list.name, row.key, cell[3]!) : null;
}
/** A FieldList cell's key among a form's problems and its element's id: the list's name, the row's own key, the field's name. */
export const problemKey = (list: string, row: string, field: string) => `${list}.${row}.${field}`;

/**
 * A select of 2 to 5 choices in a Button's window: the choices side by side, as wide as their words and growing to
 * fill the line, the chosen one blurple. For the keyboard it is a radio group: one stop, the arrows move. If they do
 * not fit the line at the window's real width (measured before it paints, and again when the width changes), or it
 * cannot be measured, it is the drop-down. No grammar: a page cannot ask for one or the other.
 */
function Choices({ field, id, labelId, value, busy, set }: { field: FieldSpec; id: string; labelId: string; value: string; busy: boolean; set: (next: string) => void }) {
  const measure = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const line = measure.current;
    if (!line) { setFits(false); return; }
    const check = () => setFits(cellsFit(line.scrollWidth, line.clientWidth));
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(line);
    return () => observer.disconnect();
  }, [field.choices.length]);
  const choices = field.choices.map(choice => ({ value: String(choice.value), label: choice.label }));
  return <>
    {/* The line as it would be drawn, out of sight, to measure. */}
    <div ref={measure} className="dash-cells is-measure" aria-hidden="true">{choices.map(choice => <span key={choice.value} className="dash-cell">{choice.label}</span>)}</div>
    {fits
      ? <div role="radiogroup" aria-labelledby={labelId} className="dash-cells">
        {choices.map(choice => <label key={choice.value} className={cn("dash-cell", choice.value === value && "is-on")}>
          <input type="radio" id={choice.value === value ? id : undefined} name={id} value={choice.value} checked={choice.value === value} aria-disabled={busy || undefined}
            onChange={() => { if (!busy) set(choice.value); }} />
          <span>{choice.label}</span>
        </label>)}
      </div>
      : <DashSelect id={id} value={value} disabled={busy} onChange={set} choices={choices} size="window" />}
  </>;
}

/** Whether a text field's count shows: once it is within 20 of its most. */
const counts = (text: string, max: number) => [...text].length >= max - 20;
/** A text field's count, once it is within 20 of its most: "480/500". */
function Count({ text, max, locale }: { text: string; max: number; locale: string }) {
  const count = [...text].length;
  if (!counts(text, max)) return null;
  const number = new Intl.NumberFormat(locale);
  return <span className={cn("dash-field-count", count > max && "is-over")}>{number.format(count)}/{number.format(max)}</span>;
}

/**
 * The fields of a Button's window (spec 2.4 and 14.6): a label over each, the red star on a must, the line of what is
 * wrong 4px under it. A switch is Discord's switch row (its words left, the switch right, the whole row to press). A
 * select of a few is a line of cells when it fits. Enter in a one-line field presses the action. While the call runs
 * the fields keep their look and stop taking changes.
 */
function WindowFields({ fields, base, values, problems, busy, set, onEnter }: {
  fields: readonly FieldSpec[]; base: string; values: Readonly<Record<string, FieldValue>>; problems: Readonly<Record<string, string>>; busy: boolean;
  set: (name: string, next: FieldValue) => void; onEnter: () => void;
}) {
  const { locale } = usePageHost();
  // Kit 4: a field `showIf` hides is not drawn (nor checked, nor sent); the others keep their places.
  return <div className="dash-modal-form">
    {fields.map((field, index) => {
      if (!fieldShows(field, fields, values)) return null;
      const id = `${base}-${field.name}`, labelId = `${id}-label`;
      const value = values[field.name] ?? field.initial;
      const problem = problems[field.name], problemId = `${base}-problem-${index}`;
      // Kit 4: the field's own words under its label, which a screen reader hears with the field.
      const hintId = `${id}-hint`;
      const help = field.hint ? <p id={hintId} className="dash-field-help">{field.hint}</p> : null;
      const describedBy = [field.hint ? hintId : "", problem ? problemId : ""].filter(Boolean).join(" ") || undefined;
      const state = { readOnly: busy, "aria-required": field.required || undefined, "aria-invalid": problem ? true : undefined, "aria-describedby": describedBy } as const;
      if (field.type === "boolean") return <label key={field.name} className={cn("dash-field dash-switch-row", field.hint && "has-help")}>
        {field.hint ? <span className="dash-switch-text"><span className="dash-switch-words">{field.label}</span>{help}</span> : <span className="dash-switch-words">{field.label}</span>}
        <input id={id} type="checkbox" role="switch" className="dash-switch" checked={value === true} aria-disabled={busy || undefined} aria-describedby={field.hint ? hintId : undefined} onChange={event => { if (!busy) set(field.name, event.target.checked); }} />
      </label>;
      const text = String(value);
      // The line under a field is there only with something in it: a problem, or the count near the most.
      const counted = field.type === "text" && !field.multiple && field.max !== undefined && counts(text, field.max);
      if (hasOwnControl(field)) return <div key={field.name} className={cn("dash-field", field.required && "is-required", `is-${field.type}`, field.multiple && "is-many")}>
        <label className={cn("dash-label", help && "has-help")} id={labelId} htmlFor={id}>{field.label}</label>
        {help}
        <FieldControl field={field} id={id} labelId={labelId} value={value} busy={busy} problem={problem} problemId={problemId} describedBy={describedBy} set={next => set(field.name, next)} onEnter={onEnter} inWindow />
        {problem && !saysOwnProblem(field) ? <div className="dash-field-under"><p id={problemId} className="dash-error">{problem}</p></div> : null}
      </div>;
      return <div key={field.name} className={cn("dash-field", field.required && "is-required")}>
        <label className={cn("dash-label", help && "has-help")} id={labelId} htmlFor={id}>{field.label}</label>
        {help}
        {field.type === "select"
          ? mayBeCells(field)
            ? <Choices field={field} id={id} labelId={labelId} value={text} busy={busy} set={next => set(field.name, next)} />
            : <DashSelect id={id} value={text} required={field.required} disabled={busy} onChange={next => set(field.name, next)} size="window" describedBy={describedBy}
              choices={field.choices.map(choice => ({ value: String(choice.value), label: choice.label }))} />
          : field.type === "text" && field.multiline
            ? <textarea id={id} className="dash-input" value={text} maxLength={field.max} {...state} onChange={event => set(field.name, event.target.value)} />
            : <input id={id} className="dash-input" type={field.type === "number" ? "number" : "text"} step={field.type === "number" ? "any" : undefined}
              min={field.type === "number" ? field.min : undefined} max={field.type === "number" ? field.max : undefined} maxLength={field.type === "text" ? field.max : undefined}
              value={text} {...state} onChange={event => set(field.name, event.target.value)}
              onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); onEnter(); } }} />}
        {problem || counted ? <div className="dash-field-under">
          {problem ? <p id={problemId} className="dash-error">{problem}</p> : <span />}
          {counted ? <Count text={text} max={field.max!} locale={locale} /> : null}
        </div> : null}
      </div>;
    })}
  </div>;
}

/** Whether a part of a Button's window has its data: loading (a grey line of its height), failed (nothing), or in. */
function partState(node: PageNode, states: ReadonlyMap<number, DataState>): "loading" | "failed" | "ready" {
  const indexes = dataIndexes(node);
  if (indexes.some(index => states.get(index)?.status === "error")) return "failed";
  return indexes.some(index => states.get(index)?.status !== "ready") ? "loading" : "ready";
}

/**
 * The parts of a Button's window by kind (spec 2.4): its `<Text title>`, its other Texts in the order written, its
 * Persons. The order on screen is by kind, whatever order they were written in.
 */
export function windowParts(node: PageNode | undefined) {
  const kids = kidsOf(node);
  const titled = kids.find(kid => kid.t === "Text" && kid.p?.title !== undefined);
  return { titled, texts: kids.filter(kid => kid.t === "Text" && kid !== titled), people: kids.filter(kid => kid.t === "Person"), fields: kids.filter(kid => kid.t === "Field") };
}

/**
 * A Button's window (kit 2, spec 2.4), all but the dialog around it. Top to bottom: the title (its `<Text title>`,
 * else the button's label), the `confirm` sentence, the other Texts in the order written, any Person, the Fields,
 * then Cancel and the label. A child's data is asked for as the window opens; while a title's loads, or if it fails,
 * the title is the label, and the action button is on all the while. A press that did not work says so over the
 * buttons, and the fields keep what was typed.
 */
export function useButtonWindow({ node, at, args, label, busy, run, onDone }: {
  node?: PageNode; at: PageResolver; args: Record<string, unknown>; label: string; busy: boolean;
  run: (args: Record<string, unknown>) => Promise<CallResult | null>; onDone: (result: CallResult) => void;
}) {
  const host = usePageHost();
  const { t, locale } = host;
  const { titled, texts, people, fields: fieldNodes } = windowParts(node);
  const indexes = [...new Set([titled, ...texts, ...people, ...fieldNodes].flatMap(kid => (kid ? dataIndexes(kid) : [])))].sort((a, b) => a - b);
  const { states } = host.useData(indexes, useFetchRow());
  const data: unknown[] = [];
  for (const [index, state] of states) if (state.status === "ready") data[index] = state.value;
  const here: PageResolver = { ...at, data, config: host.config };
  // The fields as the window opened, once what their defaults read is in (or failed): their `when` reads the row or a
  // setting, which a window does not change, and what is typed is never written over by a later answer.
  const fieldsIn = fieldNodes.flatMap(dataIndexes).every(index => states.get(index)?.status === "ready" || states.get(index)?.status === "error");
  const [opened, setOpened] = useState<FieldSpec[] | null>(() => (fieldsIn && node ? fieldsOf(node, here) : null));
  const [values, setValues] = useState<Record<string, FieldValue>>(() => Object.fromEntries((opened ?? []).map(field => [field.name, field.initial])));
  if (opened === null && fieldsIn && node) {
    const first = fieldsOf(node, here);
    setOpened(first);
    setValues(Object.fromEntries(first.map(field => [field.name, field.initial])));
  }
  const fields = opened ?? [];
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<Problem | null>(null);
  const base = useId();
  const set = (name: string, next: FieldValue) => {
    setValues(old => ({ ...old, [name]: next }));
    setProblems(old => (old[name] ? Object.fromEntries(Object.entries(old).filter(([key]) => key !== name)) : old));
  };
  const send = () => {
    if (busy || (opened === null && fieldNodes.length)) return;
    const found: Record<string, string> = {};
    // Kit 4: only the fields that show are checked (and sent).
    const shown = shownFields(fields, values);
    for (const field of shown) {
      const input = document.getElementById(`${base}-${field.name}`);
      const wrong = fieldProblem(field, values[field.name] ?? field.initial, t, input instanceof HTMLInputElement && input.validity.badInput, locale);
      if (wrong) found[field.name] = wrong;
    }
    setProblems(found);
    const first = shown.find(field => found[field.name]);
    if (first) { focusable(document.getElementById(`${base}-${first.name}`))?.focus(); return; }
    setProblem(null);
    void run(windowArgs(fields, values, args)).then(result => {
      if (result?.outcome === "ok") onDone(result);
      else if (invalidKey(result, shown) !== null && result?.outcome === "invalid") {
        // The server's words about one field go under it, as ours do.
        setProblems({ [result.field!]: result.words });
        focusable(document.getElementById(`${base}-${result.field}`))?.focus();
      } else if (result) setProblem(problemOf(result, host));
    });
  };
  // The title: its words and values, each value in a box of its own direction, once its data is in. Else the label.
  const title = titled && partState(titled, states) === "ready" ? textParts(titled.c, here, undefined, locale) : label;
  const shows = (kid: PageNode) => (kid.p?.when === undefined || "args" in kid.p.when || isSomething(resolveValue(kid.p.when, here)))
    && (kid.p?.unless === undefined || "args" in kid.p.unless || !isSomething(resolveValue(kid.p.unless, here)));
  const body = <>
    {texts.filter(shows).map((kid, index) => {
      const state = partState(kid, states);
      if (state === "failed") return null;
      if (state === "loading") return <span key={index} className="dash-skel dash-modal-skel" style={{ width: 240, height: 20 }} />;
      const p = resolveProps(kid, here);
      const format = typeof p.format === "string" ? p.format as PageFormat : undefined;
      const tone = p.tone === "success" || p.tone === "warning" || p.tone === "danger" ? p.tone : undefined;
      // Each value in a box of its own direction, so it cannot reorder the page's words around it.
      const words = textParts(kid.c, here, format, locale, knownZone(p.zone));
      // Kit 3: `<Text spoiler>` keeps its words hidden until pressed here too.
      return <p key={index} className={cn("dash-modal-text", tone && `is-${tone}`)}>{isSpoiler(kid) ? <Spoiler>{words}</Spoiler> : words}</p>;
    })}
    {people.filter(shows).map((kid, index) => {
      const state = partState(kid, states);
      if (state === "failed") return null;
      if (state === "loading") return <span key={index} className="dash-skel dash-modal-person" style={{ width: 160, height: 32 }} />;
      const p = resolveProps(kid, here);
      return <div key={index} className="dash-modal-person"><PersonView name={p.name} avatar={p.avatar} detail={p.detail} time={kid.p?.time ? p.time ?? null : undefined} /></div>;
    })}
    {fields.length ? <WindowFields fields={fields} base={base} values={values} problems={problems} busy={busy} set={set} onEnter={send} />
      : opened === null && fieldNodes.length ? <span className="dash-skel dash-modal-form" style={{ width: "100%", height: 64 }} /> : null}
  </>;
  return { title, body, problem, send, first: () => (fields[0] ? focusable(document.getElementById(`${base}-${fields[0].name}`)) : null) };
}

/**
 * Kit 4: a Button's `submit` ("Save"), the words on its window's action button, where they would otherwise repeat
 * the label that opened it ("Edit"). Fixed words only; anything else is the label, as an older tab shows.
 */
export const submitOf = (node: PageNode | undefined): string | undefined => {
  const submit = node?.p?.submit;
  return submit && "lit" in submit && typeof submit.lit === "string" && submit.lit.trim() ? submit.lit.trim() : undefined;
};

/**
 * A window's `confirm` that is a button's bare words ("Save", "Add it": two words at most, no sentence end), as pages
 * from kits 2 and 3 often wrote it. In a Button's window (one with parts) those words name its action button, where
 * `submit` would, and aren't drawn as the sentence under the title. A childless Button's dialog keeps them as written.
 */
export function bareConfirm(confirm: string): boolean {
  const words = confirm.trim();
  return Boolean(words) && words.split(/\s+/).length <= 2 && !/[.?!？。！．…]$/u.test(words);
}

function ButtonWindow({ node, at, label, args, confirm, tone, action, onClose }: {
  node?: PageNode; at: PageResolver; label: string; args: Record<string, unknown>; confirm: string; tone: "default" | "danger";
  action: ReturnType<typeof useAction>; onClose: (result?: CallResult) => void;
}) {
  const { t } = usePageHost();
  const window = useButtonWindow({ node, at, args, label, busy: action.busy, run: action.run, onDone: onClose });
  const bare = kidsOf(node).length > 0 && bareConfirm(confirm);
  return <ConfirmWindow title={window.title} text={bare ? undefined : confirm || undefined} hidden={t("Confirm")} body={window.body} problem={window.problem} action={submitOf(node) ?? (bare ? confirm.trim() : label)} cancel={t("Go back")} close={t("Close window")}
    tone={tone} busy={action.busy} first={window.first} onConfirm={window.send} onCancel={() => onClose()} />;
}

/**
 * A number box's width in a Form (probe critic: "15" in a 660px box): compact, as Discord's are, 120px, or its `max`'s
 * digits and room when they need more. Never wider than its form (index.css keeps it in). A FieldList's cell has its
 * own width, and a row's one-field form says its label inside the box.
 */
export function numberWidth(field: Pick<FieldSpec, "min" | "max">): string {
  const digits = (value: number | undefined) => (value === undefined || !Number.isFinite(value) ? 0 : String(Math.trunc(Math.abs(value))).length + (value < 0 ? 1 : 0));
  const most = Math.max(digits(field.max), digits(field.min));
  return most > 8 ? `calc(${most + 1}ch + 26px)` : "120px";
}

/**
 * One field of a page's Form, or of a FieldList's row (kit 4): its label, its words under the label (`hint`), its
 * control, and what is wrong with it under that. A yes or no is a switch at the right of its words; in a row's cell it
 * is under its label, as every cell's control is. `quiet`: the label and words are there for a screen reader only (a
 * FieldList's rows after the first, side by side under the first row's labels).
 */
function FieldBox({ field, id, value, busy, problem, problemId, set, alone = false, cell = false, quiet = false, line = false }: {
  field: FieldSpec; id: string; value: FieldValue; busy: boolean; problem?: string; problemId: string; set: (next: FieldValue) => void;
  alone?: boolean; cell?: boolean; quiet?: boolean;
  /** A switch in a stacked row's cell: on its label's line, as a Form's own switch is. */
  line?: boolean;
}) {
  const labelId = `${id}-label`, hintId = `${id}-hint`;
  const help = field.hint ? <p id={hintId} className="dash-field-help">{field.hint}</p> : null;
  const describedBy = [field.hint ? hintId : "", problem ? problemId : ""].filter(Boolean).join(" ") || undefined;
  // While the call runs a field keeps its look and its place for the keyboard. It only stops taking changes.
  const state = { required: field.required, readOnly: busy, "aria-invalid": problem ? true : undefined, "aria-describedby": describedBy } as const;
  const look = cn("dash-field", field.required && "is-required", alone && "is-alone", quiet && "is-quiet", cell && "is-cell");
  if (field.type === "boolean") return cell && !line
    ? <div className={cn(look, "is-boolean")}>
      <label className="dash-label" id={labelId} htmlFor={id}>{field.label}</label>
      {help}
      <input id={id} type="checkbox" role="switch" className="dash-switch" checked={value === true} disabled={busy} aria-describedby={field.hint ? hintId : undefined} onChange={event => set(event.target.checked)} />
    </div>
    : <label className={cn("dash-field dash-field-switch", field.hint && "has-help", cell && "is-cell")}>
      {field.hint ? <span className="dash-switch-text"><span className="dash-label">{field.label}</span>{help}</span> : <span className="dash-label">{field.label}</span>}
      <input id={id} type="checkbox" role="switch" className="dash-switch" checked={value === true} disabled={busy} aria-describedby={field.hint ? hintId : undefined} onChange={event => set(event.target.checked)} />
    </label>;
  if (hasOwnControl(field)) return <div className={cn(look, `is-${field.type}`, field.multiple && "is-many")}>
    <label className={cn("dash-label", help && "has-help")} id={labelId} htmlFor={id}>{field.label}</label>
    {help}
    <FieldControl field={field} id={id} labelId={labelId} value={value} busy={busy} problem={problem} problemId={problemId} describedBy={describedBy} set={set} />
    {problem && !saysOwnProblem(field) ? <p id={problemId} className="dash-error">{problem}</p> : null}
  </div>;
  return <div className={look}>
    <label className={cn("dash-label", help && "has-help")} id={labelId} htmlFor={id}>{field.label}</label>
    {help}
    {field.type === "select"
      ? <DashSelect id={id} value={String(value)} required={field.required} disabled={busy} onChange={set} describedBy={describedBy}
        choices={field.choices.map(choice => ({ value: String(choice.value), label: choice.label }))} />
      : field.type === "text" && field.multiline
        ? <textarea id={id} className="dash-input" rows={3} value={String(value)} {...state} onChange={event => set(event.target.value)} />
        : <input id={id} className="dash-input" type={field.type === "number" ? "number" : "text"} step={field.type === "number" ? "any" : undefined} min={field.min} max={field.max}
          placeholder={alone ? field.label : undefined} value={String(value)} {...state} onChange={event => set(event.target.value)}
          style={field.type === "number" && !cell && !alone ? { width: numberWidth(field) } : undefined} />}
    {problem ? <p id={problemId} className="dash-error">{problem}</p> : null}
  </div>;
}

/**
 * Whether a Form edits what the bot has saved: a Field or FieldList in it starts from the bot's data, its settings or
 * the row (`default={bot.data("settings").min}`, `default={row.name}`), not from fixed words. Only such a form has
 * unsaved changes: a form that makes something new ("Make panel") or tries something ("Which one answers?") holds
 * nothing back and says nothing is unsaved (probe critic: "Not saved yet" on a test box).
 */
export function editsSaved(node: PageNode): boolean {
  return kidsOf(node).some(child => (child.t === "Field" || (child.t as string) === "FieldList") && child.p?.default !== undefined && !("lit" in child.p.default));
}
const sameValue = (one: FieldValue | undefined, other: FieldValue | undefined) => (Array.isArray(one) && Array.isArray(other)
  ? one.length === other.length && one.every((item, index) => item === other[index]) : one === other);
/**
 * Whether a form shows something other than what it started with: a shown field's value, or a list's rows (one added
 * or taken out, moved, or a cell changed). Typed and then put back as it was is no change.
 */
export function formChanged(fields: readonly FieldSpec[], values: Readonly<Record<string, FieldValue>>, lists: readonly ListSpec[], rows: Readonly<Record<string, readonly ListRow[]>>): boolean {
  if (shownFields(fields, values).some(field => Object.hasOwn(values, field.name) && !sameValue(values[field.name], field.initial))) return true;
  return lists.some(list => {
    const now = rows[list.name];
    if (!now) return false;
    if (now.length !== list.initial.length) return true;
    return now.some((row, index) => {
      const was = list.initial[index]!;
      return row.key !== was.key || list.fields.some(field => !sameValue(row.values[field.name] ?? field.initial, was.values[field.name] ?? field.initial));
    });
  });
}

/**
 * Kit 5: one of a Form's buttons. `key` is the button's own (its call id is kept by it): "form" for the Form's own
 * action, `submit-<n>` for its Submits in order. `keep`: what the form shows stays after the call works (a test send).
 */
export interface FormButton { key: string; method: string; label: string; confirm?: string; keep: boolean; primary: boolean }
/** The most Submits a Form draws (the compiler's bound): more, in a tree made by hand, are not drawn. */
export const MOST_SUBMITS = 2;

/**
 * Kit 5 (`<Submit>`, spec 1): a Form's second actions, in the order written. Each has its own method, which gets what
 * the Form's own action would get, its own words, and its own `confirm`. One with no method or no words isn't drawn.
 */
export function submitsOf(node: PageNode, at: PageResolver = {}): Array<Omit<FormButton, "primary">> {
  const out: Array<Omit<FormButton, "primary">> = [];
  for (const child of kidsOf(node)) {
    if ((child.t as string) !== "Submit") continue;
    const p = resolveProps(child, at);
    const method = typeof p.action === "string" ? p.action : "";
    const label = typeof p.label === "string" ? p.label.trim() : "";
    if (!method || !label) continue;
    const confirm = typeof p.confirm === "string" && p.confirm.trim() ? p.confirm : undefined;
    out.push({ key: `submit-${out.length}`, method, label, ...(confirm ? { confirm } : {}), keep: p.keep === true });
    if (out.length === MOST_SUBMITS) break;
  }
  return out;
}

/**
 * A Form's buttons in the order drawn (spec 1): its Submits as written, then its own last, as Discord puts the main
 * button last. A Form in a row's template is one line and draws its own button only.
 */
export function formButtons(node: PageNode, props: Record<string, unknown>, label: string, flat = false, at: PageResolver = {}): FormButton[] {
  const confirm = typeof props.confirm === "string" && props.confirm ? props.confirm : undefined;
  const own: FormButton = { key: "form", method: typeof props.action === "string" ? props.action : "", label, ...(confirm ? { confirm } : {}), keep: false, primary: true };
  return [...(flat ? [] : submitsOf(node, at).map(button => ({ ...button, primary: false }))), own];
}

/** Whether a Form shows what it showed after a call of this button ended: its defaults again after one that worked, unless it `keep`s. */
export const resetsAfter = (button: Pick<FormButton, "keep">, result: CallResult | null) => result?.outcome === "ok" && !button.keep;

/**
 * Kit 5 (spec 3): a row's window that holds one Form (window.tsx, `windowLayout`) draws that Form's buttons in its
 * footer, on the right. `form` is that Form; `slot` is the footer's place for its Submits (on the line of the window's
 * other buttons), `main` for its own button and the bot's no (round 5: on a phone with no room for one line, the main
 * button has a line of its own over the others).
 */
export const WindowFootContext = createContext<{ form?: PageNode; slot: HTMLElement | null; main?: HTMLElement | null }>({ slot: null });

/**
 * `place` is where the form sits: by itself on the page it is its own card, in a section's card it lies flush, and
 * in a list row or table cell it is bare, with its fields and its button on one line. The bot's no shows under its
 * button, and the values stay.
 *
 * Kit 4: a field `showIf` hides is not drawn, checked or sent; FieldLists (field-list.tsx) send a list of objects,
 * `[]` when empty; a live Message (form-preview.tsx) previews what the form would send, beside its fields when the
 * form is 720px wide or more, else under them, over its button. Neither is in a row's form (the compiler refuses
 * them there).
 *
 * A form that edits what is saved (`editsSaved`) and shows something else (`formChanged`) has unsaved changes, as a
 * Settings block does (unsaved-guard.tsx): the unsaved changes bar shows (Reset, Save changes, which sends this form),
 * the presses that would throw the changes away are held back, and in a row's window so are its other Buttons and
 * Switches and its close (window.tsx). Its live preview says "Not saved yet" then, and only then.
 *
 * Kit 5 (spec 1): its Submits are buttons before its own, in one row at its end, grey; its own stays blurple, last.
 * Each sends what its own button would send to its own method, after the same checks, asking first with its own
 * `confirm`. One call at a time for the whole Form: while any of its calls runs, every one of its buttons waits, and
 * only the one pressed shows the dots, then the check. Enter in a field and the bar's "Save changes" send its own
 * action only. Spec 3: in a row's window whose content ends in this Form, its buttons are the window's footer's (on
 * the right), and the bar there says the words and keeps Reset, without a second "Save changes".
 */
export function FormBlock({ node, at, props, place = "page", draw }: {
  node: PageNode; at: PageResolver; props: Record<string, unknown>; place?: Place;
  /** Kit 5: a part of the Form that isn't a field (a Text, a live Text or Tag), drawn as the page draws it (render.tsx). */
  draw?: (part: PageNode) => ReactNode;
}) {
  const host = usePageHost();
  const { t } = host;
  // Kit 5, round 3 (critic 1): with picture upload off, a picture field can't be filled, so it never holds the form
  // back: it is not a must then (the picture already set still shows, field-picture.tsx).
  const loose = (field: FieldSpec): FieldSpec => (field.type === "picture" && field.required && !host.pictures?.on ? { ...field, required: false } : field);
  const fields = fieldsOf(node, at).map(loose);
  const flat = place === "row";
  const lists = flat ? [] : listsOf(node, at).map(list => ({ ...list, fields: list.fields.map(loose) }));
  // Only what was changed here: a field nobody touched shows its default as it is now, so a default read from the
  // page's data follows the data (kit 3: "who hosts" shows who was saved). A list nobody touched, the same.
  const [values, setValues] = useState<Record<string, FieldValue>>({});
  const [rows, setRows] = useState<Record<string, ListRow[]>>({});
  const made = useRef(0);
  // How many saves worked: a live preview asks again at once after each, with what the form shows then.
  const [saves, setSaves] = useState(0);
  // The rows as they were sent, so the server's words about "questions.2.label" find the row they are about.
  const sentRows = useRef<Record<string, readonly ListRow[]>>({});
  /** What is wrong with each field, by its name (a FieldList's cell, by `problemKey`). Filled when the form is sent, cleared for a field as it changes. */
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [refused, setRefused] = useState<string | null>(null);
  const mark = useDoneMark();
  // The button whose check shows (kit 5: the one pressed), and the button whose confirm is open.
  const [marked, setMarked] = useState("form");
  const [asking, setAsking] = useState<string | null>(null);
  const { running, queue } = useCalls();
  const busy = running !== null;
  const base = useId();
  const form = useRef<HTMLFormElement>(null);
  useWidthMarks(form);
  const submitLabel = typeof props.submit === "string" && props.submit ? props.submit : t("Submit");
  const buttons = formButtons(node, props, submitLabel, flat, at);
  const own = buttons.at(-1)!;
  // Kit 5 (spec 3): this Form's buttons go in its window's footer.
  const foot = useContext(WindowFootContext);
  const footed = !flat && foot.form === node;
  const rowsOf = (list: ListSpec) => rows[list.name] ?? list.initial;
  const cellId = (list: ListSpec, row: ListRow, field: FieldSpec) => `${base}-${list.name}-${row.key}-${field.name}`;
  /** What the form sends now (Save's call, and its live preview): its args, the shown fields' values, each FieldList's rows. */
  const argsNow = () => ({ ...formArgs(fields, values, props.args), ...Object.fromEntries(lists.map(list => [list.name, listArgs(list, rowsOf(list))])) });
  /**
   * What a live preview asks with, from the first draw: what Save would send, over the preview's own args. Every field
   * and list the Form holds is named, `undefined` where Save sends nothing (an emptied field, one `showIf` or `when`
   * hides), so the compiled copy of its default never stands in for it (`fetchArgs` drops an undefined).
   */
  const previewArgs = () => ({ ...Object.fromEntries([...formPreviewArgs(node).names].map(name => [name, undefined])), ...argsNow() });
  // Kit 5: what its live Message and live Modal show, those whose `showIf` holds; and what its live Texts and Tags ask
  // with, once the changes have stopped for half a second.
  const previews = flat ? [] : livePreviewsOf(node).filter(part => partShows(part, fields, values));
  const liveArgs = useSettled(previewArgs(), PREVIEW_WAIT_MS, saves);
  // Unsaved changes (see above): told to the guard around it, and taken back as the form goes.
  const dirty = editsSaved(node) && formChanged(fields, values, lists, rows);
  const report = useUnsavedReport();
  useEffect(() => report(dirty), [report, dirty]);
  useEffect(() => () => report(false), [report]);
  const saveButton = useRef<HTMLButtonElement>(null);
  useWatchSave(saveButton, dirty && !footed, report);
  // What names this Form in its bar (while more than one shows): the title of the Section it is in (its `aria-label`, render.tsx), else its window's title.
  const [formName, setFormName] = useState<string>();
  useEffect(() => {
    if (!dirty) return;
    const own = form.current;
    const titled = own?.closest("section[aria-label]")?.getAttribute("aria-label") || own?.closest('[role="dialog"]')?.querySelector("h2")?.textContent;
    setFormName(titled?.trim() || undefined);
  }, [dirty]);
  const formId = `${base}-form`;
  /** The bar's Reset: the form as it opened (or was last saved), with nothing said under its fields. */
  const reset = () => { setValues({}); setRows({}); setProblems({}); setRefused(null); };
  const forget = (key: string) => setProblems(old => (Object.hasOwn(old, key) ? Object.fromEntries(Object.entries(old).filter(([name]) => name !== key)) : old));
  /** Sends the form with one of its buttons; false when a call of it was already running, so this press did nothing. */
  const run = async (button: FormButton): Promise<boolean> => {
    setRefused(null);
    mark.clear();
    sentRows.current = Object.fromEntries(lists.map(list => [list.name, rowsOf(list)]));
    const result = await queue.run(button.key, button.method, argsNow());
    if (result === null) return false;
    // The values stay if the call fails, so nothing typed is lost.
    const wrong = invalidKey(result, shownFields(fields, values), lists, sentRows.current);
    // A form that worked goes back to its defaults as they are now, the page's data fetched again before the call
    // answers: a default from the data (who hosts) shows what was just saved. Kit 3: done words in the toast, a check.
    // Kit 5: a button that `keep`s (a test) leaves what the form shows as it is; the check is on the button pressed.
    if (result.outcome === "ok") {
      if (resetsAfter(button, result)) { setValues({}); setRows({}); }
      setSaves(old => old + 1);
      if (result.done) { doneToast(result.done, host, buttonsOf(form.current)); setMarked(button.key); mark.show(); }
    } else if (wrong !== null && result.outcome === "invalid") {
      // The server's words about one field go under it, as ours do.
      setProblems({ [wrong]: result.words });
      focusable(document.getElementById(idOfKey(wrong)))?.focus();
    } else if (result.outcome === "refused" || result.outcome === "invalid") setRefused(result.words);
    else toastProblem(problemOf(result, host), buttonsOf(form.current));
    return true;
  };
  /** A problem's key as the id of what has it: a field, a FieldList's cell, or a list (its Add button). */
  const idOfKey = (key: string) => {
    for (const list of lists) for (const row of rowsOf(list)) for (const field of list.fields) if (problemKey(list.name, row.key, field.name) === key) return cellId(list, row, field);
    return `${base}-${key}`;
  };
  // In a row, one short field says what it is inside itself, as a field in a Discord list row does. Its label stays
  // for screen readers. Several fields in a row get small labels over them, and the button drops to their line.
  const lone = flat && fields.length === 1 ? fields[0] : undefined;
  // Kit 3: a picker or a date alone says what it is inside itself too ("Pick a role").
  const alone = lone !== undefined && !lone.hint && (lone.type === "number" || (lone.type === "text" && !lone.multiline && !lone.multiple) || (hasOwnControl(lone) && !["datetime", "duration", "color", "time", "picture"].includes(lone.type) && !(lone.type === "text" && lone.multiple)));
  const labelled = flat && !alone && fields.some(field => field.type !== "boolean");
  // We check the fields ourselves, before the confirm window, and say what is wrong under each one, in the order they
  // are drawn; the first with a problem takes the focus. Enter and the bar's "Save changes" send with its own button.
  const send = (button: FormButton = own) => {
    if (queue.running() !== null) return;
    const found: Record<string, string> = {};
    const order: string[] = [];
    const check = (field: FieldSpec, raw: FieldValue | undefined, key: string, id: string) => {
      const input = document.getElementById(id);
      const problem = fieldProblem(field, raw, t, input instanceof HTMLInputElement && input.validity.badInput, host.locale);
      if (problem) { found[key] = problem; order.push(key); }
    };
    const shown = shownFields(fields, values);
    for (const item of itemsOf(node, fields, lists)) {
      if (item.kind === "field") { if (shown.includes(item.field)) check(item.field, values[item.field.name] ?? item.field.initial, item.field.name, `${base}-${item.field.name}`); continue; }
      if (item.kind === "part") continue;
      const list = item.list, listed = rowsOf(list);
      for (const row of listed) for (const field of shownFields(list.fields, row.values)) check(field, row.values[field.name], problemKey(list.name, row.key, field.name), cellId(list, row, field));
      if (listed.length < list.min) { found[list.name] = t("Add at least {count}.", { count: list.min }); order.push(list.name); }
    }
    setProblems(found);
    if (order.length) focusable(document.getElementById(idOfKey(order[0]!)))?.focus();
    else if (button.confirm) setAsking(button.key);
    else void run(button);
  };

  const drawField = (field: FieldSpec, index: number) => {
    if (!fieldShows(field, fields, values)) return null;
    const problem = problems[field.name];
    return <FieldBox key={field.name} field={field} id={`${base}-${field.name}`} value={values[field.name] ?? field.initial} busy={busy} problem={problem} problemId={`${base}-problem-${index}`} alone={alone}
      set={next => { setValues(old => ({ ...old, [field.name]: next })); if (problem) forget(field.name); }} />;
  };
  const drawList = (list: ListSpec) => {
    const listed = rowsOf(list);
    const labelId = `${base}-${list.name}-label`, hintId = `${base}-${list.name}-hint`;
    const setList = (next: ListRow[]) => { setRows(old => ({ ...old, [list.name]: next })); forget(list.name); };
    const setCell = (row: ListRow, name: string, next: FieldValue) => {
      setRows(old => ({ ...old, [list.name]: (old[list.name] ?? list.initial).map(one => (one.key === row.key ? { ...one, values: { ...one.values, [name]: next } } : one)) }));
      forget(problemKey(list.name, row.key, name));
    };
    return <div key={list.name} role="group" aria-labelledby={labelId} aria-describedby={list.hint ? hintId : undefined} className={cn("dash-field dash-field-list", list.min > 0 && "is-required")}>
      <span id={labelId} className={cn("dash-label", list.hint && "has-help")}>{list.label}</span>
      {list.hint ? <p id={hintId} className="dash-field-help">{list.hint}</p> : null}
      <FieldListBlock list={list} rows={listed} base={base} busy={busy} problem={problems[list.name]} problemId={`${base}-${list.name}-problem`} labelId={labelId}
        describedBy={list.hint ? hintId : undefined} onRows={setList}
        newRow={() => ({ key: `n${made.current++}`, values: Object.fromEntries(list.fields.map(field => [field.name, field.initial])) })}
        cells={(row, _index, layout) => list.fields.map(field => {
          const shows = fieldShows(field, list.fields, row.values);
          // Kit 5, round 3: each cell's width by what the rows hold (field-list.tsx `cellSize`): words grow, a choice
          // keeps its width, and stacked a cell with no room left on a line goes to the next one, whole.
          // A switch stacked is as wide as its label and the switch (index.css).
          const size = layout.sizes?.[field.name];
          const place = size && (layout.across || field.type !== "boolean") ? cellFlex(size) : undefined;
          // A hidden field keeps its column side by side as an empty cell, so the rows' fields line up. Stacked, each
          // cell has its label, and a hidden one takes no room.
          if (!shows) return layout.across ? <div key={field.name} className="dash-field is-cell is-gap" aria-hidden="true" style={place} /> : null;
          const key = problemKey(list.name, row.key, field.name), id = cellId(list, row, field);
          // Stacked, a switch is on its label's line.
          return <div key={field.name} className={cn("dash-flist-cell", field.type === "boolean" && "is-boolean")} style={place}>
            <FieldBox field={field} id={id} value={row.values[field.name] ?? field.initial} busy={busy} problem={problems[key]} problemId={`${id}-problem`} cell quiet={layout.across}
              line={!layout.across} set={next => setCell(row, field.name, next)} />
          </div>;
        })} />
    </div>;
  };
  /**
   * Kit 5: a Text (fixed words or a setting) or a live Text or Tag among the fields, where it is written, while its
   * `showIf` holds. A live one re-reads its answer with what the form would send, and a screen reader hears the new one.
   */
  const drawPart = (part: PageNode, at: number) => {
    if (!draw || !partShows(part, fields, values)) return null;
    return isLiveLine(part)
      ? <div key={`part-${at}`} className="dash-form-live" role="status"><LiveArgsContext.Provider value={liveArgs}>{draw(part)}</LiveArgsContext.Provider></div>
      : <div key={`part-${at}`} className="dash-form-text">{draw(part)}</div>;
  };
  const items = itemsOf(node, fields, lists, flat).map(item => (item.kind === "field" ? drawField(item.field, fields.indexOf(item.field)) : item.kind === "list" ? drawList(item.list) : drawPart(item.part, item.at)));
  /**
   * Blurple is for the one main thing on a view. A form repeated down a list has the grey button, as a row's plain
   * button has. Kit 5: a Submit is grey too, before it. While any of the form's calls runs, all its buttons wait (no
   * press reaches them) and the pressed one shows the dots. In a window's footer they have the footer's size.
   */
  const drawButton = (button: FormButton) => {
    const calling = running === button.key, done = mark.on && marked === button.key && !busy;
    const look = cn(BTN, button.primary && !flat ? FILLED : GREY, footed ? "dash-foot-btn" : button.primary && !flat && "dash-form-send", footed && button.primary && "is-primary", busy && "pointer-events-none", done && DONE_FILL);
    const words = <Words busy={calling} done={done}>{button.label}</Words>;
    // The form's own button sends the form, from the window's footer too (`form`); a Submit is a button of its own.
    return button.primary
      ? <Button key={button.key} ref={footed ? undefined : saveButton} type="submit" form={footed ? formId : undefined} size={footed ? "sm" : "default"} variant={flat ? "grey" : "blurple"} className={look} aria-disabled={busy || undefined} aria-busy={calling || undefined}>{words}</Button>
      : <Button key={button.key} type="button" size={footed ? "sm" : "default"} variant="grey" className={look} aria-disabled={busy || undefined} aria-busy={calling || undefined} onClick={() => send(button)}>{words}</Button>;
  };
  // Kit 4's one button as it was, when there is no Submit; the row of them when there is.
  const acts = buttons.length > 1 ? <div className="dash-form-acts">{buttons.map(drawButton)}</div> : drawButton(own);
  // While the bar shows, the bot's no is said in it, where Save changes was pressed (the form's own button may be out of sight).
  const problemLine = refused !== null && !dirty ? <ProblemLine problem={{ words: refused }} className="dash-form-problem" /> : null;
  const asked = asking === null ? undefined : buttons.find(button => button.key === asking);
  const live = previews.length > 0;
  return <form ref={form} id={formId} noValidate aria-busy={busy || undefined} className={cn("dash-form", place === "page" && "dash-card", flat && "dash-form-flat", labelled && "has-labels", live && "has-preview", footed && "is-footed")} onSubmit={event => { event.preventDefault(); send(); }}>
    {live ? <>
      <div className="dash-form-fields">{items}</div>
      <LivePreview nodes={previews} args={previewArgs()} changed={dirty} flush={saves} />
      {footed ? null : <div className="dash-form-foot">{acts}{problemLine}</div>}
    </> : <>{items}{footed ? null : <>{acts}{problemLine}</>}</>}
    {/* Spec 3: in the window's footer, the bot's no over the buttons, then the buttons, the form's own last. */}
    {footed && foot.slot ? createPortal(<>{buttons.filter(button => !button.primary).map(drawButton)}</>, foot.slot) : null}
    {footed && (foot.main ?? foot.slot) ? createPortal(<>{problemLine}{drawButton(own)}</>, (foot.main ?? foot.slot)!) : null}
    {asked?.confirm ? <Confirm question={asked.confirm} action={asked.label} tone="default" busy={running === asked.key} onCancel={() => setAsking(null)}
      onConfirm={() => void run(asked).then(ran => { if (ran) setAsking(null); }, () => setAsking(null))} /> : null}
    {dirty ? <UnsavedBar form={formId} who={report.who} name={formName ?? t("This form")} saving={running === own.key} waiting={busy && running !== own.key} save={!footed} alert={refused ?? undefined} onReset={reset} /> : null}
  </form>;
}

/** A Form's fields and FieldLists in the order written (kit 4), each once; kit 5, its Texts and live Tags between them. */
type FormItem = { kind: "field"; field: FieldSpec } | { kind: "list"; list: ListSpec } | { kind: "part"; part: PageNode; at: number };
function itemsOf(node: PageNode, fields: readonly FieldSpec[], lists: readonly ListSpec[], flat = false): FormItem[] {
  const out: FormItem[] = [];
  const seen = new Set<string>();
  for (const [at, child] of kidsOf(node).entries()) {
    // A row's one-line form holds fields only (the compiler refuses anything else there).
    if (!flat && (child.t === "Text" || (child.t === "Tag" && isLiveLine(child)))) { out.push({ kind: "part", part: child, at }); continue; }
    const name = child.p?.name && "lit" in child.p.name && typeof child.p.name.lit === "string" ? child.p.name.lit : undefined;
    if (name === undefined || seen.has(`${child.t}:${name}`)) continue;
    seen.add(`${child.t}:${name}`);
    const field = child.t === "Field" ? fields.find(one => one.name === name) : undefined;
    const list = (child.t as string) === "FieldList" ? lists.find(one => one.name === name) : undefined;
    if (field) out.push({ kind: "field", field });
    else if (list) out.push({ kind: "list", list });
  }
  return out;
}
