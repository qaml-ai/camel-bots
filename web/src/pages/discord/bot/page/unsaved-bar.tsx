import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Dots } from "@/components/discord/dots";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { GREY } from "./actions";
import { useSaveState, useUnsavedAsked } from "./unsaved-guard";

/**
 * The unsaved changes bar (the Game night board): it floats at the bottom of the page area only while something has
 * changed, with "Reset" to drop the changes and "Save changes" to save them all at once.
 *
 * In the dashboard frame it sits in the frame's own place for it, after the footer (UnsavedBarRoom). Anywhere else it
 * stays where it is drawn and sticks to the bottom of whatever scrolls.
 *
 * Its words are never cut. While the sentence and the buttons fit on one line they share it; when they do not (a
 * narrow page, a language with longer words) the buttons go under the sentence, packed right (index.css). Where it is
 * narrow (a phone) its words are short, "Unsaved changes." and "Save", so in English they share one line.
 *
 * When a press that would throw the changes away is held back (unsaved-guard.tsx), the bar asks for attention the way
 * Discord's does: its box turns red and shakes once, the red holds for a second and eases back (index.css), its long
 * sentence says what to do meanwhile, and a hidden line says it too, again on every such press (the sentence itself
 * stays the same for a screen reader, so it is said once). With reduced motion there is no shake, only the red.
 */
const Room = createContext<HTMLElement | null>(null);

/** The bar's button: a full 40px for a finger while the page is narrow (dash-btn), the small size from 560px of room. Its side padding is set here because the app's Button sets its own the same way. */
const DO = "dash-btn dash-save-do relative @max-[560px]/dash:px-4";

/** The shake: 6px left and right, three swings, in 400ms. The red stays a second longer. */
const SHAKE: Keyframe[] = [0, -6, 6, -6, 6, -6, 6, 0].map(x => ({ transform: `translateX(${x}px)` }));
const SHAKE_MS = 400;
const HOLD_MS = 1000;

/**
 * The frame's place for the bar: the last thing in the page area, under everything given here. Round 5 (critic 2, the
 * probe): `room`, a place drawn elsewhere, outside what scrolls (a window's, between its body and its footer; the
 * page's, under the page area), so the bar is docked there and never lies over a field or a Form's own Save.
 */
export function UnsavedBarRoom({ children, room: given }: { children: ReactNode; room?: HTMLElement | null }) {
  const [room, setRoom] = useState<HTMLElement | null>(null);
  if (given !== undefined) return <Room.Provider value={given}>{children}</Room.Provider>;
  return <Room.Provider value={room}>
    {children}
    <div ref={setRoom} className="dash-save-slot" />
  </Room.Provider>;
}

/**
 * Round 5: a docked bar takes its height from what scrolls above it. What has the focus there (the field being typed
 * in, near the bottom) is brought back into view above the bar, as the keyboard would bring it.
 */
function useKeepFocusInView(room: HTMLElement | null) {
  useEffect(() => {
    if (!room || typeof requestAnimationFrame === "undefined") return;
    const frame = requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (!(focused instanceof HTMLElement) || focused === document.body || room.contains(focused)) return;
      const bar = room.getBoundingClientRect();
      if (bar.height > 0 && focused.getBoundingClientRect().bottom > bar.top) focused.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [room]);
}

/** The bar's Save leaves out of sight only while its own Form's Save is on screen, never while it has the keyboard focus, and never while the bar is red (a press held back). */
export const hidesSave = (covered: boolean, focused: boolean, held = false) => covered && !focused && !held;

export function UnsavedBar({ form, who, name, saving = false, waiting = false, save = true, alert, again, onReset }: {
  /** The id of the form "Save changes" sends, so Enter in one of its fields saves too. */
  form?: string;
  /** The Form's `useUnsavedReport().who`: its bar hides its Save by this Form's own Save being on screen. */
  who?: object;
  /** What names the Form (its Section's or window's title), said in the bar while more than one bar shows. */
  name?: string;
  saving?: boolean;
  /** Kit 5: another of the form's calls runs (a Submit's): Reset and "Save changes" wait, without the dots. */
  waiting?: boolean;
  /**
   * Kit 5 (spec 3): false where the form's own button is right under the bar (a row's window's footer): the bar says
   * the words and keeps Reset, without a second "Save changes".
   */
  save?: boolean;
  /** Why the last save didn't go through, or what holds this one back. */
  alert?: ReactNode;
  /** One button in place of both: the changes can't be saved as they are (they were made on settings that have moved on). */
  again?: { label: string; run: () => void };
  onReset: () => void;
}) {
  const { t } = useI18n();
  const room = useContext(Room);
  useKeepFocusInView(room);
  // Presses held back before this bar was there are not its to show.
  const asked = useUnsavedAsked();
  // Kit 5: every changed Form's own Save is on screen, so the bar keeps its place and size but leaves out its Save.
  const [focused, setFocused] = useState(false);
  const sight = useSaveState(who);
  const [first] = useState(asked);
  const [calm, setCalm] = useState(asked);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (asked === calm) return;
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) box.current?.animate(SHAKE, { duration: SHAKE_MS, easing: "ease-in-out" });
    const timer = setTimeout(() => setCalm(asked), SHAKE_MS + HOLD_MS);
    return () => clearTimeout(timer);
  }, [asked, calm]);
  const held = asked !== calm;
  const hide = hidesSave(sight.covered, focused, held);
  const named = sight.many && name !== undefined;
  const long = named ? t("{form} has unsaved changes.", { form: name }) : t("You have unsaved changes.");
  const bar = <div className="dash-save">
    <div ref={box} className="dash-save-box" data-asked={held ? "" : undefined}>
      {alert ? <div className="dash-save-alert" role="alert">{alert}</div> : null}
      <div className="dash-save-bar">
        <p className="dash-save-text" role="status">
          <span className="dash-save-long">
            <span className={held ? "sr-only" : undefined}>{long}</span>
            {held ? <span aria-hidden="true">{t("Save or reset your changes first.")}</span> : null}
          </span>
          <span className="dash-save-short">{named ? t("{form} changed.", { form: name }) : t("Unsaved changes.")}</span>
        </p>
        <div className="dash-save-acts">
          {again
            ? <Button type="button" size="sm" variant="grey" className={cn(DO, GREY)} onClick={again.run}>{again.label}</Button>
            : <>
              <button type="button" className="dash-save-reset dash-focus" disabled={saving || waiting} onClick={onReset}>{t("Reset")}</button>
              {/* While it saves the button stays green at its own width and shows the dots; a second press does nothing. */}
              {save ? <Button type={form && !saving && !waiting ? "submit" : "button"} form={form} size="sm" variant="green" className={cn(DO, hide && "invisible")} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} aria-hidden={hide || undefined} tabIndex={hide ? -1 : undefined} aria-disabled={saving || waiting || undefined} aria-busy={saving || undefined}>
                <span className={saving ? "opacity-0" : undefined}>
                  <span className="dash-save-long">{t("Save changes")}</span>
                  <span className="dash-save-short">{t("Save")}</span>
                </span>
                {saving ? <span className="absolute inset-0 grid place-items-center"><Dots /></span> : null}
              </Button> : null}
            </>}
        </div>
      </div>
    </div>
    {/* Put in anew for each press held back, so a screen reader says it each time. */}
    {asked === first ? null : <p key={asked} className="sr-only" role="alert">{t("Save or reset your changes first.")}</p>}
  </div>;
  return room ? createPortal(bar, room) : bar;
}
