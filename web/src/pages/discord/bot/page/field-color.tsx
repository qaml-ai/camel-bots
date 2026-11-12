import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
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
      <CustomSwatch value={custom ? picked : ""} current={picked || fallback || NO_COLOUR} busy={busy} onChange={onChange} />
      <div className="dash-colors-grid">
        {COLOUR_PRESETS.map((colour, index) => <div key={colour} role="radio" tabIndex={chosen === index + 1 ? 0 : -1} aria-checked={chosen === index + 1} aria-label={colour} aria-disabled={busy || undefined}
          className="dash-swatch dash-focus" style={swatch(colour)} onClick={() => choose(index + 1)} onKeyDown={event => keys(event, index + 1)}>
          {chosen === index + 1 ? tick(colour) : null}
        </div>)}
      </div>
    </div>
  </div>;
}

/** A colour as hue (0 to 360), saturation and brightness (0 to 1): what the custom picker's square and strip move. */
export interface Hsv { h: number; s: number; v: number }
export function hexToHsv(hex: string): Hsv {
  const n = Number.parseInt((colourText(hex) || "#5865f2").slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(channel => channel / 255) as [number, number, number];
  const most = Math.max(r, g, b), least = Math.min(r, g, b), spread = most - least;
  const h = spread === 0 ? 0 : most === r ? 60 * (((g - b) / spread + 6) % 6) : most === g ? 60 * ((b - r) / spread + 2) : 60 * ((r - g) / spread + 4);
  return { h, s: most === 0 ? 0 : spread / most, v: most };
}
export function hsvToHex({ h, s, v }: Hsv): string {
  const f = (k: number) => {
    const at = (k + h / 60) % 6;
    return Math.round(255 * (v - v * s * Math.max(0, Math.min(at, 4 - at, 1))));
  };
  return `#${[f(5), f(3), f(1)].map(channel => channel.toString(16).padStart(2, "0")).join("")}`;
}
/** A hex code as typed, read while typing: a whole 6-digit code only, so "#f0b" is no colour on the way to "#f0b232". */
export const typedWhole = (typed: string) => (/^#?[0-9a-f]{6}$/i.test(typed.trim()) ? colourText(typed) : "");

/**
 * The Custom swatch: the colour made, with a pipette at its corner, or an empty swatch before any. Pressed, it opens
 * Discord's custom colour box under it: a square of saturation (across) and brightness (up), a strip of hues under it,
 * and a hex code. The square and the strip are sliders for the keyboard too: the arrows move 1% (the strip 1°), with
 * Shift 10%, Home and End go to the ends. A hex code takes while typing once it has six digits, a three-digit one on
 * Enter or on leaving the box; one that can't be read turns the box red only then. Enter or Escape closes the box.
 */
function CustomSwatch({ value, current, busy, onChange }: { value: string; current: string; busy: boolean; onChange: (next: string) => void }) {
  const { t } = usePageHost();
  const [open, setOpen] = useState(false);
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(value || current));
  const [typed, setTyped] = useState(value);
  const [bad, setBad] = useState(false);
  const shown = value || "";
  const made = hsvToHex(hsv);
  const take = (next: Hsv) => {
    if (busy) return;
    setHsv(next);
    const hex = hsvToHex(next);
    setTyped(hex);
    setBad(false);
    onChange(hex);
  };
  /** A typed code read whole (Enter, or leaving the box): a 3- or 6-digit code takes; anything else turns the box red. */
  const settle = () => {
    if (!typed.trim()) { setBad(false); return true; }
    const hex = colourText(typed);
    if (!hex) { setBad(true); return false; }
    setBad(false);
    setTyped(hex);
    setHsv(hexToHsv(hex));
    if (!busy) onChange(hex);
    return true;
  };
  return <Popover.Root open={open} onOpenChange={next => {
    if (busy && next) return;
    setOpen(next);
    // The box shows the code of the colour it starts from, as Discord's does: the square, the chip and the code agree.
    if (next) { const from = value || current; setTyped(colourText(from)); setHsv(hexToHsv(from)); setBad(false); }
  }}>
    <Popover.Trigger asChild>
      <button type="button" className={cn("dash-swatch is-big is-custom dash-focus", shown && "is-on")} style={shown ? { "--swatch": shown } as CSSProperties : undefined}
        aria-label={shown ? t("Custom colour ({colour})", { colour: shown }) : t("Custom colour")} aria-pressed={Boolean(shown)} aria-disabled={busy || undefined}>
        {shown ? <Check aria-hidden="true" className={cn("dash-swatch-tick", tickIsDark(shown) && "is-dark")} /> : null}
        <Pipette aria-hidden="true" className={cn("dash-swatch-pen", shown && tickIsDark(shown) && "is-dark")} />
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="dash-pick-menu is-field dash-hex" align="start" sideOffset={6} collisionPadding={8} aria-label={t("Custom colour")}
        onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).querySelector<HTMLElement>(".dash-hue-square")?.focus(); }}>
        <HueSquare hsv={hsv} busy={busy} onChange={take} />
        <HueStrip hsv={hsv} busy={busy} onChange={take} />
        <label className="dash-hex-row">
          <span className="dash-hex-chip" style={{ "--swatch": typedWhole(typed) || (bad ? "transparent" : made) } as CSSProperties} aria-hidden="true" />
          <span className="sr-only">{t("Colour code")}</span>
          <input type="text" className={cn("dash-input dash-hex-input", bad && "is-bad")} autoComplete="off" spellCheck={false} maxLength={7} placeholder="#5865f2" value={typed}
            aria-invalid={bad || undefined}
            onChange={event => {
              setTyped(event.target.value);
              setBad(false);
              const whole = typedWhole(event.target.value);
              if (whole && !busy) { setHsv(hexToHsv(whole)); onChange(whole); }
            }}
            onBlur={settle}
            onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); if (settle()) setOpen(false); } }} />
        </label>
        <p className="dash-pick-note" role={bad ? "alert" : undefined}>{bad ? t("Type a colour like #5865f2.") : t("A colour code, like #5865f2.")}</p>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
