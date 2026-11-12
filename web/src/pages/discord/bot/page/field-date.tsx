import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Popover } from "radix-ui";
import { cn } from "@/lib/utils";
import { DashSelect } from "./dash-select";
import {
  addDays, addMonths, clock24, clockLabel, clockText, dayLabel, dayLong, dayText, DURATION_CHARS, DURATION_UNITS, durationAmount, durationValue, HALF_HOURS, joinWall, localZone, monthGrid, monthLabel, QUARTER_HOURS,
  nextHalfHour, parseClock, parseDay, parseTypedClock, readDuration, sameDay, splitWall, unitWord, weekdayNames, weekStart, zonedParts, zoneName, zoneShort,
  type Clock, type Day, type DurationUnit,
} from "./dates";
import { usePageHost } from "./host";
import { roomUnder } from "./pick";

/**
 * A page's `date` and `datetime` fields (kit 3), after Discord's Create Event window: the day in a field that opens a
 * calendar, and beside it the time, typed or picked from a list of half hours. The person picks on their own clock; a
 * small grey line under a `datetime` names their time zone. What the field holds: "YYYY-MM-DD" for a date, and for a
 * datetime "YYYY-MM-DDTHH:MM" on that clock (either side empty while unpicked, "?" for a time that can't be read),
 * which actions.tsx turns into UTC as it sends.
 *
 * The calendar is a grid for the keyboard: the arrows move a day or a week, Page Up and Page Down a month (with Shift a
 * year), Home and End the week's ends, Enter or Space picks, Escape closes. Each day is named in full for a screen
 * reader, today is marked as today and the picked day as picked.
 */

/** What the date's field and its calendar need. */
interface DayProps {
  id: string; labelId: string; value: string; busy: boolean; invalid?: boolean; describedBy?: string; required: boolean;
  onChange: (next: string) => void;
}

/**
 * `date`. Kit 4: with the Field's own `zone`, "today" is that zone's, and its short name shows under the field ("New
 * York time"), as on a time; the method still gets the day as "YYYY-MM-DD".
 */
export function DateField({ zone, ...props }: DayProps & { zone?: string }) {
  const { t, locale } = usePageHost();
  if (!zone) return <div className="dash-when is-day"><DayButton {...props} /></div>;
  const zoneId = `${props.id}-zone`;
  return <div className="dash-when-wrap">
    <div className="dash-when is-day"><DayButton {...props} zone={zone} describedBy={[props.describedBy, zoneId].filter(Boolean).join(" ")} /></div>
    <p id={zoneId} className="dash-when-zone">{zoneWords(zone, locale, t)}</p>
  </div>;
}

/** A pressed field shows no ring when its list closes and focus comes back to it (as the app's Select does). */
const pointer = {
  onPointerDown: (event: { currentTarget: HTMLElement }) => { event.currentTarget.dataset.pointer = ""; },
  onKeyDown: (event: { currentTarget: HTMLElement }) => { delete event.currentTarget.dataset.pointer; },
  onBlur: (event: { currentTarget: HTMLElement }) => { if (event.currentTarget.getAttribute("aria-expanded") !== "true") delete event.currentTarget.dataset.pointer; },
};

function DayButton({ id, labelId, value, busy, invalid, describedBy, required, onChange, zone }: DayProps & { zone?: string }) {
  const { t, locale } = usePageHost();
  const [open, setOpen] = useState(false);
  const day = parseDay(value);
  const valueId = `${id}-value`;
  const today = zonedParts(Date.now(), zone ?? localZone()).day;
  return <Popover.Root open={open} onOpenChange={next => { if (!next || !busy) setOpen(next); }}>
    <Popover.Trigger asChild>
      <button id={id} type="button" className="dash-input dash-pick dash-day dash-focus" aria-haspopup="dialog" aria-expanded={open} aria-labelledby={`${labelId} ${valueId}`}
        aria-invalid={invalid || undefined} aria-disabled={busy || undefined} aria-describedby={describedBy} {...pointer}>
        <span id={valueId} className="dash-pick-value">
          {day ? <span className="dash-pick-name">{dayLabel(day, locale)}</span> : <span className="dash-pick-none">{t("Pick a date")}</span>}
        </span>
        <CalendarDays className="dash-pick-arrow" aria-hidden="true" />
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="dash-cal" align="start" sideOffset={4} collisionPadding={8} aria-label={t("Choose a date")}
        // The picked day (else today) takes the focus as the calendar opens. Here, not in the calendar's own effect:
        // only now is the calendar the top layer, so a window under it lets the focus in rather than taking it back.
        onOpenAutoFocus={event => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).querySelector<HTMLElement>('.dash-cal-day[tabindex="0"]')?.focus({ preventScroll: true });
        }}>
        <Calendar picked={day} today={today} locale={locale} required={required}
          onPick={next => { onChange(next ? dayText(next) : ""); setOpen(false); }} onClose={() => setOpen(false)} />
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

