import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { PageIcon, pageIconOf } from "./icons";

/**
 * `<Section title fold>` (docs/design/pages.md, Kit 3; spec 4): a part that opens and closes, as Discord's own
 * expandable rows in its settings do. Its head is one button: an icon when it has one, the title, a grey line under it
 * when it has a description, and a chevron at the right that turns when it opens. It is closed when the page opens, and
 * what is inside is drawn (so its data is fetched) only the first time it opens, as a hidden tab is. Closed again, it
 * keeps what it drew, so nothing loads twice and nothing typed in it is lost.
 *
 * `bare`: a List's row (a FAQ): no box of its own, the list's lines between the questions. Anywhere else it is a box.
 * It opens and closes with a short slide, none when the person asked for less motion (index.css).
 */
export function Fold({ title, description, icon, bare, body }: { title: string; description?: string; icon?: unknown; bare?: boolean; body: () => ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [drawn, setDrawn] = useState(false);
  // Open and still: what is inside may reach past its edge (a focus ring). While it slides, the edge cuts it.
  const [still, setStill] = useState(false);
  useEffect(() => {
    if (!open) { setStill(false); return; }
    const timer = setTimeout(() => setStill(true), 260);
    return () => clearTimeout(timer);
  }, [open]);
  return <div className={cn("dash-fold", bare ? "is-bare" : "is-boxed", pageIconOf(icon) && "has-icon", open && "is-open", still && "is-still")}>
    <h3 className="dash-fold-h">
      {/* Named by its title alone; the grey line is its description. */}
      <button type="button" className="dash-fold-head dash-focus-in" aria-expanded={open} aria-controls={`${id}-body`} aria-labelledby={`${id}-title`}
        aria-describedby={description ? `${id}-note` : undefined} onClick={() => { setDrawn(true); setOpen(was => !was); }}>
        {icon !== undefined ? <PageIcon name={icon} className="dash-fold-icon" /> : null}
        <span className="dash-fold-words">
          <span id={`${id}-title`} className="dash-fold-title">{title}</span>
          {description ? <span id={`${id}-note`} className="dash-fold-note">{description}</span> : null}
        </span>
        <ChevronDown aria-hidden="true" className="dash-fold-chev" />
      </button>
    </h3>
    {/* Closed, what is inside is out of reach: not seen, not read, not pressed. */}
    <div id={`${id}-body`} className="dash-fold-body" inert={!open}>
      <div className="dash-fold-in">{drawn ? body() : null}</div>
    </div>
  </div>;
}
