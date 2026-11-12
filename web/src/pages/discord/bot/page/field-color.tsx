import { useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Check, Pipette } from "lucide-react";
import { Popover } from "radix-ui";
import { cn } from "@/lib/utils";
import { usePageHost } from "./host";

/**
 * A colour (kit 4, `<Field type="color">`), Discord's role colour picker: a large Default swatch and a large Custom
 * one, then Discord's twenty preset colours in two rows of ten (the light ones over their dark ones). The Custom
 * swatch opens a box to type a hex code in ("#5865f2"), and shows that colour once it is one. The chosen swatch
 * shows a tick in white or black, whichever reads on it. The method gets the colour as an integer, as an embed's
 * `color` takes it.
 *
 * For the keyboard it is a radio group: one stop, the arrows move along a row and up and down between the rows, and
 * the Custom swatch is a button of its own after it.
 */

/** Discord's role colours, as its role settings offer them: the bright row, then the dark row under it. */
export const COLOUR_PRESETS: readonly string[] = [
  "#1abc9c", "#2ecc71", "#3498db", "#9b59b6", "#e91e63", "#f1c40f", "#e67e22", "#e74c3c", "#95a5a6", "#607d8b",
  "#11806a", "#1f8b4c", "#206694", "#71368a", "#ad1457", "#c27c0e", "#a84300", "#992d22", "#979c9f", "#546e7a",
];
/** A colour as a field holds it: "#rrggbb" from an integer (an embed's `color`) or "#rgb"/"#rrggbb"; else "". */
export function colourText(given: unknown): string {
  if (typeof given === "number" && Number.isInteger(given) && given >= 0 && given <= 0xffffff) return `#${given.toString(16).padStart(6, "0")}`;
  if (typeof given !== "string") return "";
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(given.trim())?.[1];
  if (!hex) return "";
  return `#${(hex.length === 3 ? [...hex].map(digit => digit + digit).join("") : hex).toLowerCase()}`;
}

/** Discord's grey for a role with no colour: what Default looks like when the field has no default of its own. */
const NO_COLOUR = "#99aab5";

/** Whether a tick reads in white on a colour (its light is under about half), else in black. */
export function tickIsDark(hex: string): boolean {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(channel => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.4;
}

export function ColorField({ id, labelId, value, initial, busy, invalid, describedBy, onChange }: {
  id: string; labelId: string; value: string; initial: string; busy: boolean; invalid?: boolean; describedBy?: string; onChange: (next: string) => void;
}) {
  const { t } = usePageHost();
  const picked = colourText(value);
  const fallback = colourText(initial);
  // The radios in order: Default, then the presets. The one chosen (else Default) takes the group's stop.
  const options = ["default", ...COLOUR_PRESETS] as const;
  const custom = picked !== "" && picked !== fallback && !COLOUR_PRESETS.includes(picked);
  const chosen = custom ? -1 : picked === fallback ? 0 : COLOUR_PRESETS.indexOf(picked) + 1;
  const group = useRef<HTMLDivElement>(null);
  const choose = (at: number) => {
    if (busy) return;
    onChange(at === 0 ? fallback : COLOUR_PRESETS[at - 1]!);
    group.current?.querySelectorAll<HTMLElement>("[role=radio]")[at]?.focus();
  };
  const keys = (event: KeyboardEvent, at: number) => {
    // Default sits before the rows; from a row's start the left arrow goes to it, as it is drawn.
    const step: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: at === 0 ? 1 : 10, ArrowUp: at === 0 ? 0 : -10 };
    const rtl = group.current ? getComputedStyle(group.current).direction === "rtl" : false;
    const key = rtl && event.key === "ArrowLeft" ? "ArrowRight" : rtl && event.key === "ArrowRight" ? "ArrowLeft" : event.key;
    if (key === "Home" || key === "End") { event.preventDefault(); choose(key === "Home" ? 0 : options.length - 1); return; }
    if (!(key in step)) { if (key === " " || key === "Enter") { event.preventDefault(); choose(at); } return; }
    event.preventDefault();
    let next = at + step[key]!;
    if (at > 0 && (key === "ArrowUp" || key === "ArrowDown") && (next < 1 || next > COLOUR_PRESETS.length)) next = key === "ArrowUp" && at <= 10 ? 0 : at;
    choose(Math.max(0, Math.min(options.length - 1, next)));
  };
  const swatch = (colour: string): CSSProperties => ({ "--swatch": colour } as CSSProperties);
  const tick = (colour: string) => <Check aria-hidden="true" className={cn("dash-swatch-tick", tickIsDark(colour) && "is-dark")} />;
  return <div className="dash-colors">
    <div ref={group} id={id} role="radiogroup" aria-labelledby={labelId} aria-describedby={describedBy} aria-invalid={invalid || undefined} className="dash-colors-group">
      {/* Default: the field's own colour, or Discord's grey for none. */}
      <div role="radio" tabIndex={chosen <= 0 ? 0 : -1} aria-checked={chosen === 0}
        aria-label={fallback ? t("Default ({colour})", { colour: fallback }) : t("Default")} aria-disabled={busy || undefined}
        className="dash-swatch is-big dash-focus" style={swatch(fallback || NO_COLOUR)} onClick={() => choose(0)} onKeyDown={event => keys(event, 0)}>
        {chosen === 0 ? tick(fallback || NO_COLOUR) : null}
      </div>
      <CustomSwatch value={custom ? picked : ""} busy={busy} onChange={onChange} />
      <div className="dash-colors-grid">
        {COLOUR_PRESETS.map((colour, index) => <div key={colour} role="radio" tabIndex={chosen === index + 1 ? 0 : -1} aria-checked={chosen === index + 1} aria-label={colour} aria-disabled={busy || undefined}
          className="dash-swatch dash-focus" style={swatch(colour)} onClick={() => choose(index + 1)} onKeyDown={event => keys(event, index + 1)}>
          {chosen === index + 1 ? tick(colour) : null}
        </div>)}
      </div>
    </div>
  </div>;
}

