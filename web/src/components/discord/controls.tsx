import { Children, isValidElement, useCallback, useEffect, useId, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { ChevronDown, Search, X } from "lucide-react";
import { Popover, Select as SelectPrimitive } from "radix-ui";
import { ChoiceSheet, LONG_LIST, Sheet, SheetGap, SheetList, SheetOption, SheetPickRoot, looseText, useSheetMode, useSheetPick } from "@/components/discord/sheet";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * Discord's own controls, one look for the whole app, so nothing falls back to the computer's (docs/discord-ui.md).
 * Their look is index.css's "Discord's controls" block (`dc-*`), in the `components` layer: a utility class passed in
 * `className` wins over it, and the dashboard's own rules win over both.
 *
 * - Select: Discord's drop-down. The chosen line ends on a filled blurple circle with a white tick. `multiple`: its
 *   select of several, each line ending on a check box.
 * - Combobox: the same field, typed into to narrow a long list (time zones, channels), one value or several.
 * - Checkbox: consent, or picking several; CheckboxGroup, a named list of them. An on/off setting is a Switch, as in
 *   Discord.
 * - Switch: the dashboard's switch (`.dash-switch`), anywhere.
 * - RadioGroup: one of a few, as Discord's settings lists them (`rows`), small (`compact`), or as its modals do (`boxed`).
 * - SearchField: Discord's search box; its magnifier turns into a cross that clears it.
 * - ConfirmDialog and useConfirm (confirm.tsx): instead of the browser's confirm().
 *
 * On a phone (a finger on a narrow screen) Select's and Combobox's lists open as Discord's app opens them, a sheet from
 * the bottom of the screen titled by the field's name (sheet.tsx); a Combobox's typing happens in the sheet's search box.
 *
 * Every focus ring is the keyboard's only (`:focus-visible`), 2px clear of what it rings, in Discord's focus blue
 * (`--dash-ring`). A choice's grey description is said once, after its name: the words on screen are hidden from a
 * screen reader, which hears them as the input's description.
 */

/**
 * A field's label, the app's one look for it (Discord's settings labels: 14px, medium, the strong text colour), 8px
 * over its control (`grid gap-2` round the two). Capitals in small grey words are for a group's heading only.
 */
export const fieldLabel = "text-sm font-medium text-dc-strong";

/** Ids for aria-describedby, the empty ones left out. */
const ids = (...list: Array<string | undefined | false>) => list.filter(Boolean).join(" ") || undefined;

/** How big a field is. `md` (the default): 40px, 16px words, and its list's lines 40px of the same 16px words. `lg`:
 * the same (a window, Discord's modals). `sm`: 32px, 14px words, 32px lines (40px on a touch screen), for dense rows. */
export type FieldSize = "sm" | "md" | "lg";

export interface SelectChoice {
  value: string;
  label: string;
  /** A grey line under the label, in the open list only. */
  description?: string;
  /** A small mark before the label, in the list and in the field (a status's dot, a role's colour). Hide it from a
   * screen reader (`aria-hidden`): the label names the choice. */
  icon?: ReactNode;
  disabled?: boolean;
}

/** Radix has no empty item value, and a choice may well be "" (a "none" or "defaults" line): every value goes in
 * behind a mark. */
const MARK = "=";

/** The chosen line's mark: a filled blurple circle with a white tick, at the line's right end, as Discord marks it. */
export function ChosenMark({ className }: { className?: string }) {
  return <svg viewBox="0 0 20 20" aria-hidden="true" className={cn("dc-tick", className)}>
    <circle cx="10" cy="10" r="10" />
    <path d="M5.8 10.4l2.8 2.8 5.6-6" />
  </svg>;
}

type SelectCommon = {
  id?: string;
  choices: readonly SelectChoice[];
  /** What the field says while nothing in `choices` is chosen. Without it, the value itself shows. */
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  invalid?: boolean;
  describedBy?: string;
  size?: FieldSize;
  /** The list's lines, when they are not the field's size (the dashboard's approved 32px lines under a 40px field). */
  listSize?: FieldSize;
  /** On the closed field. */
  className?: string;
  /** The field, to focus it (a form sends the focus to what is missing). */
  ref?: Ref<HTMLButtonElement>;
  "aria-label"?: string;
  "aria-labelledby"?: string;
};
/** One value (the default). */
type SelectOne = { multiple?: false; value: string; onChange: (next: string) => void };
/** Several values: the field lists the chosen ones, each line of the list ends on a check box. */
type SelectMany = {
  multiple: true;
  value: readonly string[];
  onChange: (next: string[]) => void;
  /** How many may be chosen; once that many are, the others can't be. */
  max?: number;
  /** The list closed: a message's select sends what is ticked then, as Discord's does. */
  onClose?: () => void;
};
export type SelectProps = SelectCommon & (SelectOne | SelectMany);

/**
 * Discord's drop-down: a field showing what is chosen, whose list opens under it, as wide as it, the chosen line
 * marked at its right end. Arrows, Enter, Escape and typing a choice's first letters work as in any select.
 *
 * Name it with a `<label htmlFor={id}>`, or `aria-label`. `required` is told to screen readers and never left to the
 * browser: a select always holds a value, and the browser's check would stop a form without saying why. `invalid`
 * draws its edge red; say what is wrong under it and point `describedBy` at that. `ref` is the field's.
 *
 * `multiple`: Discord's select of several (a bot's message or form). `value` is a list; the field shows the chosen
 * labels ("Gamer, Artist"), and each line of its list ends on a check box, ticked when chosen. A press ticks or unticks
 * a line and the list stays open; once `max` are ticked the others can't be. Arrows, Home and End move, Space or Enter
 * ticks, Escape, Tab or a press outside closes, and `onClose` hears it. Tab goes on to what is next, as from the field.
 */
export function Select(props: SelectProps) {
  if (props.multiple) return <SelectSeveral {...props} />;
  const { id, value, choices, onChange, placeholder, disabled, required, invalid, describedBy, size = "md", listSize, className, ref } = props;
  const aria = { "aria-label": props["aria-label"], "aria-labelledby": props["aria-labelledby"] };
  const chosen = choices.find(choice => choice.value === value);
  const empty = !chosen && !!placeholder;
  return <SelectRoot value={value} onChange={onChange} disabled={disabled}>
    <SelectField ref={ref} id={id} size={size} empty={empty} className={className} aria-required={required || undefined} aria-invalid={invalid || undefined}
      aria-describedby={describedBy} {...aria}>
      {chosen ? <ChoiceWords choice={chosen} /> : empty ? placeholder : value}
    </SelectField>
    <SelectList size={size}>
      {choices.map(choice => <SelectOption key={choice.value} value={choice.value} description={choice.description} icon={choice.icon} disabled={choice.disabled} size={listSize ?? size}>{choice.label}</SelectOption>)}
    </SelectList>
  </SelectRoot>;
}

/** A chosen choice's words in the field: its icon first, when it has one. */
function ChoiceWords({ choice }: { choice: SelectChoice }) {
  if (!choice.icon) return choice.label;
  return <><span className="dc-field-icon">{choice.icon}</span>{choice.label}</>;
}

/** Select's `multiple` (above): Radix's select holds one value, so this one is a popover with a list of its own (on a
 * phone, a sheet of check boxes with "Done" on top). */
function SelectSeveral({ id, value, choices, onChange, onClose, max, placeholder, disabled, required, invalid, describedBy, size = "md", listSize, className, ref, ...rest }: SelectCommon & SelectMany) {
  const { t } = useI18n();
  const aria = { "aria-label": rest["aria-label"], "aria-labelledby": rest["aria-labelledby"] };
  const sheet = useSheetMode();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLButtonElement>(null);
  const setField = useJoinedRef(field, ref);
  // Closed by Tab: the focus goes on from the field, so the list doesn't put it back there.
  const tabbed = useRef(false);
  const listId = useId();
  const chosen = choices.filter(choice => value.includes(choice.value));
  const full = max !== undefined && value.length >= max;
  const off = (choice: SelectChoice) => !!choice.disabled || (full && !value.includes(choice.value));
  const at = Math.min(active, choices.length - 1);
  const activeId = open && !sheet && at >= 0 ? `${listId}-${at}` : undefined;
  const lines = listSize ?? size;

  // The lit line stays in view: the list scrolls, never the page.
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const toggle = (choice: SelectChoice | undefined) => {
    if (!choice || off(choice)) return;
    onChange(value.includes(choice.value) ? value.filter(one => one !== choice.value) : [...value, choice.value]);
  };
  const change = (next: boolean) => {
    if (next === open) return;
    setOpen(next);
    if (next) setActive(Math.max(0, choices.findIndex(choice => value.includes(choice.value))));
    else onClose?.();
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = choices.length - 1;
    if (event.key === "ArrowDown") setActive(Math.min(at + 1, last));
    else if (event.key === "ArrowUp") setActive(Math.max(at - 1, 0));
    else if (event.key === "Home") setActive(0);
    else if (event.key === "End") setActive(last);
    else if (event.key === " " || event.key === "Enter") toggle(choices[at]);
    else if (event.key === "Tab") {
      // Tab moves on as it would from the closed field: the focus goes back to the field first, and the key, left to
      // the browser, takes it to the next thing (or, with Shift, the one before).
      tabbed.current = true;
      field.current?.focus();
      change(false);
      return;
    }
    else return;
    event.preventDefault();
  };

  const button = <button ref={setField} type="button" id={id} role="combobox" aria-haspopup={sheet ? "dialog" : "listbox"} aria-controls={open ? listId : undefined}
    aria-required={required || undefined} aria-invalid={invalid || undefined} aria-describedby={describedBy} {...aria} disabled={disabled}
    className={cn("dc-field dc-select", size === "sm" && "is-sm", className)}
    // On a phone it opens its sheet itself (the popover's trigger does it, and says so, otherwise).
    {...(sheet ? { "aria-expanded": open, "data-state": open ? "open" : "closed", onClick: () => change(true) } : {})}
    // As the one-value field: pressed with a mouse or a finger, it shows no ring as its list closes.
    onPointerDown={event => { event.currentTarget.dataset.pointer = ""; }}
    onKeyDown={event => { delete event.currentTarget.dataset.pointer; }}
    onBlur={event => { if (!open) delete event.currentTarget.dataset.pointer; }}>
    <span className={chosen.length ? undefined : "dc-select-empty"}>{chosen.length ? chosen.map(choice => choice.label).join(", ") : placeholder}</span>
    <ChevronDown className="dc-select-arrow" strokeWidth={2.5} aria-hidden="true" />
  </button>;

  if (sheet) return <>
    {button}
    {/* The limit under the title: the lines it greys have their reason in view. */}
    <ChoiceSheet id={listId} open={open} onOpenChange={change} field={field} multiple chosen={value} onPick={toggle}
      note={max !== undefined ? t("Up to {count}.", { count: max }) : undefined} choices={choices.map(choice => ({ ...choice, disabled: off(choice) }))} />
  </>;
  return <Popover.Root open={open} onOpenChange={change}>
    <Popover.Trigger asChild>{button}</Popover.Trigger>
    <Popover.Portal>
      <Popover.Content align="start" sideOffset={4} collisionPadding={8} className={cn("dc-list dc-combo-list", size === "sm" && "is-sm", FADE)}
        onOpenAutoFocus={event => { event.preventDefault(); list.current?.focus({ preventScroll: true }); }}
        onCloseAutoFocus={event => {
          if (!tabbed.current) return;
          tabbed.current = false;
          event.preventDefault();
        }}>
        <div className="dc-list-scroll">
          <div ref={list} id={listId} role="listbox" aria-multiselectable="true" aria-label={aria["aria-label"]}
            aria-labelledby={aria["aria-label"] ? undefined : aria["aria-labelledby"]} aria-activedescendant={activeId} tabIndex={0}
            className="dc-list-box" onKeyDown={keys}>
            {choices.map((choice, index) => {
              const on = value.includes(choice.value);
              return <div key={choice.value} id={`${listId}-${index}`} role="option" aria-selected={on} aria-disabled={off(choice) || undefined}
                data-disabled={off(choice) || undefined} data-active={index === at || undefined} className={cn("dc-option", `is-${lines}`)}
                onPointerMove={() => setActive(index)} onPointerDown={event => event.preventDefault()} onClick={() => toggle(choice)}>
                {choice.icon ? <span className="dc-option-icon">{choice.icon}</span> : null}
                <span className="dc-option-words">
                  <span>{choice.label}</span>
                  {choice.description ? <span className="dc-option-note">{choice.description}</span> : null}
                </span>
                {/* The check box's look, as a mark: the line is what's pressed and what a screen reader hears. */}
                <input type="checkbox" className="dc-checkbox" checked={on} readOnly tabIndex={-1} aria-hidden="true" />
              </div>;
            })}
          </div>
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

/**
 * The parts of Select, for a select with a field of its own (the dashboard's filters): `SelectRoot` holds the value,
 * then a field (`SelectField`, or Radix's `Select.Trigger` drawn your way), `SelectList` and a `SelectOption` for each
 * choice. Any value works, "" too.
 *
 * On a phone Radix's root stays, so a field works as ever (the filters' own too), but never opens: its opening opens the
 * sheet (sheet.tsx) instead, which SelectList then is, each SelectOption one of its lines.
 */
export function SelectRoot({ value, onChange, disabled, children }: { value: string; onChange: (next: string) => void; disabled?: boolean; children: ReactNode }) {
  const sheet = useSheetMode();
  const [open, setOpen] = useState(false);
  // On a phone the value comes from the sheet alone. Radix's root isn't heard: in a form it keeps a hidden select, which
  // has no options then (the lines are the sheet's) and would answer a pick with an empty value.
  return <SelectPrimitive.Root value={MARK + value} onValueChange={sheet ? undefined : next => onChange(next.slice(MARK.length))} disabled={disabled}
    open={!sheet && open} onOpenChange={setOpen}>
    {sheet ? <SheetPickRoot value={value} onChange={onChange} open={open} onOpenChange={setOpen}>{children}</SheetPickRoot> : children}
  </SelectPrimitive.Root>;
}

/** Select's closed field (the parts, above): it shows `children`, the chosen choice's words. On a phone it says it opens
 * a dialog, and shows open while its sheet is. */
export function SelectField({ size = "md", empty = false, className, children, onPointerDown, onKeyDown, onBlur, ref, ...props }:
  ComponentProps<typeof SelectPrimitive.Trigger> & { size?: FieldSize; empty?: boolean }) {
  const pick = useSheetPick();
  // The sheet gives the focus back to the field, and takes its title from the field's name.
  const sheetField = pick?.field;
  const setRef = useCallback((element: HTMLButtonElement | null) => {
    if (sheetField) sheetField.current = element;
    if (typeof ref === "function") ref(element);
    else if (ref) ref.current = element;
  }, [sheetField, ref]);
  return <SelectPrimitive.Trigger
    {...props}
    {...(pick ? { "aria-haspopup": "dialog" as const, "aria-expanded": pick.open, "data-state": pick.open ? "open" : "closed" } : {})}
    ref={setRef}
    className={cn("dc-field dc-select", size === "sm" && "is-sm", className)}
    // A closing list puts focus back on its field from code, which browsers ring like keyboard focus, even after a
    // click. data-pointer marks a field pressed with a mouse or finger until a key, or until focus leaves it with the
    // list closed, and hides its ring meanwhile.
    // Radix opens the list on a mouse's press unless the field is `disabled` itself: one off in a fieldset that is off
    // (a form while it saves) is only `:disabled`, so its press is stopped here, before Radix hears it.
    onPointerDown={event => {
      if (event.currentTarget.matches(":disabled")) return event.preventDefault();
      event.currentTarget.dataset.pointer = "";
      onPointerDown?.(event);
    }}
    onKeyDown={event => { delete event.currentTarget.dataset.pointer; onKeyDown?.(event); }}
    onBlur={event => {
      if (event.currentTarget.getAttribute("aria-expanded") !== "true") delete event.currentTarget.dataset.pointer;
      onBlur?.(event);
    }}>
    {/* Radix's value takes no class: index.css styles it as the field's first child. */}
    <SelectPrimitive.Value><span className={empty ? "dc-select-empty" : undefined}>{children}</span></SelectPrimitive.Value>
    <SelectPrimitive.Icon asChild><ChevronDown className="dc-select-arrow" strokeWidth={2.5} aria-hidden="true" /></SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>;
}

/** An open list fades in and out quickly; it doesn't grow. */
const FADE = "duration-100 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0";

/** The open list: 4px under its field and as wide as it (a narrow field's may grow to 240px); a long one scrolls
 * inside, 360px at most. On a phone, the sheet: its title is the field's name, or `title` when that isn't it (a filter
 * whose field says what is chosen); a search box over more than `LONG_LIST` lines. */
export function SelectList({ size = "md", className, title, children }: { size?: FieldSize; className?: string; title?: string; children: ReactNode }) {
  const pick = useSheetPick();
  if (pick) {
    const lines = Children.toArray(children).filter(child => isValidElement(child) && child.type === SelectOption).length;
    return <Sheet open={pick.open} onOpenChange={pick.setOpen} field={pick.field} title={title} searchable={lines > LONG_LIST}><SheetList>{children}</SheetList></Sheet>;
  }
  return <SelectPrimitive.Portal>
    <SelectPrimitive.Content position="popper" align="start" sideOffset={4} collisionPadding={8}
      className={cn("dc-list dc-select-list", size === "sm" && "is-sm", FADE, className)}>
      <SelectPrimitive.Viewport className="dc-list-scroll">{children}</SelectPrimitive.Viewport>
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>;
}

/**
 * One line of the list: its label, a grey line under it if it has one, and the chosen mark when it is the one. With no
 * `size` it is the dashboard's compact line (32px of 14px words), as its filters use. On a phone, a line of the sheet: a
 * press picks it and closes the sheet.
 */
export function SelectOption({ value, description, icon, disabled, size, className, children }: {
  value: string; description?: string; icon?: ReactNode; disabled?: boolean; size?: FieldSize; className?: string; children: ReactNode;
}) {
  const pick = useSheetPick();
  if (pick) return <SheetOption selected={pick.value === value} disabled={disabled} icon={icon} description={description}
    onSelect={() => { pick.pick(value); pick.setOpen(false); }}>{children}</SheetOption>;
  return <SelectPrimitive.Item value={MARK + value} disabled={disabled} className={cn("dc-option", size && `is-${size}`, className)}>
    {icon ? <span className="dc-option-icon">{icon}</span> : null}
    <span className="dc-option-words">
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      {description ? <span className="dc-option-note">{description}</span> : null}
    </span>
    <SelectPrimitive.ItemIndicator asChild><ChosenMark /></SelectPrimitive.ItemIndicator>
  </SelectPrimitive.Item>;
}

/** A thin line between lines of a Select's list (the parts, above), setting one apart ("Not about a specific bot"). On a
 * phone, room between two groups of the sheet's lines. */
export function SelectSeparator({ className }: { className?: string }) {
  const pick = useSheetPick();
  if (pick) return <SheetGap />;
  return <SelectPrimitive.Separator className={cn("dc-separator", className)} />;
}

export interface ComboboxOption {
  value: string;
  label: string;
  /** A grey line under the label. */
  description?: string;
  /** A short grey word at the line's right end ("London and Lisbon" beside Europe/London). */
  detail?: string;
  /** A small mark before the label, in the list and on a chip (a role's colour dot). */
  icon?: ReactNode;
  /** Can't be picked. */
  disabled?: boolean;
}

/** Words as people type them (sheet.tsx): no case, no accents, "_", "/" and "-" as spaces. */
export { looseText };

/** The options with what was typed in their label, value, description or detail. */
export function matchOptions(options: readonly ComboboxOption[], typed: string): ComboboxOption[] {
  const query = looseText(typed);
  if (!query) return [...options];
  return options.filter(option => [option.label, option.value, option.description, option.detail].some(text => text !== undefined && looseText(text).includes(query)));
}

/** What else a Combobox's text box takes (`name`, `onBlur`, `autoFocus`…): it goes on the input. */
type ComboboxInput = Omit<ComponentProps<"input">, "id" | "type" | "role" | "value" | "defaultValue" | "onChange" | "placeholder" | "disabled" | "size" | "max" | "multiple"
  | "className" | "children" | "aria-label" | "aria-labelledby" | "aria-describedby" | "aria-invalid">;
type ComboboxCommon = ComboboxInput & {
  id?: string;
  options: readonly ComboboxOption[];
  free?: boolean;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  size?: FieldSize;
  /** What the list says when nothing matches ("Nothing matches." by default). */
  emptyText?: string;
  /** On the closed field. */
  className?: string;
  /** The open list's name for a screen reader ("Choices for Watched channels"); the field's `aria-label` otherwise. */
  listLabel?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
};
/** One value (the default). */
type ComboboxOne = { multiple?: false; value: string; onChange: (next: string) => void };
/** Several values, shown as chips in the field. */
type ComboboxMany = {
  multiple: true;
  value: readonly string[];
  onChange: (next: string[]) => void;
  /** How many may be chosen; once that many are, the others can't be picked. */
  max?: number;
  /** The chips' name for a screen reader ("Chosen for Watched channels"). */
  chosenLabel?: string;
};
export type ComboboxProps = ComboboxCommon & (ComboboxOne | ComboboxMany);

/**
 * Discord's searchable drop-down, for a list too long to scroll through (time zones, a server's channels): the field is
 * typed into, and its list, under it and as wide as it, shows what matches, the chosen one marked. It opens on a press
 * or the down arrow, with every option; what is typed narrows it, and replaces what the field showed (pressing or
 * tabbing into it selects its words). Arrows move, Enter picks, Escape closes.
 *
 * `free`: what is typed is the value (a time zone typed by its city, checked when it's saved), and the options are
 * suggestions; Escape puts back what it held when the list opened. Without it the value is always one of the options,
 * and the field shows the chosen one's label again when the list closes without a pick.
 *
 * `multiple`: `value` is a list, shown as Discord's small chips in the field, each with a cross. A pick adds or takes
 * off a line and the list stays open; Backspace in an empty field takes the last chip off. `max` stops it at that many.
 *
 * Name it with a `<label htmlFor={id}>` or `aria-label`. `invalid` draws its edge red; say what is wrong under it and
 * point `describedBy` at that. Other props (`name`, `onBlur`, `ref`…) go on the text box.
 *
 * On a phone the text box is read-only and a tap on the field opens the sheet (sheet.tsx), whose search box does the
 * typing: a free field's value, or the words that narrow the list (kept while several are picked). Its focus moves into
 * the sheet, so the text box's `onBlur` runs as the sheet opens.
 */
export function Combobox(props: ComboboxProps) {
  const { id, options, free = false, placeholder, disabled, invalid, describedBy, size = "md", emptyText, className, listLabel } = props;
  const aria = { "aria-label": props["aria-label"], "aria-labelledby": props["aria-labelledby"] };
  // The text box's own props: what isn't the Combobox's.
  const { multiple: _many, value: _value, onChange: _change, max: _max, chosenLabel: _chosen, options: _options, free: _free, placeholder: _placeholder,
    disabled: _disabled, invalid: _invalid, describedBy: _describedBy, size: _size, emptyText: _empty, className: _class, listLabel: _list,
    "aria-label": _label, "aria-labelledby": _labelledBy, id: _id, ref, onFocus, onClick, onKeyDown, ...input } = props as ComboboxCommon & Partial<ComboboxMany>;
  const { t } = useI18n();
  const sheet = useSheetMode();
  const [open, setOpen] = useState(false);
  // What was typed since the list opened: null until a key is typed, so the list opens whole.
  const [typed, setTyped] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const box = useRef<HTMLInputElement>(null);
  const setBox = useJoinedRef(box, ref);
  const field = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // A free field's value when its list opened, for Escape.
  const openedWith = useRef("");
  // How its sheet closes: Escape puts back what it held, a pick is the pick, anything else (Done, the dim, a swipe)
  // settles what is half typed.
  const closedBy = useRef<"escape" | "pick" | null>(null);
  const listId = useId();
  const many = props.multiple === true;
  const chosen: readonly string[] = props.multiple ? props.value : [props.value];
  const single = props.multiple ? "" : props.value;
  const full = props.multiple && props.max !== undefined && chosen.length >= props.max;
  const find = (value: string) => options.find(option => option.value === value);
  // The field's words. On a phone what is typed is in the sheet's search box: the field shows what is chosen.
  const typedHere = sheet ? null : typed;
  const text = many ? typedHere ?? "" : free ? single : typedHere ?? find(single)?.label ?? "";
  const shown = typed === null || (many && !typed) ? [...options] : matchOptions(options, typed);
  const at = Math.min(active, shown.length - 1);
  const activeId = open && !sheet && at >= 0 ? `${listId}-${at}` : undefined;
  const blocked = (option: ComboboxOption) => !!option.disabled || (full && !chosen.includes(option.value));

  // The lit line stays in view: the list scrolls, never the page (the list may not be in its place yet when it opens).
  // A frame later: an opening list is drawn a moment after the field says it's open.
  useEffect(() => {
    if (!activeId) return;
    const frame = requestAnimationFrame(() => {
      const area = scroller.current, line = document.getElementById(activeId);
      if (!area || !line) return;
      if (line.offsetTop < area.scrollTop) area.scrollTop = line.offsetTop - 6;
      else if (line.offsetTop + line.offsetHeight > area.scrollTop + area.clientHeight) area.scrollTop = line.offsetTop + line.offsetHeight - area.clientHeight + 6;
    });
    return () => cancelAnimationFrame(frame);
  }, [activeId]);

  const begin = () => { openedWith.current = single; closedBy.current = null; };
  // Off by itself, or in a fieldset that is off (a form while it saves): `:disabled` is the fieldset's too, where the
  // box's own `disabled` is only its own.
  const off = () => !!disabled || !!box.current?.matches(":disabled");
  const show = () => {
    if (off() || open) return;
    begin();
    setTyped(null);
    setActive(Math.max(0, options.findIndex(option => chosen.includes(option.value))));
    setOpen(true);
    // What is typed next replaces the words shown.
    if (!many && !sheet) box.current?.select();
  };
  const hide = () => { setOpen(false); setTyped(null); };
  // Escape in a free field puts back what it held when the list opened. (The list hears Escape first, and may close
  // before the field does: both call this.)
  const putBack = () => { if (free && !props.multiple && props.value !== openedWith.current) props.onChange(openedWith.current); };
  const setMany = (next: string[]) => { if (props.multiple) props.onChange(next); };
  const pick = (option: ComboboxOption | undefined) => {
    if (!option || blocked(option)) return;
    if (props.multiple) {
      setMany(chosen.includes(option.value) ? chosen.filter(value => value !== option.value) : [...chosen, option.value]);
      // The search starts over, the list stays open on the line just picked. In a sheet the search stays: several of
      // what it found may be wanted.
      if (sheet) return;
      setTyped(null);
      setActive(Math.max(0, options.indexOf(option)));
      return;
    }
    closedBy.current = "pick";
    props.onChange(option.value);
    hide();
  };
  // A free field's sheet closed with words typed that aren't an option: the option they match exactly, else the first
  // they find ("tok" is Asia/Tokyo). A zone typed in full that the list hasn't matches nothing, and stays as typed.
  const settle = () => {
    if (!free || props.multiple || !typed?.trim() || options.some(option => option.value === props.value)) return;
    const words = looseText(typed);
    const match = shown.find(option => !blocked(option) && looseText(option.value) === words) ?? shown.find(option => !blocked(option));
    if (match) props.onChange(match.value);
  };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") { event.preventDefault(); if (!open) show(); else setActive(Math.min(at + 1, shown.length - 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); if (open) setActive(Math.max(at - 1, 0)); }
    else if (event.key === "Enter" && open) { event.preventDefault(); if (shown[at]) pick(shown[at]); else hide(); }
    else if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); putBack(); hide(); }
    else if (event.key === "Tab" && open) hide();
    else if (event.key === "Backspace" && many && !text && chosen.length && !disabled) { event.preventDefault(); setMany(chosen.slice(0, -1)); }
  };
  // On a phone the keys open the sheet; Backspace still takes the last chip off.
  const sheetKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) { event.preventDefault(); show(); }
    else if (event.key === "Backspace" && many && chosen.length && !disabled) { event.preventDefault(); setMany(chosen.slice(0, -1)); }
  };
  const hasChips = many && chosen.length > 0;

  const typing = <input {...input} ref={setBox} id={id} type="text" role="combobox" autoComplete="off" spellCheck={false} disabled={disabled}
    placeholder={many && chosen.length ? undefined : placeholder}
    aria-expanded={open} aria-controls={open ? listId : undefined}
    // On a phone: read-only, and beside chips it takes no room (nothing is typed in it, a long chip has the whole line).
    {...(sheet ? { readOnly: true, "aria-haspopup": "dialog" as const, className: hasChips ? "sr-only" : undefined } : { "aria-autocomplete": "list" as const, "aria-activedescendant": activeId })}
    aria-invalid={invalid || undefined} aria-describedby={describedBy} {...aria}
    value={text}
    onFocus={event => { if (!many && !sheet) event.currentTarget.select(); onFocus?.(event); }}
    onClick={event => { if (!sheet) show(); onClick?.(event); }}
    onChange={event => {
      if (!open) begin();
      if (free && !many) props.onChange(event.target.value);
      setTyped(event.target.value);
      setActive(0);
      setOpen(true);
    }}
    onKeyDown={event => { (sheet ? sheetKeys : keys)(event); onKeyDown?.(event); }} />;
  const chips = props.multiple && chosen.length ? <ul className="dc-chips" aria-label={props.chosenLabel}>
    {chosen.map(value => {
      const option = find(value);
      const name = option?.label ?? value;
      return <li key={value} className="dc-chip">
        {option?.icon}
        <span className="dc-chip-name">{name}</span>
        {/* For a pointer: the keyboard takes one off in the list, or with Backspace. */}
        <button type="button" tabIndex={-1} className="dc-chip-x" disabled={disabled} aria-label={t("Remove {name}", { name })}
          onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onClick={() => setMany(chosen.filter(other => other !== value))}><X aria-hidden="true" strokeWidth={2.5} /></button>
      </li>;
    })}
  </ul> : null;
  const fieldBox = <div ref={field} className={cn("dc-field dc-combo", size === "sm" && "is-sm", many && "is-many", chips && "has-chips", open && "is-open", disabled && "is-off", className)}
    data-invalid={invalid || undefined}
    // A press on the box or its arrow opens the list and types in it; on the words, the input takes it. On a phone a tap
    // anywhere on it opens the sheet (a touch that scrolls the page doesn't), but on a chip's cross.
    onPointerDown={sheet ? undefined : event => {
      if (off() || event.target === box.current) return;
      event.preventDefault();
      box.current?.focus();
      if (open) hide(); else show();
    }}
    onClick={sheet ? event => { if (!(event.target instanceof Element && event.target.closest(".dc-chip-x"))) show(); } : undefined}>
    {many ? <div className="dc-combo-body">{chips}{typing}</div> : typing}
    <ChevronDown className="dc-select-arrow" strokeWidth={2.5} aria-hidden="true" />
  </div>;

  if (sheet) return <>
    {fieldBox}
    <ChoiceSheet id={listId} open={open} field={box} multiple={many} done={many || free} listLabel={listLabel}
      onOpenChange={next => { if (next) return; if (!closedBy.current) settle(); hide(); }}
      onEscapeKeyDown={() => { closedBy.current = "escape"; putBack(); }}
      note={props.multiple && props.max !== undefined ? t("Up to {count}.", { count: props.max }) : undefined}
      choices={shown.map(option => ({ ...option, disabled: blocked(option) }))} chosen={chosen} onPick={pick} emptyText={emptyText}
      search={{
        value: free && !many ? single : typed ?? "",
        onChange: next => { if (free && !props.multiple) props.onChange(next); setTyped(next); },
        // A free field's own words: what is typed is its value.
        placeholder: free ? placeholder : undefined,
      }} />
  </>;
  return <Popover.Root open={open} onOpenChange={next => { if (!next) hide(); }}>
    <Popover.Anchor asChild>{fieldBox}</Popover.Anchor>
    <Popover.Portal>
      <Popover.Content align="start" sideOffset={4} collisionPadding={8}
        className={cn("dc-list dc-combo-list", size === "sm" && "is-sm", FADE)}
        // The focus stays in the field, where the typing is.
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={putBack}
        onInteractOutside={event => { if (event.target instanceof Node && field.current?.contains(event.target)) event.preventDefault(); }}>
        <div ref={scroller} className="dc-list-scroll">
          {shown.length ? <div id={listId} role="listbox" aria-multiselectable={many || undefined}
            aria-label={listLabel ?? aria["aria-label"]} aria-labelledby={listLabel || aria["aria-label"] ? undefined : aria["aria-labelledby"]}>
            {shown.map((option, index) => <div key={option.value} id={`${listId}-${index}`} role="option" aria-selected={chosen.includes(option.value)}
              aria-disabled={blocked(option) || undefined} data-disabled={blocked(option) || undefined}
              className={cn("dc-option", `is-${size}`)} data-active={index === at || undefined}
              onPointerMove={() => setActive(index)} onPointerDown={event => event.preventDefault()} onClick={() => pick(option)}>
              {option.icon ? <span className="dc-option-icon">{option.icon}</span> : null}
              <span className="dc-option-words">
                <span>{option.label}</span>
                {option.description ? <span className="dc-option-note">{option.description}</span> : null}
              </span>
              {option.detail ? <span className="dc-option-detail">{option.detail}</span> : null}
              {chosen.includes(option.value) ? <ChosenMark /> : null}
            </div>)}
          </div> : <p className="dc-list-note" role="status">{emptyText ?? t("Nothing matches.")}</p>}
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

