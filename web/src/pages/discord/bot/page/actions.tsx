import { useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { AlertDialog as AlertDialogPrimitive } from "radix-ui";
import { isPageNode, resolveProps, type PageNode, type PageResolver } from "@shared/pages";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogOverlay, AlertDialogPortal } from "@/components/ui/alert-dialog";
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
 * The dashboard's confirm window: a title, a line of text under it, and two buttons in the strip at the bottom. With no
 * `text`, `hidden` is what a screen reader hears under the title. The words are the caller's, already translated.
 */
export function ConfirmWindow({ title, text, hidden, action, cancel, tone, onConfirm, onCancel }: {
  title: string; text?: string; hidden?: string; action: string; cancel: string; tone: "default" | "danger"; onConfirm: () => void; onCancel: () => void;
}) {
  return <AlertDialog open onOpenChange={open => { if (!open) onCancel(); }}>
    <AlertDialogPortal>
      <AlertDialogOverlay className="bg-black/70" />
      <AlertDialogPrimitive.Content className="dash-modal">
        <div className="dash-modal-body">
          <AlertDialogPrimitive.Title className="dash-modal-title">{title}</AlertDialogPrimitive.Title>
          {text
            ? <AlertDialogPrimitive.Description className="dash-modal-text">{text}</AlertDialogPrimitive.Description>
            : <AlertDialogPrimitive.Description className="sr-only">{hidden}</AlertDialogPrimitive.Description>}
        </div>
        <div className="dash-modal-foot">
          <AlertDialogCancel variant="text-link" className="px-3">{cancel}</AlertDialogCancel>
          <AlertDialogAction variant={tone === "danger" ? "danger" : "blurple"} onClick={onConfirm}>{action}</AlertDialogAction>
        </div>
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
  return <ConfirmWindow title={action || question} text={action ? question : undefined} hidden={t("Confirm")} action={action || t("Continue")} cancel={t("Cancel")}
    tone={tone} onConfirm={onConfirm} onCancel={onCancel} />;
}

export function ActionButton({ method, label, args, confirm, tone }: { method: string; label: string; args: Record<string, unknown>; confirm?: string; tone: "default" | "danger" }) {
  const action = useAction(method);
  const [asking, setAsking] = useState(false);
  return <>
    <Button type="button" size={tone === "danger" ? "default" : "sm"} className="dash-btn self-start justify-self-start" variant={tone === "danger" ? "danger" : "grey"} disabled={action.busy} onClick={() => (confirm ? setAsking(true) : void action.run(args))}>
      {action.busy ? <Loader2 className="animate-spin" aria-hidden /> : null}{label}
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
 * `place` is where the form sits: by itself on the page it is its own card, in a section's card it lies flush, and
 * in a list row or table cell it is small and bare.
 */
export function FormBlock({ node, at, props, place = "page" }: { node: PageNode; at: PageResolver; props: Record<string, unknown>; place?: "page" | "card" | "row" }) {
  const { t } = usePageHost();
  const fields = fieldsOf(node, at);
  const initial = Object.fromEntries(fields.map(field => [field.name, field.initial]));
  const [values, setValues] = useState<Record<string, string | boolean>>(initial);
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
  return <form className={cn("dash-form", place === "page" && "dash-card", place === "row" && "dash-form-flat")} onSubmit={event => { event.preventDefault(); if (confirm) setAsking(true); else void run(); }}>
    {fields.map(field => {
      const id = `${base}-${field.name}`;
      const value = values[field.name] ?? field.initial;
      const set = (next: string | boolean) => setValues(old => ({ ...old, [field.name]: next }));
      if (field.type === "boolean") return <label key={field.name} className="dash-field dash-field-switch">
        <span className="dash-label">{field.label}</span>
        <input id={id} type="checkbox" role="switch" className="dash-switch" checked={value === true} disabled={action.busy} onChange={event => set(event.target.checked)} />
      </label>;
      return <div key={field.name} className="dash-field">
        <label className="dash-label" htmlFor={id}>{field.label}</label>
        {field.type === "select"
          ? <DashSelect id={id} value={String(value)} required={field.required} disabled={action.busy} onChange={set}
            choices={field.choices.map(choice => ({ value: String(choice.value), label: choice.label }))} />
          : field.type === "text" && field.multiline
            ? <textarea id={id} className="dash-input" rows={3} value={String(value)} required={field.required} disabled={action.busy} onChange={event => set(event.target.value)} />
            : <input id={id} className="dash-input" type={field.type === "number" ? "number" : "text"} step={field.type === "number" ? "any" : undefined} min={field.min} max={field.max}
              value={String(value)} required={field.required} disabled={action.busy} onChange={event => set(event.target.value)} />}
      </div>;
    })}
    <Button type="submit" size="sm" variant="blurple" className="dash-btn" disabled={action.busy}>
      {action.busy ? <Loader2 className="animate-spin" aria-hidden /> : null}{submitLabel}
    </Button>
    {asking ? <Confirm question={confirm!} action={submitLabel} tone="default" onCancel={() => setAsking(false)} onConfirm={() => { setAsking(false); void run(); }} /> : null}
  </form>;
}
