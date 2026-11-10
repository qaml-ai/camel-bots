import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { GREY, Words } from "./actions";

/**
 * The unsaved changes bar (the Game night board): it floats at the bottom of the page area only while something has
 * changed, with "Reset" to drop the changes and "Save changes" to save them all at once.
 *
 * In the dashboard frame it sits in the frame's own place for it, after the footer (UnsavedBarRoom). Anywhere else it
 * stays where it is drawn and sticks to the bottom of whatever scrolls.
 *
 * Its words are never cut. While the sentence and the buttons fit on one line they share it; when they do not (a
 * narrow page, a language with longer words) the buttons go under the sentence, packed right (index.css).
 */
const Room = createContext<HTMLElement | null>(null);

/** The bar's button: a full 40px for a finger while the page is narrow (dash-btn), the small size from 560px of room. Its side padding is set here because the app's Button sets its own the same way. */
const DO = "dash-btn dash-save-do relative @max-[560px]/dash:px-4";

/** The frame's place for the bar: the last thing in the page area, under everything given here. */
export function UnsavedBarRoom({ children }: { children: ReactNode }) {
  const [room, setRoom] = useState<HTMLElement | null>(null);
  return <Room.Provider value={room}>
    {children}
    <div ref={setRoom} className="dash-save-slot" />
  </Room.Provider>;
}

export function UnsavedBar({ form, saving = false, alert, again, onReset, onSave }: {
  /** The id of the form "Save changes" sends, so Enter in one of its fields saves too. Without one, `onSave` runs. */
  form?: string;
  saving?: boolean;
  /** Why the last save didn't go through, or what holds this one back. */
  alert?: ReactNode;
  /** One button in place of both: the changes can't be saved as they are (they were made on settings that have moved on). */
  again?: { label: string; run: () => void };
  onReset: () => void;
  onSave?: () => void;
}) {
  const { t } = useI18n();
  const room = useContext(Room);
  const bar = <div className="dash-save">
    <div className="dash-save-box">
      {alert ? <div className="dash-save-alert" role="alert">{alert}</div> : null}
      <div className="dash-save-bar">
        <p className="dash-save-text" role="status">
          <span className="dash-save-long">{t("You have unsaved changes.")}</span>
          <span className="dash-save-short">{t("Unsaved changes.")}</span>
        </p>
        <div className="dash-save-acts">
          {again
            ? <Button type="button" size="sm" variant="grey" className={cn(DO, GREY)} onClick={again.run}>{again.label}</Button>
            : <>
              <button type="button" className="dash-save-reset dash-focus" disabled={saving} onClick={onReset}>{t("Reset")}</button>
              {/* While it saves the button stays green at its own width and shows the dots; a second press does nothing. */}
              <Button type={form && !saving ? "submit" : "button"} form={form} size="sm" variant="green" className={DO} aria-disabled={saving || undefined} aria-busy={saving || undefined}
                onClick={form || saving ? undefined : onSave}>
                <Words busy={saving}>{t("Save changes")}</Words>
              </Button>
            </>}
        </div>
      </div>
    </div>
  </div>;
  return room ? createPortal(bar, room) : bar;
}