type BoxProps = Omit<ComponentProps<"input">, "type" | "checked" | "onChange" | "children"> & {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
};

/**
 * Discord's check box: a rounded square, blurple with a white tick when on. With `label` it is a row whose words are
 * to its right and whose whole width takes a press; `description` is a grey line under them. Without, it is the box
 * alone (name it with a `<label htmlFor>` or `aria-label`). For on/off settings use a Switch.
 * `className` goes on the row when there is one, else on the box. `after`: under the words, a small button of its own
 * (CheckboxChoice's), outside the row's name and description.
 */
export function Checkbox({ label, description, after, className, checked, onCheckedChange, id, ...props }: BoxProps & { label?: ReactNode; description?: ReactNode; after?: ReactNode }) {
  const own = useId();
  const note = label && description ? `${id ?? own}-note` : undefined;
  // Named by its words alone: a description is said after the name, not in it.
  const named = note && !props["aria-label"] && !props["aria-labelledby"] ? `${id ?? own}-label` : undefined;
  // Its own description first, then any it is given (a line of `after`'s).
  const box = <input {...props} id={id ?? (label ? own : undefined)} type="checkbox" className={cn("dc-checkbox", !label && className)}
    checked={checked} onChange={event => onCheckedChange?.(event.target.checked)} aria-labelledby={props["aria-labelledby"] ?? named} aria-describedby={ids(note, props["aria-describedby"])} />;
  if (!label) return box;
  return <label className={cn("dc-check-row", props.disabled && "is-off", className)}>
    {box}
    <ChoiceText labelId={`${id ?? own}-label`} note={note} label={label} description={description} after={after} />
  </label>;
}