/** A month of days to pick from, opened on the picked day's month, else today's. */
function Calendar({ picked, today, locale, required, onPick, onClose }: { picked: Day | null; today: Day; locale: string; required: boolean; onPick: (day: Day | null) => void; onClose: () => void }) {
  const { t } = usePageHost();
  const [focus, setFocus] = useState<Day>(picked ?? today);
  const grid = useRef<HTMLTableElement>(null);
  const headingId = useId();
  const first = useMemo(() => weekStart(locale), [locale]);
  const names = useMemo(() => weekdayNames(locale, first), [locale, first]);
  const longNames = useMemo(() => weekdayNames(locale, first, "long"), [locale, first]);
  const weeks = monthGrid(focus.y, focus.m, first);
  // The day with the keyboard's focus has it in the page too, after a move by the grid's own keys (the opening is the
  // popover's). Previous month, Next month and Today keep the focus where it is, so a second Enter goes on again.
  const moved = useRef(false);
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    grid.current?.querySelector<HTMLButtonElement>(`[data-day="${dayText(focus)}"]`)?.focus();
  }, [focus]);
  const keys = (event: KeyboardEvent<HTMLTableElement>) => {
    const step: Record<string, () => Day> = {
      ArrowLeft: () => addDays(focus, -1), ArrowRight: () => addDays(focus, 1), ArrowUp: () => addDays(focus, -7), ArrowDown: () => addDays(focus, 7),
      PageUp: () => addMonths(focus, event.shiftKey ? -12 : -1), PageDown: () => addMonths(focus, event.shiftKey ? 12 : 1),
      Home: () => addDays(focus, -((new Date(Date.UTC(focus.y, focus.m - 1, focus.d)).getUTCDay() - first + 7) % 7)),
      End: () => addDays(focus, 6 - ((new Date(Date.UTC(focus.y, focus.m - 1, focus.d)).getUTCDay() - first + 7) % 7)),
    };
    // In a language written right to left, left is later.
    const rtl = grid.current ? getComputedStyle(grid.current).direction === "rtl" : false;
    const key = rtl && event.key === "ArrowLeft" ? "ArrowRight" : rtl && event.key === "ArrowRight" ? "ArrowLeft" : event.key;
    const next = step[key];
    if (next) { event.preventDefault(); moved.current = true; setFocus(next()); }
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
  };
  const month = monthLabel(focus.y, focus.m, locale);
  return <div className="dash-cal-box">
    <div className="dash-cal-head">
      <button type="button" className="dash-cal-step dash-focus" aria-label={t("Previous month")} onClick={() => setFocus(addMonths(focus, -1))}><ChevronLeft aria-hidden="true" /></button>
      <h3 id={headingId} className="dash-cal-month" aria-live="polite">{month}</h3>
      <button type="button" className="dash-cal-step dash-focus" aria-label={t("Next month")} onClick={() => setFocus(addMonths(focus, 1))}><ChevronRight aria-hidden="true" /></button>
    </div>
    <table ref={grid} role="grid" className="dash-cal-grid" aria-labelledby={headingId} onKeyDown={keys}>
      <thead>
        <tr>{names.map((name, at) => <th key={at} scope="col" abbr={longNames[at]}><span aria-hidden="true">{name}</span><span className="sr-only">{longNames[at]}</span></th>)}</tr>
      </thead>
      <tbody>
        {weeks.map((week, row) => <tr key={row}>
          {week.map(day => {
            const isPicked = sameDay(day, picked), isToday = sameDay(day, today), here = sameDay(day, focus);
            return <td key={dayText(day)} aria-selected={isPicked}>
              <button type="button" data-day={dayText(day)} tabIndex={here ? 0 : -1} aria-current={isToday ? "date" : undefined}
                aria-label={isToday ? t("{day} (today)", { day: dayLong(day, locale) }) : dayLong(day, locale)}
                className={cn("dash-cal-day", day.m !== focus.m && "is-other", isToday && "is-today", isPicked && "is-on")}
                onClick={() => onPick(day)}>{day.d}</button>
            </td>;
          })}
        </tr>)}
      </tbody>
    </table>
    {/* A field that may be left empty can be emptied here, and any can go to today. */}
    <div className="dash-cal-foot">
      {!required && picked ? <button type="button" className="dash-cal-link dash-focus" onClick={() => onPick(null)}>{t("Clear date")}</button> : <span />}
      <button type="button" className="dash-cal-link dash-focus" onClick={() => setFocus(today)}>{t("Today")}</button>
    </div>
  </div>;
}

