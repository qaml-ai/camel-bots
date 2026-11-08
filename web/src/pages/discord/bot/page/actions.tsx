import { useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { isPageNode, resolveProps, type PageNode, type PageResolver } from "@shared/pages";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { plain } from "./format";
import { usePageHost } from "./host";

/** Button and Form (docs/design/pages.md §1): they call a method; every click carries a call id made here. */

const fieldClass = "w-full rounded-md border border-input bg-dc-field px-2.5 py-1.5 text-sm text-dc-strong";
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

/** Our confirm dialog (`confirm="…"`): the bot's question, as text, with our buttons. */
function Confirm({ question, action, tone, onConfirm, onCancel }: { question: string; action: string; tone: "default" | "danger"; onConfirm: () => void; onCancel: () => void }) {
  const { t } = usePageHost();
  return <AlertDialog open onOpenChange={open => { if (!open) onCancel(); }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{question}</AlertDialogTitle>
        <AlertDialogDescription className="sr-only">{t("Confirm")}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>{t("Cancel")}</AlertDialogCancel>
        <AlertDialogAction variant={tone === "danger" ? "danger" : "blurple"} onClick={onConfirm}>{action || t("Continue")}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

export function ActionButton({ method, label, args, confirm, tone }: { method: string; label: string; args: Record<string, unknown>; confirm?: string; tone: "default" | "danger" }) {
  const action = useAction(method);
  const [asking, setAsking] = useState(false);
  return <>
    <Button type="button" size="sm" className="justify-self-start" variant={tone === "danger" ? "danger" : "grey"} disabled={action.busy} onClick={() => (confirm ? setAsking(true) : void action.run(args))}>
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

export function FormBlock({ node, at, props }: { node: PageNode; at: PageResolver; props: Record<string, unknown> }) {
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
  return <form className="grid gap-3" onSubmit={event => { event.preventDefault(); if (confirm) setAsking(true); else void run(); }}>
    {fields.map(field => {
      const id = `${base}-${field.name}`;
      const value = values[field.name] ?? field.initial;
      const set = (next: string | boolean) => setValues(old => ({ ...old, [field.name]: next }));
      return <div key={field.name} className="grid gap-1">
        {field.type === "boolean"
          ? <label className="flex items-center gap-2 text-sm font-medium"><input id={id} type="checkbox" checked={value === true} disabled={action.busy} onChange={event => set(event.target.checked)} />{field.label}</label>
          : <>
            <label className="text-sm font-medium" htmlFor={id}>{field.label}</label>
            {field.type === "select"
              ? <select id={id} className={fieldClass} value={String(value)} required={field.required} disabled={action.busy} onChange={event => set(event.target.value)}>
                {field.choices.map(choice => <option key={String(choice.value)} value={String(choice.value)}>{choice.label}</option>)}
              </select>
              : field.type === "text" && field.multiline
                ? <Textarea id={id} rows={3} value={String(value)} required={field.required} disabled={action.busy} onChange={event => set(event.target.value)} />
                : <Input id={id} type={field.type === "number" ? "number" : "text"} step={field.type === "number" ? "any" : undefined} min={field.min} max={field.max}
                  value={String(value)} required={field.required} disabled={action.busy} onChange={event => set(event.target.value)} />}
          </>}
      </div>;
    })}
    <Button type="submit" size="sm" variant="blurple" className="justify-self-start" disabled={action.busy}>
      {action.busy ? <Loader2 className="animate-spin" aria-hidden /> : null}{submitLabel}
    </Button>
    {asking ? <Confirm question={confirm!} action={submitLabel} tone="default" onCancel={() => setAsking(false)} onConfirm={() => { setAsking(false); void run(); }} /> : null}
  </form>;
}