/**
 * The Custom swatch: the colour typed, with a pipette at its corner, or an empty swatch before any. Pressed, it opens
 * a box for a hex code under it: a colour takes as soon as it is one; Enter or Escape closes it.
 */
function CustomSwatch({ value, busy, onChange }: { value: string; busy: boolean; onChange: (next: string) => void }) {
  const { t } = usePageHost();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState(value);
  const read = colourText(typed);
  const shown = value || "";
  return <Popover.Root open={open} onOpenChange={next => { if (!busy || !next) { setOpen(next); if (next) setTyped(value); } }}>
    <Popover.Trigger asChild>
      <button type="button" className={cn("dash-swatch is-big is-custom dash-focus", shown && "is-on")} style={shown ? { "--swatch": shown } as CSSProperties : undefined}
        aria-label={shown ? t("Custom colour ({colour})", { colour: shown }) : t("Custom colour")} aria-pressed={Boolean(shown)} aria-disabled={busy || undefined}>
        {shown ? <Check aria-hidden="true" className={cn("dash-swatch-tick", tickIsDark(shown) && "is-dark")} /> : null}
        <Pipette aria-hidden="true" className={cn("dash-swatch-pen", shown && tickIsDark(shown) && "is-dark")} />
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="dash-pick-menu is-field dash-hex" align="start" sideOffset={6} collisionPadding={8} aria-label={t("Custom colour")}>
        <label className="dash-hex-row">
          <span className="dash-hex-chip" style={{ "--swatch": read || "transparent" } as CSSProperties} aria-hidden="true" />
          <span className="sr-only">{t("Colour code")}</span>
          <input type="text" className={cn("dash-input dash-hex-input", typed.trim() && !read && "is-bad")} autoComplete="off" spellCheck={false} maxLength={7} placeholder="#5865f2" value={typed}
            aria-invalid={typed.trim() && !read ? true : undefined}
            onChange={event => {
              setTyped(event.target.value);
              const next = colourText(event.target.value);
              if (next && !busy) onChange(next);
            }}
            onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); setOpen(false); } }} />
        </label>
        <p className="dash-pick-note">{typed.trim() && !read ? t("Type a colour like #5865f2.") : t("A colour code, like #5865f2.")}</p>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