/**
 * `datetime`: the day and the time side by side, and the person's time zone under them. Picking a day with no time yet
 * starts the time at the next half hour, as Discord's events do.
 */
export function DateTimeField({ id, labelId, label, value, busy, invalid, describedBy, required, onChange, zone: own }: DayProps & { label: string; zone?: string }) {
  // Kit 4: the Field's own zone (`zone`), picked on its clock and named by it; else the person's own.
  const zone = own ?? localZone();
  const { t, locale } = usePageHost();
  const { day, time } = splitWall(value);
  const picked = parseDay(day), clock = parseClock(time);
  const zoneId = `${id}-zone`;
  const described = [describedBy, zoneId].filter(Boolean).join(" ");
  // What a problem is about: the day when there is none, else the time when there is none, else both.
  const dayBad = !!invalid && (!picked || !!clock), timeBad = !!invalid && !!picked;
  return <div className="dash-when-wrap">
    <div className="dash-when" role="group" aria-labelledby={labelId}>
      <DayButton id={id} labelId={labelId} value={day} busy={busy} invalid={dayBad} describedBy={described} required={required} zone={zone}
        onChange={next => onChange(next ? joinWall(next, time || clockText(nextHalfHour(Date.now(), zone))) : "")} />
      <TimeBox id={`${id}-time`} label={t("{field}, time", { field: label })} value={time} busy={busy} invalid={timeBad} describedBy={described} locale={locale}
        onChange={next => onChange(joinWall(day, next))} />
    </div>
    {/* One short name in every language: "UTC", or the zone's city. */}
    <p id={zoneId} className="dash-when-zone">{own ? zoneWords(zone, locale, t) : t("Times are in your time zone ({zone}).", { zone: zoneShort(zone) })}</p>
  </div>;
}

/**
 * `duration` (kit 3): a length of time as Discord's timeout and invite pickers say one, an amount and its unit in the
 * person's words ("3" "days", "3" "jours", "3" "日"), never "3d". The method gets whole milliseconds. Enter in the
 * amount presses the window's action. Settings' own duration rows are another thing and stay as they are.
 */
export function DurationField({ id, label, value, busy, invalid, describedBy, onChange, onEnter, inWindow }: {
  id: string; label: string; value: string; busy: boolean; invalid?: boolean; describedBy?: string; onChange: (next: string) => void; onEnter?: () => void; inWindow?: boolean;
}) {
  const { t, locale } = usePageHost();
  const { amount, unit } = readDuration(value);
  const n = durationAmount(amount);
  const units = unit === "second" ? ["second" as const, ...DURATION_UNITS] : DURATION_UNITS;
  return <div className="dash-when dash-dur">
    <input id={id} type="text" inputMode="decimal" className="dash-input dash-dur-amount" maxLength={DURATION_CHARS} autoComplete="off" spellCheck={false} value={amount} readOnly={busy}
      aria-invalid={invalid || undefined} aria-describedby={describedBy}
      onChange={event => onChange(durationValue(event.target.value, unit))}
      onKeyDown={event => { if (onEnter && event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); onEnter(); } }} />
    <label className="sr-only" htmlFor={`${id}-unit`}>{t("{field}, unit", { field: label })}</label>
    <div className="dash-dur-unit">
      <DashSelect id={`${id}-unit`} value={unit} disabled={busy} size={inWindow ? "window" : "page"} onChange={next => onChange(durationValue(amount, next as DurationUnit))}
        choices={units.map(one => ({ value: one, label: unitWord(one, n, locale) }))} />
    </div>
  </div>;
}