/** A choice's words: its label (`labelId`: its id, `<id>-label`, which a field beside it may point at), and its grey
 * description, which the input says (`note`) and a screen reader doesn't read a second time. */
function ChoiceText({ labelId, note, label, description, after }: { labelId?: string; note?: string; label: ReactNode; description?: ReactNode; after?: ReactNode }) {
  return <span className="dc-choice-words">
    <span id={labelId} className="dc-choice-label">{label}</span>
    {description ? <span id={note} className="dc-choice-note" aria-hidden={note ? true : undefined}>{description}</span> : null}
    {after}
  </span>;
}

export interface CheckboxChoice {
  value: string;
  label: ReactNode;
  /** A grey line under the label. */
  description?: ReactNode;
  /**
   * Under the description, apart from the choice's name and description (a screen reader doesn't hear it as either): a
   * small button of its own, like "Show all" for words cut short (a press on it is its own, never a tick), or a line
   * the description goes on with (`describedBy`).
   */
  after?: ReactNode;
  /** Ids of more words that describe it, said after its description (a line in `after`). */
  describedBy?: string;
  disabled?: boolean;
}

/**
 * Several check boxes under one name, as Discord's modals ask "pick any of these": a group whose `value` is the ticked
 * choices, in the order they were ticked. `plain` (the default): the boxes and their words, 12px apart. `boxed`: each
 * choice a row in the field's fill, 4px apart, as Discord's modals draw them (light grey on the light theme, where the
 * field is white). Name the group with `aria-label` or `aria-labelledby`.
 */