/** A drag inside a box: the pointer's place in it, 0 to 1 across and down, from the press until it is let go. */
function dragIn(event: ReactPointerEvent<HTMLElement>, onAt: (x: number, y: number) => void) {
  const box = event.currentTarget;
  const at = (clientX: number, clientY: number) => {
    const rect = box.getBoundingClientRect();
    onAt(clamp01((clientX - rect.left) / rect.width), clamp01((clientY - rect.top) / rect.height));
  };
  event.preventDefault();
  box.focus({ preventScroll: true });
  try { box.setPointerCapture(event.pointerId); } catch { /* an old browser */ }
  at(event.clientX, event.clientY);
  const move = (next: PointerEvent) => at(next.clientX, next.clientY);
  const up = () => { box.removeEventListener("pointermove", move); box.removeEventListener("pointerup", up); box.removeEventListener("pointercancel", up); };
  box.addEventListener("pointermove", move);
  box.addEventListener("pointerup", up);
  box.addEventListener("pointercancel", up);
}
/** The arrows' step: 1%, or 10% with Shift. */
const step = (event: KeyboardEvent) => (event.shiftKey ? 0.1 : 0.01);

/** Saturation across, brightness up, in the hue the strip has: Discord's square, a slider for the keyboard. */
function HueSquare({ hsv, busy, onChange }: { hsv: Hsv; busy: boolean; onChange: (next: Hsv) => void }) {
  const { t } = usePageHost();
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const by = step(event);
    const moves: Record<string, Partial<Hsv>> = {
      ArrowRight: { s: clamp01(hsv.s + by) }, ArrowLeft: { s: clamp01(hsv.s - by) }, ArrowUp: { v: clamp01(hsv.v + by) }, ArrowDown: { v: clamp01(hsv.v - by) },
      Home: { s: 0 }, End: { s: 1 }, PageUp: { v: 1 }, PageDown: { v: 0 },
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    onChange({ ...hsv, ...move });
  };
  return <div role="slider" tabIndex={0} className="dash-hue-square dash-focus" aria-label={t("Saturation and brightness")} aria-disabled={busy || undefined}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(hsv.s * 100)}
    aria-valuetext={t("Saturation {saturation}%, brightness {brightness}%", { saturation: Math.round(hsv.s * 100), brightness: Math.round(hsv.v * 100) })}
    style={{ "--hue": `hsl(${Math.round(hsv.h)} 100% 50%)` } as CSSProperties}
    onPointerDown={event => { if (!busy && event.button === 0) dragIn(event, (x, y) => onChange({ ...hsv, s: x, v: 1 - y })); }} onKeyDown={keys}>
    <span className="dash-hue-thumb" style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: hsvToHex(hsv) }} />
  </div>;
}

/** The hues, left to right: a slider for the keyboard too. */
function HueStrip({ hsv, busy, onChange }: { hsv: Hsv; busy: boolean; onChange: (next: Hsv) => void }) {
  const { t } = usePageHost();
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const by = event.shiftKey ? 10 : 1;
    const to: Record<string, number> = { ArrowRight: hsv.h + by, ArrowUp: hsv.h + by, ArrowLeft: hsv.h - by, ArrowDown: hsv.h - by, Home: 0, End: 359 };
    if (!(event.key in to)) return;
    event.preventDefault();
    onChange({ ...hsv, h: Math.max(0, Math.min(359, to[event.key]!)) });
  };
  return <div role="slider" tabIndex={0} className="dash-hue-strip dash-focus" aria-label={t("Hue")} aria-disabled={busy || undefined}
    aria-valuemin={0} aria-valuemax={359} aria-valuenow={Math.round(hsv.h)}
    onPointerDown={event => { if (!busy && event.button === 0) dragIn(event, x => onChange({ ...hsv, h: Math.min(359, x * 360) })); }} onKeyDown={keys}>
    <span className="dash-hue-thumb is-strip" style={{ left: `${(hsv.h / 360) * 100}%`, background: `hsl(${Math.round(hsv.h)} 100% 50%)` }} />
  </div>;
}
