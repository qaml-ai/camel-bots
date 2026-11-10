import { useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { AlertDialog as AlertDialogPrimitive } from "radix-ui";
import { isPageNode, resolveProps, type PageNode, type PageResolver } from "@shared/pages";
import { AlertDialog, AlertDialogOverlay, AlertDialogPortal } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DashSelect } from "./dash-select";
import { plain } from "./format";
import { usePageHost } from "./host";

/**
 * Button and Form (docs/design/pages.md §1): they call a method; every click carries a call id made here. Their look
 * is the dashboard block in index.css (`dash-*`), sized by the page's own width.
 */

export const newCallId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `call-${Date.now()}-${Math.random().toString(36).slice(2)}`);

/**
 * One method call at a time from one control. A call whose answer was lost keeps its id for the next click, so the
 * server answers once for both (a write is never retried by itself).
 */
function useAction(method: string) {
  const host = usePageHost();
  const [busy, setBusy] = useState(false);
  const id = useRef<string | null>(null);
  const run = async (args: Record<string, unknown>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    id.current ??= newCallId();
    try {
      const outcome = await host.call(method, args, id.current);
      if (outcome !== "unknown") id.current = null;
      return outcome === "ok";
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

/**
 * The dashboard's one confirm window, to the measure of Discord's own (index.css): a title, a cross at the top right,
 * a line of text under the title, and under that two buttons of one width, the one that acts on the right. With no
 * `text`, `hidden` is what a screen reader hears under the title. The words are the caller's, already translated. It
 * grows a little and fades in. On a phone its buttons stack at full width (index.css, by the screen's width, because
 * the window opens outside the page).
 *
 * The cross does what Cancel does. Its name is `close`, unless the action's own name is that same word (a page's
 * "Close" for a ticket): two buttons with one name that do different things would be a trap, so there it is named
 * `cancel`. It is the last thing in the window, so the keyboard still starts on Cancel.
 */
export function ConfirmWindow({ title, text, hidden, action, cancel, close, tone, onConfirm, onCancel }: {
  title: string; text?: string; hidden?: string; action: string; cancel: string; close: string; tone: "default" | "danger"; onConfirm: () => void; onCancel: () => void;
}) {
  const sameWord = action.trim().toLowerCase() === close.trim().toLowerCase();
  return <AlertDialog open onOpenChange={open => { if (!open) onCancel(); }}>
    <AlertDialogPortal>
      <AlertDialogOverlay className="bg-black/70" />
      <AlertDialogPrimitive.Content className="dash-modal duration-200 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95">
        <AlertDialogPrimitive.Title className="dash-modal-title">{title}</AlertDialogPrimitive.Title>
        {text
          ? <AlertDialogPrimitive.Description className="dash-modal-text">{text}</AlertDialogPrimitive.Description>
          : <AlertDialogPrimitive.Description className="sr-only">{hidden}</AlertDialogPrimitive.Description>}
        {/* The buttons' look is the window's own (index.css), not the app's Button: its sizes are other ones. */}
        <div className="dash-modal-foot">
          <AlertDialogPrimitive.Cancel className="dash-modal-btn dash-focus">{cancel}</AlertDialogPrimitive.Cancel>
          <AlertDialogPrimitive.Action className={cn("dash-modal-btn dash-focus", tone === "danger" ? "is-danger" : "is-action")} onClick={onConfirm}>{action}</AlertDialogPrimitive.Action>
        </div>
        {/* A plain button: a second Cancel of the dialog's would take the keyboard's first place from the real one. */}
        <button type="button" className="dash-modal-close dash-focus" aria-label={sameWord ? cancel : close} onClick={onCancel}>
          {/* Discord's cross: thin, 15px across. */}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 1.5l13 13m0-13l-13 13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
      </AlertDialogPrimitive.Content>
    </AlertDialogPortal>
  </AlertDialog>;
}

/**
 * A page's confirm (`confirm="…"`): what the button does as the title, the bot's question as text under it, and our
 * buttons. A control with no words of its own gets the question as the title.
 */
function Confirm({ question, action, tone, onConfirm, onCancel }: { question: string; action: string; tone: "default" | "danger"; onConfirm: () => void; onCancel: () => void }) {
  const { t } = usePageHost();
  return <ConfirmWindow title={action || question} text={action ? question : undefined} hidden={t("Confirm")} action={action || t("Continue")} cancel={t("Cancel")} close={t("Close")}
    tone={tone} onConfirm={onConfirm} onCancel={onCancel} />;
}

/** Where a control sits (render.tsx): by itself on the page, in a section's card, or in a list row or table cell. */
type Place = "page" | "card" | "row";

/** On every dashboard button. A small one gets a phone's 16px sides under 560px of page room. */
export const BTN = "dash-btn relative @max-[559.98px]/dash:px-4";

/**
 * A button's words. While its call runs they give way to a spinner: the button keeps its fill, its width and its
 * name, so nothing beside it moves. The button is marked busy, not disabled, so it does not turn grey.
 */
function Words({ busy, children }: { busy: boolean; children: string }) {
  return <>
    <span className={busy ? "opacity-0" : undefined}>{children}</span>
    {busy ? <span className="absolute inset-0 grid place-items-center" aria-hidden="true"><Loader2 className="animate-spin" /></span> : null}
  </>;
}

/** A button's size goes by where it sits, never by its colour: 36px on a page or in a card, 32px in a row. */
export function ActionButton({ method, label, args, confirm, tone, place = "page" }: { method: string; label: string; args: Record<string, unknown>; confirm?: string; tone: "default" | "danger"; place?: Place }) {
  const action = useAction(method);
  const [asking, setAsking] = useState(false);
  const click = () => {
    if (action.busy) return;
    if (confirm) setAsking(true);
    else void action.run(args);
  };
  return <>
    <Button type="button" size={place === "row" ? "sm" : "default"} variant={tone === "danger" ? "danger" : "grey"} className={cn(BTN, "self-start justify-self-start", action.busy && "pointer-events-none")}
      aria-disabled={action.busy || undefined} aria-busy={action.busy || undefined} onClick={click}>
      <Words busy={action.busy}>{label}</Words>
    </Button>
    {asking ? <Confirm question={confirm!} action={label} tone={tone} onCancel={() => setAsking(false)} onConfirm={() => { setAsking(false); void action.run(args); }} /> : null}
  </>;
}

export interface FieldSpec {
  name: string; label: string; type: "text" | "number" | "boolean" | "select"; initial: string | boolean;
  choices: Array<{ label: string; value: unknown }>; min?: number; max?: number; multiline: boolean; required: boolean;
}

export function fieldsOf(node: PageNode, at: PageResolver): FieldSpec[] {
  const fields: FieldSpec[] = [];
  for (const child of node.c ?? []) {
    if (!isPageNode(child) || child.t !== "Field") continue;
    const p = resolveProps(child, at);
    if (typeof p.name !== "string") continue;
    const type = p.type === "number" || p.type === "boolean" || p.type === "select" ? p.type : "text";
    const choices = Array.isArray(p.choices) ? p.choices.flatMap((choice: unknown) => choice && typeof choice === "object" && "value" in choice ? [{ label: plain((choice as { label?: unknown }).label ?? (choice as { value: unknown }).value), value: (choice as { value: unknown }).value }] : []) : [];
    const given = p.default;
    const initial = type === "boolean" ? given === true : given === undefined || given === null ? (type === "select" && choices[0] ? String(choices[0].value) : "") : String(given);
    fields.push({ name: p.name, label: plain(p.label ?? p.name), type, initial, choices, min: typeof p.min === "number" ? p.min : undefined, max: typeof p.max === "number" ? p.max : undefined, multiline: p.multiline === true, required: p.required === true });
  }
  return fields;
}

/** What a Form sends: its `args`, with the fields' values over them. An empty text or number is left out. */
export function formArgs(fields: readonly FieldSpec[], values: Readonly<Record<string, string | boolean>>, base: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(base && typeof base === "object" ? base as Record<string, unknown> : {}) };
  for (const field of fields) {
    const raw = values[field.name] ?? field.initial;
    if (field.type === "boolean") out[field.name] = raw === true;
    else if (raw === "" || raw === undefined) continue;
    else if (field.type === "number") out[field.name] = Number(raw);
    else if (field.type === "select") out[field.name] = field.choices.find(choice => String(choice.value) === raw)?.value ?? raw;
    else out[field.name] = raw;
  }
  return out;
}

/**
 * What stops a field from being sent, in words for the person filling it in. Nothing: it can go. We say it under
 * the field ourselves, so the browser's own bubble never shows. `unreadable`: the browser could not read what was
 * typed into a number field as a number (it hands us an empty value then).
 */
export function fieldProblem(field: FieldSpec, raw: string | boolean | undefined, t: (source: string, values?: Record<string, string | number>) => string, unreadable = false): string | undefined {
  if (field.type === "boolean") return undefined;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (field.type === "number" && (unreadable || (text !== "" && !Number.isFinite(Number(text))))) return t("Enter a number");
  if (text === "") return field.required ? t("This field is required") : undefined;
  if (field.type !== "number") return undefined;
  const number = Number(text);
  if (field.min !== undefined && number < field.min) return t("Use {min} or more", { min: field.min });
  if (field.max !== undefined && number > field.max) return t("Use {max} or less", { max: field.max });
  return undefined;
}

/**
 * `place` is where the form sits: by itself on the page it is its own card, in a section's card it lies flush, and
 * in a list row or table cell it is bare, with its fields and its button on one line.
 */
export function FormBlock({ node, at, props, place = "page" }: { node: PageNode; at: PageResolver; props: Record<string, unknown>; place?: Place }) {
  const { t } = usePageHost();
  const fields = fieldsOf(node, at);
  const initial = Object.fromEntries(fields.map(field => [field.name, field.initial]));
  const [values, setValues] = useState<Record<string, string | boolean>>(initial);
  /** What is wrong with each field, by its name. Filled when the form is sent, cleared for a field as it changes. */
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [asking, setAsking] = useState(false);
  const method = typeof props.action === "string" ? props.action : "";
  const action = useAction(method);
  const base = useId();
  const submitLabel = typeof props.submit === "string" && props.submit ? props.submit : t("Submit");
  const confirm = typeof props.confirm === "string" && props.confirm ? props.confirm : undefined;
  const run = async () => {
    // The values stay if the call fails, so nothing typed is lost.
    if (await action.run(formArgs(fields, values, props.args))) setValues(initial);
  };
  // In a row, one short field says what it is inside itself, as a field in a Discord list row does. Its label stays
  // for screen readers. Several fields in a row get small labels over them, and the button drops to their line.
  const lone = place === "row" && fields.length === 1 ? fields[0] : undefined;
  const alone = lone !== undefined && (lone.type === "number" || (lone.type === "text" && !lone.multiline));
  const labelled = place === "row" && !alone && fields.some(field => field.type !== "boolean");
  // We check the fields ourselves, before the confirm window, and say what is wrong under each one.
  const send = () => {
    if (action.busy) return;
    const found: Record<string, string> = {};
    for (const field of fields) {
      const input = document.getElementById(`${base}-${field.name}`);
      const problem = fieldProblem(field, values[field.name] ?? field.initial, t, input instanceof HTMLInputElement && input.validity.badInput);
      if (problem) found[field.name] = problem;
    }
    setProblems(found);
    const first = fields.find(field => found[field.name]);
    if (first) document.getElementById(`${base}-${first.name}`)?.focus();
    else if (confirm) setAsking(true);
    else void run();
  };
  return <form noValidate aria-busy={action.busy || undefined} className={cn("dash-form", place === "page" && "dash-card", place === "row" && "dash-form-flat", labelled && "has-labels")} onSubmit={event => { event.preventDefault(); send(); }}>
    {fields.map((field, index) => {
      const id = `${base}-${field.name}`;
      const value = values[field.name] ?? field.initial;
      const problem = problems[field.name], problemId = `${base}-problem-${index}`;
      const set = (next: string | boolean) => {
        setValues(old => ({ ...old, [field.name]: next }));
        if (problem) setProblems(old => Object.fromEntries(Object.entries(old).filter(([name]) => name !== field.name)));
      };
      // While the call runs a field keeps its look and its place for the keyboard. It only stops taking changes.
      const state = { required: field.required, readOnly: action.busy, "aria-invalid": problem ? true : undefined, "aria-describedby": problem ? problemId : undefined } as const;
      if (field.type === "boolean") return <label key={field.name} className="dash-field dash-field-switch">
        <span className="dash-label">{field.label}</span>
        <input id={id} type="checkbox" role="switch" className="dash-switch" checked={value === true} disabled={action.busy} onChange={event => set(event.target.checked)} />
      </label>;
      return <div key={field.name} className={cn("dash-field", field.required && "is-required", alone && "is-alone")}>
        <label className="dash-label" htmlFor={id}>{field.label}</label>
        {field.type === "select"
          ? <DashSelect id={id} value={String(value)} required={field.required} disabled={action.busy} onChange={set}
            choices={field.choices.map(choice => ({ value: String(choice.value), label: choice.label }))} />
          : field.type === "text" && field.multiline
            ? <textarea id={id} className="dash-input" rows={3} value={String(value)} {...state} onChange={event => set(event.target.value)} />
            : <input id={id} className="dash-input" type={field.type === "number" ? "number" : "text"} step={field.type === "number" ? "any" : undefined} min={field.min} max={field.max}
              placeholder={alone ? field.label : undefined} value={String(value)} {...state} onChange={event => set(event.target.value)} />}
        {problem ? <p id={problemId} className="dash-error">{problem}</p> : null}
      </div>;
    })}
    <Button type="submit" size="default" variant="blurple" className={cn(BTN, action.busy && "pointer-events-none")} aria-disabled={action.busy || undefined} aria-busy={action.busy || undefined}>
      <Words busy={action.busy}>{submitLabel}</Words>
    </Button>
    {asking ? <Confirm question={confirm!} action={submitLabel} tone="default" onCancel={() => setAsking(false)} onConfirm={() => { setAsking(false); void run(); }} /> : null}
  </form>;
}