/**
 * `time` (kit 4): a time of day, "HH:MM" to the method, shown in the person's own way ("6:00 PM", "18:00"), typed or
 * picked from the day's quarter hours (kit 3's time box). With the Field's own `zone`, its short name shows under it
 * ("New York time"); the time is that zone's, so nothing is converted.
 */
export function TimeField({ id, label, value, busy, invalid, describedBy, zone, onChange }: {
  id: string; label: string; value: string; busy: boolean; invalid?: boolean; describedBy?: string; zone?: string; onChange: (next: string) => void;
}) {
  const { t, locale } = usePageHost();
  const zoneId = `${id}-zone`;
  const described = [describedBy, zone ? zoneId : ""].filter(Boolean).join(" ") || undefined;
  return <div className="dash-when-wrap">
    <div className="dash-when is-time"><TimeBox id={id} label={label} value={value} busy={busy} invalid={invalid} describedBy={described} locale={locale} steps={QUARTER_HOURS} labelled onChange={onChange} /></div>
    {zone ? <p id={zoneId} className="dash-when-zone">{zoneWords(zone, locale, t)}</p> : null}
  </div>;
}

/**
 * A field's own zone in words, under it: "New York time", "heure de New York". In Japanese and Hindi a Latin city in
 * the sentence reads badly, so there it is the zone's own name in the language (`longGeneric`: "アメリカ東部時間").
 */
export function zoneWords(zone: string, locale: string, t: (source: string, values?: Record<string, string | number>) => string): string {
  const language = locale.split("-")[0];
  if (language === "ja" || language === "hi") {
    const name = zoneName(zone, locale);
    if (name && name !== zone.replace(/_/g, " ")) return name;
  }
  return t("{zone} time", { zone: zoneShort(zone) });
}

/** The time a field shows for what it holds: the time in the person's words, nothing, or what they typed. */
const shownTime = (value: string, locale: string) => {
  const clock = parseClock(value);
  return clock ? clockLabel(clock, locale) : "";
};

/**
 * The time: a box to type in ("3:30 PM", "15h30", "15:30"), with a list of the day's half hours under it while it has
 * the focus. The arrows move along the list, Enter takes the lit one (or what was typed), Escape closes the list.
 * What can't be read as a time is kept as typed, and the field says so when it is sent.
 */