export function CheckboxGroup({ value, choices, onChange, variant = "plain", disabled, className, ...aria }: {
  value: readonly string[];
  choices: readonly CheckboxChoice[];
  onChange: (next: string[]) => void;
  variant?: "plain" | "boxed";
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  return <div role="group" className={cn("dc-checks", variant === "boxed" && "is-boxed", className)} {...aria}>
    {choices.map(choice => <Checkbox key={choice.value} label={choice.label} description={choice.description} after={choice.after} aria-describedby={choice.describedBy} disabled={disabled || choice.disabled}
      checked={value.includes(choice.value)}
      onCheckedChange={on => onChange(on ? [...value.filter(one => one !== choice.value), choice.value] : value.filter(one => one !== choice.value))} />)}
  </div>;
}

/**
 * Discord's on/off switch (the dashboard's `.dash-switch`: 48 by 24, a white knob, blurple when on), a check box to
 * the browser and `role="switch"` to a screen reader. With `label` it is a settings row: the words on the left, the
 * switch on the right, the whole row a press; `description` is a grey line under the words. `className` goes on the
 * row when there is one, else on the switch.
 */
export function Switch({ label, description, className, checked, onCheckedChange, id, ...props }: BoxProps & { label?: ReactNode; description?: ReactNode }) {
  const own = useId();
  const note = label && description ? `${id ?? own}-note` : undefined;
  const named = note && !props["aria-label"] && !props["aria-labelledby"] ? `${id ?? own}-label` : undefined;
  const control = <input {...props} id={id ?? (label ? own : undefined)} type="checkbox" role="switch" className={cn("dash-switch", !label && className)}
    checked={checked} onChange={event => onCheckedChange?.(event.target.checked)} aria-labelledby={props["aria-labelledby"] ?? named} aria-describedby={ids(props["aria-describedby"], note)} />;
  if (!label) return control;
  return <label className={cn("dc-switch-row", props.disabled && "is-off", className)}>
    <ChoiceText labelId={`${id ?? own}-label`} note={note} label={label} description={description} />
    {control}
  </label>;
}

export interface RadioChoice {
  value: string;
  label: ReactNode;
  /** A grey line under the label. */
  description?: ReactNode;
  disabled?: boolean;
  /** At the row's right end, after its words and outside its label, so pressing it doesn't pick the choice (a Play
   * button that plays a voice). */
  end?: ReactNode;
}

/**
 * One of a few, as Discord's settings list them (`rows`, the default): each choice a full-width row with a quiet
 * background, its circle on the left, the chosen row a little stronger and its circle blurple with a white dot.
 * `compact`: the circle and the words alone, for dense places. `boxed`: as Discord's modals draw them, each row in the
 * field's fill, 4px apart, the circle alone saying which is chosen (light grey on the light theme, where the field is
 * white). Arrow keys move between choices, as in any radio group. Name the group with `aria-label` or
 * `aria-labelledby`.
 */
export function RadioGroup({ value, choices, onChange, variant = "rows", name, disabled, className, ...aria }: {
  value: string;
  choices: readonly RadioChoice[];
  onChange: (next: string) => void;
  variant?: "rows" | "compact" | "boxed";
  /** The radios' form name; one is made up when there is none. */
  name?: string;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const own = useId();
  const group = name ?? own;
  return <div role="radiogroup" className={cn("dc-radios", variant !== "rows" && `is-${variant}`, className)} aria-disabled={disabled || undefined} {...aria}>
    {choices.map((choice, index) => {
      const off = disabled || choice.disabled;
      const note = choice.description ? `${own}-${index}-note` : undefined;
      const named = note ? `${own}-${index}-label` : undefined;
      const pick = <>
        <input type="radio" className="dc-radio" name={group} value={choice.value} checked={choice.value === value} disabled={off}
          aria-labelledby={named} aria-describedby={note} onChange={() => onChange(choice.value)} />
        <ChoiceText labelId={named} note={note} label={choice.label} description={choice.description} />
      </>;
      // With an end, the row holds the label (the circle and the words) and the end beside it.
      if (choice.end) return <div key={choice.value} className={cn("dc-radio-row has-end", off && "is-off")}>
        <label className="dc-radio-pick">{pick}</label>
        <div className="dc-radio-end">{choice.end}</div>
      </div>;
      return <label key={choice.value} className={cn("dc-radio-row", off && "is-off")}>{pick}</label>;
    })}
  </div>;
}

/**
 * Discord's search box: the field's look with a magnifier at its right end, which becomes a cross that clears the
 * box once something is typed. Escape clears it too. Name it with `aria-label` (its placeholder is not a name) or a
 * `<label htmlFor={id}>`. Other props go on the input.
 */
export function SearchField({ value, onChange, size = "md", className, onKeyDown, ref, ...props }: Omit<ComponentProps<"input">, "type" | "value" | "onChange" | "size"> & {
  value: string;
  onChange: (next: string) => void;
  size?: Exclude<FieldSize, "lg">;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const setInput = useJoinedRef(input, ref);
  return <div className={cn("dc-field dc-search", size === "sm" && "is-sm", props.disabled && "is-off", className)} onPointerDown={event => {
    // A press anywhere on the box types in it, as on a label; the cross keeps its own press.
    if (event.target === event.currentTarget) { event.preventDefault(); input.current?.focus(); }
  }}>
    <input {...props} ref={setInput} type="search" value={value} autoComplete="off" spellCheck={false}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Escape" && value) { event.preventDefault(); event.stopPropagation(); onChange(""); }
        onKeyDown?.(event);
      }} />
    {value && !props.disabled && !props.readOnly
      ? <button type="button" className="dc-clear" aria-label={t("Clear search")} onClick={() => { onChange(""); input.current?.focus(); }}><X aria-hidden="true" /></button>
      : <Search className="dc-search-icon" aria-hidden="true" />}
  </div>;
}

/** One element, two refs: the control's own, and the one its caller passed. */
function useJoinedRef<T>(own: { current: T | null }, given: Ref<T> | undefined) {
  return useCallback((element: T | null) => {
    own.current = element;
    if (typeof given === "function") given(element);
    else if (given) given.current = element;
  }, [own, given]);
}