function TimeBox({ id, label, value, busy, invalid, describedBy, locale, steps = HALF_HOURS, labelled = false, onChange }: {
  id: string; label: string; value: string; busy: boolean; invalid?: boolean; describedBy?: string; locale: string;
  /** The times its list offers: the half hours (a datetime's), or the quarter hours (kit 4's time). */
  steps?: readonly Clock[];
  /** Its field's own label names it (kit 4's time), so it takes no `aria-label` of its own. */
  labelled?: boolean;
  onChange: (next: string) => void;
}) {
  const { t } = usePageHost();
  const [text, setText] = useState(() => shownTime(value, locale));
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // The arrows were used since the last key typed: Enter takes the lit line, else what was typed (6:45 stays 6:45).
  const arrowed = useRef(false);
  // The Escape the list's own layer took (it closes the list before this box hears the key): it is the list's, so a
  // window around the box doesn't close on it too.
  const escaped = useRef<Event | null>(null);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // What the field holds can change from outside (a day picked starts the time): the box follows it.
  const held = useRef(value);
  useEffect(() => {
    if (value === held.current) return;
    held.current = value;
    if (value !== "?") setText(shownTime(value, locale));
  }, [value, locale]);
  const set = (next: string) => { held.current = next; onChange(next); };
  const every = (24 * 60) / steps.length;
  const nearest = (clock: Clock | null) => (clock ? Math.min(steps.length - 1, Math.round((clock.h * 60 + clock.min) / every)) : Math.round((9 * 60) / every));
  // Its list opens under the box, as tall as the room below (pick.tsx's rule).
  const [place, setPlace] = useState<{ side: "bottom" | "top"; height: number } | null>(null);
  const openList = () => {
    if (busy) return;
    setPlace(roomUnder(input.current?.parentElement ?? null, 272));
    setOpen(true);
    setActive(nearest(parseClock(value) ?? parseTypedClock(text, locale)));
  };
  // The lit time is in view: on opening in the list's middle, once the list has its place and its height; after a move,
  // just in view.
  const shown = useRef(false);
  useEffect(() => {
    if (!open) { shown.current = false; return; }
    if (active < 0) return;
    const line = () => list.current?.querySelector<HTMLElement>(`#${CSS.escape(`${listId}-${active}`)}`);
    if (shown.current) { line()?.scrollIntoView({ block: "nearest" }); return; }
    const frame = requestAnimationFrame(() => requestAnimationFrame(() => {
      const box = list.current, at = line();
      if (box && at) box.scrollTop = at.offsetTop - (box.clientHeight - at.offsetHeight) / 2;
      shown.current = true;
    }));
    return () => cancelAnimationFrame(frame);
  }, [open, active, listId]);
  const take = (clock: Clock) => { setText(clockLabel(clock, locale)); set(clockText(clock)); setOpen(false); };
  const type = (typed: string) => {
    if (busy) return;
    arrowed.current = false;
    setText(typed);
    const clock = parseTypedClock(typed, locale);
    set(!typed.trim() ? "" : clock ? clockText(clock) : "?");
    if (clock) setActive(nearest(clock));
    if (!open) openList();
  };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) return openList();
      arrowed.current = true;
      setActive(at => Math.max(0, Math.min(steps.length - 1, (at < 0 ? nearest(null) : at) + (event.key === "ArrowDown" ? 1 : -1))));
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      if (!open) return;
      // Taking a time is not sending the form: the window's Enter is for a closed list.
      event.preventDefault();
      event.stopPropagation();
      const typed = parseTypedClock(text, locale);
      if (typed && !arrowed.current) take(typed);
      else if (active >= 0) take(steps[active]!);
    } else if (event.key === "Escape" && (open || escaped.current === event.nativeEvent)) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
    else if (event.key === "Tab") setOpen(false);
  };
  const leave = () => {
    setOpen(false);
    const clock = parseTypedClock(text, locale);
    if (clock) { setText(clockLabel(clock, locale)); set(clockText(clock)); }
  };
  const activeId = open && active >= 0 ? `${listId}-${active}` : undefined;
  return <Popover.Root open={open} onOpenChange={next => { if (!next) setOpen(false); }}>
    <Popover.Anchor asChild>
      <div className={cn("dash-input dash-time", invalid && "is-invalid", clock24(locale) && "is-24h")}>
        <input ref={input} id={id} type="text" role="combobox" inputMode="text" autoComplete="off" spellCheck={false} className="dash-time-input" aria-label={labelled ? undefined : label}
          aria-autocomplete="list" aria-expanded={open} aria-controls={open ? listId : undefined} aria-activedescendant={activeId} aria-invalid={invalid || undefined}
          aria-describedby={describedBy} readOnly={busy} placeholder={t("Time")} value={text}
          onChange={event => type(event.target.value)} onKeyDown={keys} onClick={openList} onBlur={leave} />
        <ChevronDown className="dash-pick-arrow" aria-hidden="true" onPointerDown={event => { event.preventDefault(); if (open) setOpen(false); else { input.current?.focus(); openList(); } }} />
      </div>
    </Popover.Anchor>
    <Popover.Portal>
      {/* As wide as its box (120px at least) and lined up with its right edge, so it never hangs past the window. */}
      <Popover.Content className="dash-pick-menu dash-time-menu is-field" align="end" sideOffset={6} collisionPadding={8}
        {...(place ? { side: place.side, avoidCollisions: false, style: { maxHeight: place.height } } : {})}
        onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={event => { escaped.current = event; }}
        // The box is outside the list: pressing it again must not close what it opens.
        onInteractOutside={event => { if (event.target instanceof Node && input.current?.parentElement?.contains(event.target)) event.preventDefault(); }}>
        <div ref={list} id={listId} role="listbox" className="dash-pick-list" aria-label={label}>
          {steps.map((clock, index) => {
            const on = value === clockText(clock);
            return <div key={index} id={`${listId}-${index}`} role="option" aria-selected={on} className="dash-pick-line" data-active={index === active || undefined}
              onPointerMove={() => setActive(index)} onPointerDown={event => event.preventDefault()} onClick={() => take(clock)}>
              <span className="dash-pick-value"><span className="dash-pick-name">{clockLabel(clock, locale)}</span></span>
              {on ? <Check className="dash-pick-tick" aria-hidden="true" /> : null}
            </div>;
          })}
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
